"""
Moteur de Profils USB nommés & Synchronisation Incrémentale avec Diff (SoundStash v8.0).

- Persiste les profils nommés dans la table SQLite `usb_profiles` (`backend/db.py`).
- Calcule un Diff incrémental fidèle aux règles de nommage/encodage de `backend/exporter.py`
  (`to_add`, `to_update`, `unchanged`, `to_delete`).
- Garde-fou absolu sur les suppressions : ne supprime un fichier que si `delete_orphans=True`,
  que le fichier figure dans `.soundstash_usb_manifest.json`, et que son chemin résolu reste
  strictement confiné sous `target_path` (aucun path traversal, aucun fichier personnel touché).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from backend.db import SoundStashDB, get_db
from backend.exporter import (
    USB_MANIFEST_FILENAME,
    ExportManager,
    _parse_bitrate_bps,
    _target_extension_for_format,
    export_manager,
    sanitize_car_filename,
    sanitize_filename,
)
from backend.library_indexer import sanitize_folder_name
from backend.logger import get_logger

logger = get_logger(__name__)

MANIFEST_FILENAME = USB_MANIFEST_FILENAME  # ".soundstash_usb_manifest.json"
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")


def sanitize_profile_name(name: str) -> str:
    """Nettoie un nom de profil USB et rejette les chaînes vides."""
    cleaned = _CONTROL_CHARS_RE.sub(" ", str(name or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)[:120]
    if not cleaned:
        raise ValueError("Le nom du profil USB ne peut pas être vide.")
    return cleaned


def normalize_profile_config(raw_config: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Normalise la configuration d'un profil USB en conservant toutes les options d'exporter.py."""
    cfg = dict(raw_config or {})
    profile_mode = str(cfg.get("profile") or "autoradio").strip().lower()
    if profile_mode not in ("autoradio", "original", "custom"):
        profile_mode = "custom"

    target_path = str(cfg.get("target_path") or cfg.get("destination_dir") or "").strip()
    audio_mode = str(cfg.get("audio_mode") or ("convert" if profile_mode == "autoradio" else "copy")).strip().lower()
    audio_format = str(cfg.get("audio_format") or "mp3").strip().lower()
    audio_bitrate = str(cfg.get("audio_bitrate") or "320k").strip().lower()
    video_mode = str(cfg.get("video_mode") or ("extract_audio" if profile_mode == "autoradio" else "copy")).strip().lower()
    folder_structure = str(cfg.get("folder_structure") or ("flat" if profile_mode == "autoradio" else "artist_album_track")).strip().lower()
    car_safe = bool(cfg.get("car_safe", profile_mode == "autoradio"))

    if profile_mode == "autoradio":
        car_safe = True
        audio_mode = "convert"
        audio_format = "mp3"
        audio_bitrate = "320k"
        video_mode = "extract_audio"
        folder_structure = "flat"

    items = cfg.get("items") if isinstance(cfg.get("items"), list) else []

    return {
        "profile": profile_mode,
        "export_name": str(cfg.get("export_name") or "Export SoundStash").strip() or "Export SoundStash",
        "target_path": target_path,
        "destination_dir": target_path,
        "audio_mode": audio_mode,
        "audio_format": audio_format,
        "audio_bitrate": audio_bitrate,
        "video_mode": video_mode,
        "folder_structure": folder_structure,
        "car_safe": car_safe,
        "copy_cover_art": bool(cfg.get("copy_cover_art", True)),
        "generate_playlist": bool(cfg.get("generate_playlist", True)),
        "incremental": True,
        "normalize_volume": bool(cfg.get("normalize_volume", False)),
        "export_all_library": bool(cfg.get("export_all_library", False)),
        "delete_orphans": bool(cfg.get("delete_orphans", False)),
        "items": items,
    }


def is_safe_manifest_rel_path(rel_path: str, dest_root: Path) -> Optional[Path]:
    """
    Valide strictement un chemin relatif issu du manifeste :
    - Interdit les chemins vides, absolus, contenant `..` ou le fichier manifeste lui-même.
    - Confirme que `resolved` est strictement sous `dest_root.resolve()`.
    """
    if not rel_path or not isinstance(rel_path, str):
        return None
    norm_raw = rel_path.replace("\\", "/").strip()
    if not norm_raw or norm_raw.startswith("/") or ":" in norm_raw:
        return None
    parts = [p for p in norm_raw.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        return None
    if norm_raw == MANIFEST_FILENAME or parts[-1] == MANIFEST_FILENAME:
        return None

    try:
        root_res = dest_root.resolve()
        cand = (root_res / Path(*parts)).resolve()
        if cand == root_res or not cand.is_relative_to(root_res):
            return None
        return cand
    except Exception:
        return None


def load_usb_manifest_safe(dest_root: Path) -> Tuple[Dict[str, Any], bool]:
    """
    Lit `.soundstash_usb_manifest.json` de façon tolérante.
    Retourne `(manifest_dict, was_corrupt)`. Ne lève jamais d'exception sur JSON corrompu.
    """
    empty = {"version": 1, "profile_id": None, "updated_at": None, "files": {}, "playlists": [], "covers": []}
    manifest_path = dest_root / MANIFEST_FILENAME
    if not manifest_path.is_file():
        return empty, False

    try:
        raw = manifest_path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict):
            logger.warning(f"[USBProfiles] Manifeste non-objet ignoré ({manifest_path}).")
            return empty, True
        files_raw = data.get("files")
        clean_files = files_raw if isinstance(files_raw, dict) else {}
        return {
            "version": int(data.get("version") or 1),
            "profile_id": data.get("profile_id"),
            "updated_at": data.get("updated_at"),
            "files": clean_files,
            "playlists": data.get("playlists") if isinstance(data.get("playlists"), list) else [],
            "covers": data.get("covers") if isinstance(data.get("covers"), list) else [],
        }, False
    except Exception as exc:
        logger.warning(f"[USBProfiles] Manifeste USB corrompu/illisible ({manifest_path}), repli sur manifeste vide : {exc}")
        return empty, True


def save_usb_manifest_atomic(dest_root: Path, manifest: Dict[str, Any]) -> Path:
    """
    Écrit `.soundstash_usb_manifest.json` de façon atomique
    (`.tmp` + `flush()` + `os.fsync()` + `os.replace()` avec retry Windows WinError 5, 32, 33).
    """
    dest_root.mkdir(parents=True, exist_ok=True)
    target = dest_root / MANIFEST_FILENAME
    tmp_path = dest_root / f".{MANIFEST_FILENAME}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())

        delays = (0.04, 0.08, 0.12, 0.16, 0.20)
        last_err: Optional[Exception] = None
        for attempt in range(len(delays) + 1):
            try:
                os.replace(str(tmp_path), str(target))
                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if attempt < len(delays):
                    time.sleep(delays[attempt])
            except OSError as exc:
                if getattr(exc, "winerror", None) in (5, 32, 33) and attempt < len(delays):
                    last_err = exc
                    time.sleep(delays[attempt])
                else:
                    raise
        if last_err is not None:
            raise last_err
        return target
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass


def _plan_expected_entries(
    resolved_items: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    dest_root: Path,
    manager: ExportManager,
) -> List[Dict[str, Any]]:
    """
    Calcule le chemin relatif exact, la signature `format_sig` et la taille estimée
    de chaque piste résolue selon les règles strictes de `backend/exporter.py`.
    """
    car_safe = bool(cfg.get("car_safe", False))
    audio_mode = str(cfg.get("audio_mode") or "copy").lower()
    audio_format = str(cfg.get("audio_format") or "mp3").lower()
    audio_bitrate = str(cfg.get("audio_bitrate") or "320k").lower()
    video_mode = str(cfg.get("video_mode") or "copy").lower()
    folder_structure = str(cfg.get("folder_structure") or "flat").lower()
    normalize_volume = bool(cfg.get("normalize_volume", False))

    total = len(resolved_items)
    seq_digits = max(3, len(str(max(1, total))))
    seen_dest_files: Set[str] = set()
    planned: List[Dict[str, Any]] = []

    def _clean_seg(text: str, max_len: int = 75, fallback: str = "Track", is_folder: bool = False) -> str:
        if car_safe:
            return sanitize_car_filename(text, max_len=max_len, fallback=fallback)
        return sanitize_folder_name(text) if is_folder else sanitize_filename(text, max_len=max_len * 2)

    for idx, item in enumerate(resolved_items, start=1):
        src_path = Path(item.get("source_path", ""))
        if not src_path.is_file():
            continue
        try:
            src_stat = src_path.stat()
        except OSError:
            continue

        item_type = item.get("item_type", "track")
        src_key = item.get("source_key") or manager._norm_path_key(src_path)
        title = item.get("title") or src_path.stem
        artist = item.get("artist") or "Artiste Inconnu"
        album = item.get("album") or "Album Inconnu"
        track_num = item.get("track_num", idx)
        from_playlist = bool(item.get("from_playlist", False))
        is_video_copy = (item_type == "video") and (video_mode != "extract_audio")

        if is_video_copy:
            clean_art = _clean_seg(artist, max_len=50, fallback="Artist", is_folder=False)
            clean_title = _clean_seg(title, max_len=65, fallback="Video", is_folder=False)
            target_ext = src_path.suffix.lower()
            target_folder = dest_root if folder_structure == "flat" else (dest_root / "Video")
            base_stem = f"{clean_art} - {clean_title}"
            target_file = target_folder / f"{base_stem}{target_ext}"
            if str(target_file).lower() in seen_dest_files:
                target_file = target_folder / f"{base_stem}_{idx}{target_ext}"
            seen_dest_files.add(str(target_file).lower())
            format_sig = f"video_copy|{target_ext}"
        else:
            is_extracted_video = item_type == "video"
            will_copy_raw = (not is_extracted_video) and (audio_mode == "copy") and (not car_safe) and (not normalize_volume)
            eff_fmt = "mp3" if (car_safe and audio_mode == "copy") else audio_format
            target_ext = src_path.suffix.lower() if will_copy_raw else _target_extension_for_format(eff_fmt)

            clean_art_folder = _clean_seg(artist, max_len=55, fallback="Artist", is_folder=True)
            clean_alb_folder = _clean_seg(album, max_len=55, fallback="Album", is_folder=True)
            clean_art_file = _clean_seg(artist, max_len=40, fallback="Artist", is_folder=False)
            clean_alb_file = _clean_seg(album, max_len=35, fallback="Album", is_folder=False)
            clean_title = _clean_seg(title, max_len=55, fallback="Track", is_folder=False)

            seq_num = int(item.get("playlist_seq") or idx)
            seq_prefix = f"{seq_num:0{seq_digits}d}"
            try:
                t_num_int = int(str(track_num).split("/")[0])
                t_num_prefix = f"{t_num_int:02d}"
            except Exception:
                t_num_prefix = _clean_seg(str(track_num), max_len=6, fallback=f"{idx:02d}")

            if folder_structure == "flat":
                target_folder = dest_root
                if car_safe or from_playlist or is_extracted_video:
                    base_stem = f"{seq_prefix} - {clean_art_file} - {clean_title}"
                else:
                    base_stem = f"{clean_art_file} - {clean_alb_file} - {t_num_prefix} - {clean_title}"
            elif folder_structure == "artist_album_combined":
                target_folder = dest_root / _clean_seg(f"{artist} - {album}", max_len=75, fallback="Album", is_folder=True)
                if car_safe and from_playlist:
                    base_stem = f"{seq_prefix} - {clean_art_file} - {clean_title}"
                else:
                    base_stem = f"{t_num_prefix} - {clean_title}"
            else:
                target_folder = dest_root / clean_art_folder / clean_alb_folder
                if car_safe and from_playlist:
                    base_stem = f"{seq_prefix} - {clean_art_file} - {clean_title}"
                else:
                    base_stem = f"{t_num_prefix} - {clean_title}"

            if car_safe and len(base_stem) > 80:
                base_stem = base_stem[:80].rstrip(" .-")

            target_file = target_folder / f"{base_stem}{target_ext}"
            if str(target_file).lower() in seen_dest_files:
                target_file = target_folder / f"{base_stem}_{idx}{target_ext}"
            seen_dest_files.add(str(target_file).lower())

            format_sig = (
                f"copy|{target_ext}"
                if will_copy_raw
                else f"convert|{eff_fmt}|{audio_bitrate}|car={int(car_safe)}|norm={int(normalize_volume)}"
            )

        rel_posix = target_file.relative_to(dest_root).as_posix()
        est_bytes = manager._estimate_item_output_bytes(
            item=item,
            src_size=src_stat.st_size,
            audio_mode=audio_mode,
            audio_format=audio_format,
            bitrate_bps=_parse_bitrate_bps(audio_bitrate),
            video_mode=video_mode,
            car_safe=car_safe,
        )

        planned.append({
            "rel_path": rel_posix,
            "target_file": target_file,
            "source_path": str(src_path),
            "source_key": src_key,
            "source_mtime": src_stat.st_mtime,
            "source_size": src_stat.st_size,
            "format_sig": format_sig,
            "estimated_bytes": est_bytes,
            "title": title,
            "artist": artist,
            "album": album,
            "item": item,
        })

    return planned


def compute_usb_sync_diff(
    profile: Dict[str, Any],
    target_path_override: Optional[str] = None,
    delete_orphans_override: Optional[bool] = None,
    manager: Optional[ExportManager] = None,
) -> Dict[str, Any]:
    """
    Calcule le Diff incrémental complet d'un profil USB par rapport à la destination :
    - `to_add` : nouvelles pistes absentes sur la clé
    - `to_update` : pistes modifiées (mtime/taille/format_sig différent) ou absentes du disque
    - `unchanged` : pistes déjà à jour sur disque (ignorées lors de la sync)
    - `to_delete` : uniquement si `delete_orphans=True` ET présent dans le manifeste SoundStash
      ET confiné sous `target_path` (jamais de fichier personnel tiers).
    """
    mgr = manager or export_manager
    cfg = normalize_profile_config(profile.get("config") if isinstance(profile, dict) else {})
    target_str = (target_path_override or cfg.get("target_path") or cfg.get("destination_dir") or "").strip()
    delete_orphans = bool(cfg.get("delete_orphans", False) if delete_orphans_override is None else delete_orphans_override)

    dest_root = Path(target_str) if target_str else Path("")
    target_exists = bool(target_str and dest_root.exists() and dest_root.is_dir())

    # Résolution des pistes attendues via le résolveur officiel d'exporter.py
    resolved_items = mgr._resolve_items(
        cfg.get("items", []),
        bool(cfg.get("export_all_library", False)),
    )

    manifest, manifest_corrupt = load_usb_manifest_safe(dest_root) if target_exists else (
        {"version": 1, "files": {}, "playlists": [], "covers": []},
        False,
    )
    manifest_files: Dict[str, Any] = manifest.get("files") or {}

    planned = _plan_expected_entries(resolved_items, cfg, dest_root, mgr) if target_str else []

    to_add: List[Dict[str, Any]] = []
    to_update: List[Dict[str, Any]] = []
    unchanged: List[Dict[str, Any]] = []
    expected_rel_set: Set[str] = set()

    for entry in planned:
        rel_p = entry["rel_path"]
        expected_rel_set.add(rel_p)
        target_f: Path = entry["target_file"]
        prev = manifest_files.get(rel_p)

        file_exists = bool(target_exists and target_f.is_file())
        summary_row = {
            "rel_path": rel_p,
            "title": entry["title"],
            "artist": entry["artist"],
            "album": entry["album"],
            "estimated_bytes": entry["estimated_bytes"],
        }

        if not file_exists:
            if isinstance(prev, dict):
                to_update.append(summary_row)
            else:
                to_add.append(summary_row)
            continue

        # Fichier présent sur disque : vérifier l'empreinte du manifeste
        try:
            d_size = target_f.stat().st_size
        except OSError:
            d_size = 0

        if isinstance(prev, dict):
            prev_sig = prev.get("format_sig") or prev.get("export_sig")
            prev_key = prev.get("source_key") or prev.get("source_path")
            same_source = (prev_key == entry["source_key"]) or (prev.get("source_path") == entry["source_path"])
            same_size = int(prev.get("source_size", -1)) == entry["source_size"]
            same_mtime = abs(float(prev.get("source_mtime", 0.0)) - entry["source_mtime"]) < 1.0
            same_sig = (prev_sig == entry["format_sig"])
            valid_dest = d_size > 0 and (
                "dest_size" not in prev or int(prev.get("dest_size", d_size)) == d_size
            )
            if same_source and same_size and same_mtime and same_sig and valid_dest:
                unchanged.append(summary_row)
            else:
                to_update.append(summary_row)
        else:
            # Absent du manifeste mais présent sur disque : copie brute identique = inchangé, sinon update
            if entry["format_sig"].startswith(("copy|", "video_copy|")) and d_size == entry["source_size"] and d_size > 0:
                unchanged.append(summary_row)
            else:
                to_update.append(summary_row)

    # Calcul des suppressions orphelines avec GARDE-FOU MANIFESTE + ANTI-TRAVERSAL STRICT
    to_delete: List[Dict[str, Any]] = []
    freed_bytes = 0
    rejected_manifest_paths = 0
    if delete_orphans and target_exists:
        for rel_p in sorted(manifest_files.keys()):
            if rel_p in expected_rel_set:
                continue
            safe_path = is_safe_manifest_rel_path(rel_p, dest_root)
            if safe_path is None:
                rejected_manifest_paths += 1
                logger.warning(f"[USBProfiles] Chemin suspect rejeté du manifeste USB : '{rel_p}'")
                continue
            if safe_path.is_file():
                try:
                    sz = safe_path.stat().st_size
                except OSError:
                    sz = 0
                freed_bytes += sz
                to_delete.append({"rel_path": rel_p, "size_bytes": sz})

    estimated_write_bytes = sum(x["estimated_bytes"] for x in to_add) + sum(x["estimated_bytes"] for x in to_update)
    free_space_bytes = 0
    if target_str:
        probe = dest_root if target_exists else dest_root.parent
        while probe and not probe.exists() and probe != probe.parent:
            probe = probe.parent
        if probe and probe.exists():
            try:
                free_space_bytes = int(shutil.disk_usage(probe).free)
            except OSError:
                free_space_bytes = 0

    net_needed = max(0, estimated_write_bytes - freed_bytes)
    enough_space = bool(not target_str or (free_space_bytes == 0 and not target_exists) or (free_space_bytes >= net_needed))
    if target_exists:
        enough_space = free_space_bytes >= net_needed

    return {
        "profile_id": profile.get("id") if isinstance(profile, dict) else None,
        "profile_name": profile.get("name") if isinstance(profile, dict) else "",
        "target_path": target_str,
        "target_exists": target_exists,
        "delete_orphans": delete_orphans,
        "manifest_corrupt": manifest_corrupt,
        "rejected_manifest_paths": rejected_manifest_paths,
        "counts": {
            "to_add": len(to_add),
            "to_update": len(to_update),
            "unchanged": len(unchanged),
            "to_delete": len(to_delete),
            "total_expected": len(planned),
        },
        "estimated_write_bytes": estimated_write_bytes,
        "estimated_freed_bytes": freed_bytes,
        "free_space_bytes": free_space_bytes,
        "enough_space": enough_space,
        "to_add": to_add[:200],
        "to_update": to_update[:200],
        "unchanged": unchanged[:200],
        "to_delete": to_delete[:200],
    }


def execute_usb_profile_sync(
    profile_id: str,
    target_path_override: Optional[str] = None,
    delete_orphans_override: Optional[bool] = None,
    db: Optional[SoundStashDB] = None,
    manager: Optional[ExportManager] = None,
    wait: bool = False,
) -> Dict[str, Any]:
    """
    Lance la synchronisation incrémentale d'un profil USB en réutilisant le pipeline
    de `backend/exporter.py` (verrous, progression WebSocket, transcodage, pochettes,
    annulation propre et sauvegarde atomique du manifeste).
    """
    target_db = db or get_db()
    mgr = manager or export_manager

    profile = target_db.get_usb_profile(profile_id)
    if profile is None:
        return {"success": False, "status_code": 404, "detail": "Profil USB introuvable."}

    cfg = normalize_profile_config(profile.get("config"))
    target_str = (target_path_override or cfg.get("target_path") or "").strip()
    if not target_str:
        return {"success": False, "status_code": 400, "detail": "Aucun dossier de destination défini pour ce profil USB."}

    delete_orphans = bool(cfg.get("delete_orphans", False) if delete_orphans_override is None else delete_orphans_override)
    diff = compute_usb_sync_diff(
        profile,
        target_path_override=target_str,
        delete_orphans_override=delete_orphans,
        manager=mgr,
    )

    if diff["target_exists"] and not diff["enough_space"]:
        return {
            "success": False,
            "status_code": 400,
            "detail": "Espace disque insuffisant sur le support cible pour synchroniser ce profil.",
            "diff": diff,
        }

    # Si aucune modification ni suppression nécessaire, valider directement sans relancer de worker
    counts = diff["counts"]
    if counts["to_add"] == 0 and counts["to_update"] == 0 and counts["to_delete"] == 0 and counts["total_expected"] > 0:
        iso_now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        target_db.update_usb_profile_sync_time(profile_id, iso_now)
        return {
            "success": True,
            "nothing_to_do": True,
            "profile_id": profile_id,
            "destination_dir": target_str,
            "last_sync_at": iso_now,
            "diff": diff,
        }

    # Cas particulier : toutes les pistes ont été retirées du profil avec delete_orphans=True
    if counts["total_expected"] == 0 and counts["to_delete"] > 0 and delete_orphans:
        dest_root = Path(target_str)
        old_manifest, _ = load_usb_manifest_safe(dest_root)
        removed = mgr._cleanup_obsolete_manifest_entries(
            dest_root=dest_root,
            old_manifest=old_manifest,
            new_files={},
            new_playlists=[],
            new_covers=[],
        )
        iso_now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        save_usb_manifest_atomic(
            dest_root,
            {
                "version": 1,
                "profile_id": profile_id,
                "updated_at": iso_now,
                "files": {},
                "playlists": [],
                "covers": [],
            },
        )
        target_db.update_usb_profile_sync_time(profile_id, iso_now)
        return {
            "success": True,
            "profile_id": profile_id,
            "destination_dir": target_str,
            "removed_obsolete_count": removed,
            "last_sync_at": iso_now,
            "diff": diff,
        }

    # Préparer le payload pour ExportManager.start_export()
    def _on_sync_done(status_str: str) -> None:
        if status_str in ("completed", "cancelled"):
            iso_now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            try:
                target_db.update_usb_profile_sync_time(profile_id, iso_now)
            except Exception as exc:
                logger.debug(f"[USBProfiles] Impossible de mettre à jour last_sync_at: {exc}")

    payload = dict(cfg)
    payload["destination_dir"] = target_str
    payload["export_name"] = profile.get("name") or cfg.get("export_name") or "Export SoundStash"
    payload["incremental"] = True
    payload["delete_orphans"] = delete_orphans
    payload["profile_id"] = profile_id
    payload["_on_complete_cb"] = _on_sync_done

    res = mgr.start_export(payload)
    if not res.get("success"):
        return {
            "success": False,
            "status_code": 400,
            "detail": res.get("detail", "Erreur lancement synchronisation profil USB."),
            "diff": diff,
        }

    if wait and mgr.worker_thread is not None:
        mgr.worker_thread.join(timeout=60.0)

    return {
        "success": True,
        "profile_id": profile_id,
        "destination_dir": res.get("destination_dir", target_str),
        "diff": diff,
    }
