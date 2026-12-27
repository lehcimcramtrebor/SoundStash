"""
Sauvegarde & Restauration portable du profil SoundStash v8.0 (.zip).

Exporte dans une archive `.zip` atomique et vérifiée par SHA-256 :
- `backup_manifest.json` (version, date, liste des fichiers et empreintes SHA-256)
- `config.json` (expurgé de tout secret, cookie, jeton ou en-tête d'authentification)
- `playlists/*.json`
- `playback_stats.json`
- `radios.json`
- `usb_profiles.json` (export JSON propre depuis SQLite, jamais le fichier `.db` WAL brut)
- `loudness_cache.json` (optionnel, si `include_loudness_cache=True`)

Sécurité à l'inspection et à la restauration :
- Anti Zip-Slip strict (rejet de `..`, chemins absolus, lettres de lecteur Windows,
  séparateurs `\`, liens symboliques, et tout chemin hors liste blanche).
- Anti zip-bomb strict (`MAX_FILES = 2000`, `MAX_UNCOMPRESSED_BYTES = 50 Mo` vérifié
  en flux réel à la décompression, indépendamment des en-têtes ZIP).
- Vérification complète des empreintes SHA-256 et de la validité JSON avant toute écriture.
- Snapshot automatique `pre_restore_<timestamp>.zip` avant d'écraser le profil courant.
- Écritures atomiques (`.tmp` + `flush` + `fsync` + `os.replace` avec retry Windows)
  et préservation automatique de `library_dir` si `preserve_library_path=True` ou si le
  chemin de l'archive n'existe pas sur la machine locale.
"""

from __future__ import annotations

import hashlib
import json
import ntpath
import os
import posixpath
import re
import time
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from backend.config import (
    APP_VERSION,
    CONFIG_DIR,
    CONFIG_FILE,
    AppConfig,
    atomic_write_json,
    config,
    get_effective_playlists_dir,
    get_effective_radios_file,
    get_effective_stats_file,
)
from backend.db import SoundStashDB, get_db
from backend.logger import get_logger

logger = get_logger(__name__)

BACKUP_FORMAT_VERSION = 1
MANIFEST_FILENAME = "backup_manifest.json"
MAX_FILES = 2000
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 Mo
MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024   # 20 Mo
_READ_CHUNK_SIZE = 65536
_WIN_RETRY_DELAYS = (0.05, 0.075, 0.1, 0.15, 0.25)

# Clés strictement exclues de la copie de config.json exportée / restaurée
_SECRET_KEY_SUBSTRINGS = (
    "cookie",
    "token",
    "pin_hash",
    "secret",
    "password",
    "passwd",
    "authorization",
    "auth_header",
    "headers",
    "api_key",
    "apikey",
    "credential",
    "session_id",
    "remote_instance_id",
)

_ALLOWED_ROOT_JSON_FILES = {
    "config.json",
    "playback_stats.json",
    "radios.json",
    "radios_user.json",
    "usb_profiles.json",
    "loudness_cache.json",
}

_SAFE_PLAYLIST_NAME_RE = re.compile(r"^playlists/[A-Za-z0-9._ -]+\.json$")


class ProfileBackupError(ValueError):
    """Erreur levée lorsqu'une archive de sauvegarde est invalide ou dangereuse."""


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_secret_key(key: str) -> bool:
    low = str(key or "").strip().lower()
    if not low:
        return False
    return any(tok in low for tok in _SECRET_KEY_SUBSTRINGS)


def sanitize_config_dict(raw_cfg: Dict[str, Any]) -> Dict[str, Any]:
    """
    Retourne une copie propre de la configuration utilisateur en excluant strictement
    tous les cookies, en-têtes, jetons et chemins de secrets temporaires.
    """
    clean: Dict[str, Any] = {}
    for key, val in (raw_cfg or {}).items():
        if _is_secret_key(key):
            continue
        if isinstance(val, dict):
            clean[key] = sanitize_config_dict(val)
        elif isinstance(val, str):
            low_val = val.strip().lower().replace("\\", "/")
            if low_val.endswith("cookies.txt") or low_val.endswith("cookies_status.json"):
                continue
            clean[key] = val
        else:
            clean[key] = val
    return clean


def _atomic_replace_file(tmp_path: Path, target_path: Path) -> None:
    """Remplace atomiquement target_path par tmp_path avec court retry Windows (5, 32, 33)."""
    last_err: Optional[Exception] = None
    for attempt in range(len(_WIN_RETRY_DELAYS) + 1):
        try:
            os.replace(str(tmp_path), str(target_path))
            last_err = None
            break
        except PermissionError as exc:
            last_err = exc
            if attempt < len(_WIN_RETRY_DELAYS):
                time.sleep(_WIN_RETRY_DELAYS[attempt])
        except OSError as exc:
            if getattr(exc, "winerror", None) in (5, 32, 33) and attempt < len(_WIN_RETRY_DELAYS):
                last_err = exc
                time.sleep(_WIN_RETRY_DELAYS[attempt])
            else:
                raise
    if last_err is not None:
        raise last_err


def _resolve_profile_paths(
    cfg: Optional[AppConfig] = None,
    config_file: Optional[Path | str] = None,
    playlists_dir: Optional[Path | str] = None,
    stats_file: Optional[Path | str] = None,
    radios_file: Optional[Path | str] = None,
    backups_dir: Optional[Path | str] = None,
) -> Dict[str, Path]:
    active_cfg = cfg if cfg is not None else config
    cfg_path = Path(config_file) if config_file is not None else CONFIG_FILE
    pl_dir = Path(playlists_dir) if playlists_dir is not None else get_effective_playlists_dir(active_cfg)
    st_file = Path(stats_file) if stats_file is not None else get_effective_stats_file(active_cfg)
    rad_file = Path(radios_file) if radios_file is not None else get_effective_radios_file(active_cfg)
    bkp_dir = Path(backups_dir) if backups_dir is not None else (cfg_path.parent / "backups")
    return {
        "config_file": cfg_path,
        "playlists_dir": pl_dir,
        "stats_file": st_file,
        "radios_file": rad_file,
        "backups_dir": bkp_dir,
    }


def create_profile_backup(
    output_zip_path: Optional[Path | str] = None,
    include_loudness_cache: bool = False,
    cfg: Optional[AppConfig] = None,
    db: Optional[SoundStashDB] = None,
    config_file: Optional[Path | str] = None,
    playlists_dir: Optional[Path | str] = None,
    stats_file: Optional[Path | str] = None,
    radios_file: Optional[Path | str] = None,
    backups_dir: Optional[Path | str] = None,
) -> Dict[str, Any]:
    """
    Crée une archive `.zip` portable et atomique du profil SoundStash.
    Retourne les métadonnées (chemin final, taille, compteurs, manifeste).
    """
    active_cfg = cfg if cfg is not None else config
    database = db or get_db()
    paths = _resolve_profile_paths(
        cfg=active_cfg,
        config_file=config_file,
        playlists_dir=playlists_dir,
        stats_file=stats_file,
        radios_file=radios_file,
        backups_dir=backups_dir,
    )

    ts_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
    ts_slug = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    if output_zip_path is not None:
        dest_zip = Path(output_zip_path)
    else:
        dest_zip = paths["backups_dir"] / f"soundstash_profile_{ts_slug}.zip"
    dest_zip.parent.mkdir(parents=True, exist_ok=True)

    payload_files: Dict[str, bytes] = {}
    counts = {
        "playlists": 0,
        "usb_profiles": 0,
        "radios": 0,
        "stats_tracks": 0,
        "loudness_entries": 0,
    }

    # 1. config.json (nettoyé de tout cookie/secret)
    raw_cfg_dict: Dict[str, Any] = {}
    if paths["config_file"].is_file():
        try:
            with open(paths["config_file"], "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                raw_cfg_dict = loaded
        except Exception as exc:
            logger.warning(f"Lecture config.json ignorée lors du backup, repli mémoire : {exc}")
    if not raw_cfg_dict and active_cfg is not None:
        raw_cfg_dict = active_cfg.dict() if hasattr(active_cfg, "dict") else dict(active_cfg)

    clean_cfg = sanitize_config_dict(raw_cfg_dict)
    payload_files["config.json"] = json.dumps(clean_cfg, ensure_ascii=False, indent=2).encode("utf-8")

    # 2. playlists/*.json
    pl_dir = paths["playlists_dir"]
    if pl_dir.is_dir():
        for pl_file in sorted(pl_dir.glob("*.json")):
            if not pl_file.is_file() or pl_file.name.startswith("."):
                continue
            arc_name = f"playlists/{pl_file.name}"
            if not _SAFE_PLAYLIST_NAME_RE.match(arc_name):
                continue
            try:
                with open(pl_file, "r", encoding="utf-8") as f:
                    pl_data = json.load(f)
                if not isinstance(pl_data, dict):
                    continue
                payload_files[arc_name] = json.dumps(pl_data, ensure_ascii=False, indent=2).encode("utf-8")
                counts["playlists"] += 1
            except Exception as exc:
                logger.warning(f"Playlist ignorée lors du backup ({pl_file.name}) : {exc}")

    # 3. playback_stats.json
    st_file = paths["stats_file"]
    if st_file.is_file():
        try:
            with open(st_file, "r", encoding="utf-8") as f:
                st_data = json.load(f)
            if isinstance(st_data, dict):
                payload_files["playback_stats.json"] = json.dumps(st_data, ensure_ascii=False, indent=2).encode("utf-8")
                counts["stats_tracks"] = len(st_data)
        except Exception as exc:
            logger.warning(f"playback_stats.json ignoré lors du backup : {exc}")

    # 4. radios.json (personnalisées + favoris)
    rad_file = paths["radios_file"]
    if rad_file.is_file():
        try:
            with open(rad_file, "r", encoding="utf-8") as f:
                rad_data = json.load(f)
            if isinstance(rad_data, dict):
                payload_files["radios.json"] = json.dumps(rad_data, ensure_ascii=False, indent=2).encode("utf-8")
                favs = rad_data.get("favorites") if isinstance(rad_data.get("favorites"), list) else []
                customs = rad_data.get("custom") if isinstance(rad_data.get("custom"), list) else []
                counts["radios"] = len(favs) + len(customs)
        except Exception as exc:
            logger.warning(f"radios.json ignoré lors du backup : {exc}")

    # 5. usb_profiles.json (depuis SQLite, jamais le .db brut)
    try:
        usb_profiles = database.list_usb_profiles()
    except Exception as exc:
        logger.warning(f"Export usb_profiles SQLite ignoré lors du backup : {exc}")
        usb_profiles = []
    payload_files["usb_profiles.json"] = json.dumps(usb_profiles, ensure_ascii=False, indent=2).encode("utf-8")
    counts["usb_profiles"] = len(usb_profiles)

    # 6. loudness_cache.json (optionnel)
    if include_loudness_cache:
        try:
            loudness_map = database.get_all_loudness_entries()
        except Exception as exc:
            logger.warning(f"Export loudness_cache SQLite ignoré lors du backup : {exc}")
            loudness_map = {}
        payload_files["loudness_cache.json"] = json.dumps(loudness_map, ensure_ascii=False, indent=2).encode("utf-8")
        counts["loudness_entries"] = len(loudness_map)

    # 7. backup_manifest.json avec SHA-256 de chaque entrée
    entries_meta: Dict[str, Dict[str, Any]] = {}
    for name in sorted(payload_files.keys()):
        raw = payload_files[name]
        entries_meta[name] = {
            "sha256": _sha256_bytes(raw),
            "size": len(raw),
        }

    manifest = {
        "format_version": BACKUP_FORMAT_VERSION,
        "app_version": str(APP_VERSION),
        "created_at": ts_iso,
        "include_loudness_cache": bool(include_loudness_cache),
        "entries": entries_meta,
    }
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

    # Écriture atomique de l'archive .zip (.tmp + flush + fsync + os.replace)
    tmp_zip = dest_zip.parent / f".{dest_zip.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_zip, "wb") as raw_fp:
            with zipfile.ZipFile(raw_fp, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
                zf.writestr(MANIFEST_FILENAME, manifest_bytes)
                for name in sorted(payload_files.keys()):
                    zf.writestr(name, payload_files[name])
            raw_fp.flush()
            os.fsync(raw_fp.fileno())
        _atomic_replace_file(tmp_zip, dest_zip)
    finally:
        if tmp_zip.exists():
            try:
                tmp_zip.unlink()
            except Exception:
                pass

    return {
        "zip_path": str(dest_zip),
        "filename": dest_zip.name,
        "size_bytes": dest_zip.stat().st_size if dest_zip.is_file() else 0,
        "created_at": ts_iso,
        "format_version": BACKUP_FORMAT_VERSION,
        "include_loudness_cache": bool(include_loudness_cache),
        "counts": counts,
        "entries": sorted(payload_files.keys()),
    }


def _validate_zip_entry_name(name: str, info: zipfile.ZipInfo) -> str:
    """
    Valide strictement le chemin d'une entrée ZIP contre Zip Slip, liens symboliques,
    chemins absolus, lettres de lecteur Windows et entrées hors liste blanche.
    """
    if not isinstance(name, str) or not name or "\x00" in name:
        raise ProfileBackupError("Nom d'entrée ZIP invalide ou vide.")
    if "\\" in name:
        raise ProfileBackupError(f"Séparateur Windows interdit dans l'archive : '{name}'.")
    if name.startswith("/") or posixpath.isabs(name) or ntpath.isabs(name):
        raise ProfileBackupError(f"Chemin absolu interdit dans l'archive : '{name}'.")
    if ":" in name.split("/", 1)[0]:
        raise ProfileBackupError(f"Lettre de lecteur interdite dans l'archive : '{name}'.")

    parts = name.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ProfileBackupError(f"Traversée de répertoire interdite (Zip Slip) : '{name}'.")

    # Rejet des liens symboliques Unix (S_IFLNK = 0o120000)
    unix_mode = (info.external_attr >> 16) & 0o170000
    if unix_mode == 0o120000:
        raise ProfileBackupError(f"Lien symbolique interdit dans l'archive : '{name}'.")

    if info.is_dir():
        raise ProfileBackupError(f"Entrée répertoire inattendue dans l'archive : '{name}'.")

    if name == MANIFEST_FILENAME or name in _ALLOWED_ROOT_JSON_FILES:
        return name
    if _SAFE_PLAYLIST_NAME_RE.match(name):
        return name
    raise ProfileBackupError(f"Entrée non autorisée dans l'archive de profil : '{name}'.")


def _read_zip_member_bounded(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    remaining_budget: int,
) -> bytes:
    """Lit un membre ZIP par blocs en appliquant une limite stricte sur les octets réels décompressés."""
    max_for_member = min(MAX_SINGLE_FILE_BYTES, remaining_budget)
    chunks: List[bytes] = []
    total = 0
    with zf.open(info, "r") as stream:
        while True:
            chunk = stream.read(_READ_CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > max_for_member:
                raise ProfileBackupError(
                    "Archive refusée : plafond anti zip-bomb dépassé lors de la décompression."
                )
            chunks.append(chunk)
    return b"".join(chunks)


def _validate_and_load_backup_archive(zip_path: Path | str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Valide intégralement une archive de profil (intégrité ZIP, Zip Slip, zip-bomb,
    manifeste, SHA-256 et JSON) sans rien écrire sur disque.
    Retourne `(inspection_summary, parsed_payloads)`.
    """
    p = Path(zip_path)
    if not p.is_file():
        raise ProfileBackupError(f"Archive introuvable : {p}")

    try:
        zf = zipfile.ZipFile(str(p), mode="r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise ProfileBackupError(f"Archive ZIP invalide ou corrompue : {exc}") from exc

    with zf:
        infos = zf.infolist()
        if not infos:
            raise ProfileBackupError("Archive ZIP vide.")
        if len(infos) > MAX_FILES:
            raise ProfileBackupError(
                f"Archive refusée : trop de fichiers ({len(infos)} > {MAX_FILES})."
            )

        declared_total = sum(max(0, int(i.file_size)) for i in infos)
        if declared_total > MAX_UNCOMPRESSED_BYTES:
            raise ProfileBackupError(
                f"Archive refusée : taille décompressée déclarée excessive ({declared_total} octets > {MAX_UNCOMPRESSED_BYTES})."
            )

        seen_names: Dict[str, zipfile.ZipInfo] = {}
        for info in infos:
            if info.is_dir():
                # Autoriser uniquement un dossier vide 'playlists/' si créé manuellement
                clean_dir = info.filename.rstrip("/")
                if clean_dir == "playlists" and "\\" not in info.filename and ".." not in info.filename:
                    continue
                raise ProfileBackupError(f"Répertoire non autorisé dans l'archive : '{info.filename}'.")
            valid_name = _validate_zip_entry_name(info.filename, info)
            if valid_name in seen_names:
                raise ProfileBackupError(f"Entrée dupliquée dans l'archive : '{valid_name}'.")
            seen_names[valid_name] = info

        if MANIFEST_FILENAME not in seen_names:
            raise ProfileBackupError("Archive invalide : 'backup_manifest.json' manquant.")

        # Lecture bornée de toutes les entrées
        raw_blobs: Dict[str, bytes] = {}
        total_uncompressed = 0
        for name, info in seen_names.items():
            remaining = MAX_UNCOMPRESSED_BYTES - total_uncompressed
            if remaining <= 0:
                raise ProfileBackupError("Archive refusée : plafond anti zip-bomb atteint.")
            try:
                blob = _read_zip_member_bounded(zf, info, remaining)
            except ProfileBackupError:
                raise
            except (zipfile.BadZipFile, RuntimeError, OSError, EOFError) as exc:
                raise ProfileBackupError(f"Fichier corrompu dans l'archive ({name}) : {exc}") from exc
            total_uncompressed += len(blob)
            raw_blobs[name] = blob

    # Vérification du manifeste
    try:
        manifest = json.loads(raw_blobs[MANIFEST_FILENAME].decode("utf-8"))
    except Exception as exc:
        raise ProfileBackupError(f"Manifeste JSON invalide : {exc}") from exc

    if not isinstance(manifest, dict):
        raise ProfileBackupError("Manifeste invalide : objet JSON attendu.")
    if manifest.get("format_version") != BACKUP_FORMAT_VERSION:
        raise ProfileBackupError(
            f"Version de format de sauvegarde non supportée : {manifest.get('format_version')!r}."
        )
    entries_manifest = manifest.get("entries")
    if not isinstance(entries_manifest, dict):
        raise ProfileBackupError("Manifeste invalide : champ 'entries' manquant ou invalide.")

    archive_data_names = {k for k in raw_blobs.keys() if k != MANIFEST_FILENAME}
    manifest_names = set(entries_manifest.keys())
    if archive_data_names != manifest_names:
        missing = sorted(manifest_names - archive_data_names)
        extra = sorted(archive_data_names - manifest_names)
        raise ProfileBackupError(
            f"Incohérence manifeste/archive (manquants={missing}, inattendus={extra})."
        )

    # Vérification SHA-256 + parsing JSON de chaque fichier
    parsed_payloads: Dict[str, Any] = {}
    playlists_parsed: Dict[str, Dict[str, Any]] = {}
    for name in sorted(archive_data_names):
        meta = entries_manifest.get(name)
        if not isinstance(meta, dict) or not isinstance(meta.get("sha256"), str):
            raise ProfileBackupError(f"Métadonnées SHA-256 manquantes pour '{name}'.")
        expected_sha = meta["sha256"].strip().lower()
        actual_sha = _sha256_bytes(raw_blobs[name]).lower()
        if actual_sha != expected_sha:
            raise ProfileBackupError(f"Empreinte SHA-256 invalide pour '{name}' (fichier altéré ou corrompu).")

        try:
            parsed = json.loads(raw_blobs[name].decode("utf-8"))
        except Exception as exc:
            raise ProfileBackupError(f"Fichier JSON invalide dans l'archive ({name}) : {exc}") from exc

        if name == "usb_profiles.json":
            if not isinstance(parsed, list):
                raise ProfileBackupError("'usb_profiles.json' doit contenir une liste JSON.")
            parsed_payloads[name] = parsed
        elif name.startswith("playlists/"):
            if not isinstance(parsed, dict):
                raise ProfileBackupError(f"Playlist invalide ({name}) : objet JSON attendu.")
            playlists_parsed[name.split("/", 1)[1]] = parsed
        else:
            if not isinstance(parsed, dict):
                raise ProfileBackupError(f"'{name}' doit contenir un objet JSON.")
            parsed_payloads[name] = parsed

    parsed_payloads["playlists"] = playlists_parsed

    cfg_obj = parsed_payloads.get("config.json") or {}
    rad_obj = parsed_payloads.get("radios.json") or parsed_payloads.get("radios_user.json") or {}
    favs = rad_obj.get("favorites") if isinstance(rad_obj.get("favorites"), list) else []
    customs = rad_obj.get("custom") if isinstance(rad_obj.get("custom"), list) else []
    stats_obj = parsed_payloads.get("playback_stats.json") or {}
    usb_list = parsed_payloads.get("usb_profiles.json") or []
    loudness_obj = parsed_payloads.get("loudness_cache.json") or {}

    summary = {
        "valid": True,
        "format_version": int(manifest["format_version"]),
        "app_version": str(manifest.get("app_version") or ""),
        "created_at": str(manifest.get("created_at") or ""),
        "has_config": "config.json" in parsed_payloads,
        "archive_library_dir": str(cfg_obj.get("library_dir") or ""),
        "has_loudness_cache": "loudness_cache.json" in parsed_payloads,
        "total_uncompressed_bytes": total_uncompressed,
        "counts": {
            "playlists": len(playlists_parsed),
            "usb_profiles": len(usb_list),
            "radios": len(favs) + len(customs),
            "stats_tracks": len(stats_obj),
            "loudness_entries": len(loudness_obj),
        },
        "entries": sorted(archive_data_names),
    }
    return summary, parsed_payloads


def inspect_profile_backup(zip_path: Path | str) -> Dict[str, Any]:
    """Inspecte et valide une archive de sauvegarde `.zip` sans rien modifier sur le disque."""
    summary, _ = _validate_and_load_backup_archive(zip_path)
    return summary


def restore_profile_backup(
    zip_path: Path | str,
    preserve_library_path: bool = True,
    cfg: Optional[AppConfig] = None,
    db: Optional[SoundStashDB] = None,
    config_file: Optional[Path | str] = None,
    playlists_dir: Optional[Path | str] = None,
    stats_file: Optional[Path | str] = None,
    radios_file: Optional[Path | str] = None,
    backups_dir: Optional[Path | str] = None,
    reload_managers: bool = False,
) -> Dict[str, Any]:
    """
    Restaure une archive de profil validée :
    1. Validation complète (Zip Slip, zip-bomb, manifeste, SHA-256, JSON) avant toute écriture.
    2. Snapshot pré-restauration automatique `pre_restore_<timestamp>.zip`.
    3. Restauration atomique des fichiers JSON + réimport SQLite propre (`usb_profiles`, `loudness_cache`).
    4. Préservation de `library_dir` si `preserve_library_path=True` ou si le chemin archivé n'existe pas.
    """
    summary, payloads = _validate_and_load_backup_archive(zip_path)

    active_cfg = cfg if cfg is not None else config
    database = db or get_db()
    paths = _resolve_profile_paths(
        cfg=active_cfg,
        config_file=config_file,
        playlists_dir=playlists_dir,
        stats_file=stats_file,
        radios_file=radios_file,
        backups_dir=backups_dir,
    )

    # 1. Snapshot pré-restauration
    ts_slug = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    snapshot_path = paths["backups_dir"] / f"pre_restore_{ts_slug}.zip"
    snapshot_info = create_profile_backup(
        output_zip_path=snapshot_path,
        include_loudness_cache=False,
        cfg=active_cfg,
        db=database,
        config_file=paths["config_file"],
        playlists_dir=paths["playlists_dir"],
        stats_file=paths["stats_file"],
        radios_file=paths["radios_file"],
        backups_dir=paths["backups_dir"],
    )

    # 2. Restauration config.json (en préservant library_dir si demandé ou cible absente)
    existing_cfg_dict: Dict[str, Any] = {}
    if paths["config_file"].is_file():
        try:
            with open(paths["config_file"], "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                existing_cfg_dict = loaded
        except Exception:
            existing_cfg_dict = {}
    if not existing_cfg_dict and active_cfg is not None:
        existing_cfg_dict = active_cfg.dict() if hasattr(active_cfg, "dict") else dict(active_cfg)

    library_path_preserved = False
    restored_config = False
    if "config.json" in payloads:
        incoming_cfg = sanitize_config_dict(payloads["config.json"])
        merged_cfg = dict(existing_cfg_dict)
        merged_cfg.update(incoming_cfg)

        # Préserver les clés locales sensibles (ex: cookies_file local existant non présent dans le backup)
        if "cookies_file" in existing_cfg_dict:
            merged_cfg["cookies_file"] = existing_cfg_dict["cookies_file"]

        # Garde-fou portabilité library_dir / library_path
        local_lib = existing_cfg_dict.get("library_dir")
        arch_lib = incoming_cfg.get("library_dir")
        if preserve_library_path:
            if local_lib is not None:
                merged_cfg["library_dir"] = local_lib
                library_path_preserved = True
            elif arch_lib and not Path(str(arch_lib)).is_dir():
                merged_cfg["library_dir"] = None
                library_path_preserved = True
        else:
            if arch_lib and not Path(str(arch_lib)).is_dir():
                merged_cfg["library_dir"] = local_lib
                library_path_preserved = True

        # Idem pour video_library_dir si absent sur cette machine
        local_vid = existing_cfg_dict.get("video_library_dir")
        arch_vid = incoming_cfg.get("video_library_dir")
        if preserve_library_path and local_vid is not None:
            merged_cfg["video_library_dir"] = local_vid
        elif arch_vid and not Path(str(arch_vid)).is_dir():
            merged_cfg["video_library_dir"] = local_vid

        # Validation Pydantic si possible (repli dict brut si clé additionnelle)
        try:
            validated_cfg = AppConfig(**merged_cfg)
            final_cfg_dict = validated_cfg.dict()
        except Exception:
            final_cfg_dict = merged_cfg

        atomic_write_json(paths["config_file"], final_cfg_dict, indent=2)
        restored_config = True

        if active_cfg is not None:
            for k, v in final_cfg_dict.items():
                if hasattr(active_cfg, k):
                    try:
                        setattr(active_cfg, k, v)
                    except Exception:
                        pass

    # Re-résoudre les dossiers effectifs après éventuelle mise à jour de config
    target_paths = _resolve_profile_paths(
        cfg=active_cfg,
        config_file=paths["config_file"],
        playlists_dir=playlists_dir,
        stats_file=stats_file,
        radios_file=radios_file,
        backups_dir=paths["backups_dir"],
    )

    # 3. Playlists
    restored_playlists = 0
    playlists_map: Dict[str, Dict[str, Any]] = payloads.get("playlists") or {}
    if playlists_map:
        target_paths["playlists_dir"].mkdir(parents=True, exist_ok=True)
        for fname, pl_obj in playlists_map.items():
            # Double défense : basename uniquement
            safe_name = Path(fname).name
            if not safe_name.endswith(".json") or safe_name in (".", ".."):
                continue
            atomic_write_json(target_paths["playlists_dir"] / safe_name, pl_obj, indent=2)
            restored_playlists += 1

    # 4. Stats d'écoute
    restored_stats = False
    if "playback_stats.json" in payloads:
        atomic_write_json(target_paths["stats_file"], payloads["playback_stats.json"], indent=2)
        restored_stats = True

    # 5. Radios
    restored_radios = False
    rad_payload = payloads.get("radios.json") or payloads.get("radios_user.json")
    if rad_payload is not None:
        atomic_write_json(target_paths["radios_file"], rad_payload, indent=2)
        restored_radios = True

    # 6. Profils USB dans SQLite (sans toucher au fichier .db brut)
    restored_usb_profiles = 0
    usb_list = payloads.get("usb_profiles.json")
    if isinstance(usb_list, list):
        for prof in usb_list:
            if not isinstance(prof, dict):
                continue
            name = str(prof.get("name") or "").strip()
            if not name:
                continue
            pid = str(prof.get("id") or "").strip() or None
            prof_cfg = prof.get("config") if isinstance(prof.get("config"), dict) else {}
            last_sync = prof.get("last_sync_at")
            database.upsert_usb_profile(
                profile_id=pid,
                name=name,
                config_dict=prof_cfg,
                last_sync_at=last_sync,
            )
            restored_usb_profiles += 1

    # 7. Cache LUFS optionnel dans SQLite
    restored_loudness = 0
    loudness_map = payloads.get("loudness_cache.json")
    if isinstance(loudness_map, dict):
        for raw_p, vals in loudness_map.items():
            if not isinstance(vals, dict):
                continue
            lufs_val = vals.get("lufs")
            gain_val = vals.get("gain_db")
            if lufs_val is None:
                continue
            if database.update_track_loudness(raw_p, lufs_val, gain_val):
                restored_loudness += 1

    if reload_managers:
        try:
            from backend.deps import sync_portable_storage_managers
            sync_portable_storage_managers(active_cfg)
        except Exception as exc:
            logger.warning(f"Rechargement des gestionnaires après restauration ignoré : {exc}")

    return {
        "status": "ok",
        "snapshot_path": snapshot_info["zip_path"],
        "library_path_preserved": library_path_preserved,
        "restored": {
            "config": restored_config,
            "playlists": restored_playlists,
            "playback_stats": restored_stats,
            "radios": restored_radios,
            "usb_profiles": restored_usb_profiles,
            "loudness_entries": restored_loudness,
        },
        "inspection": summary,
    }
