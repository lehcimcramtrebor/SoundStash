"""
Docteur de bibliothèque SoundStash v8.0 (100 % local, non destructif par défaut).

Diagnostics disponibles :
- Doublons exacts : regroupement rapide par taille fichier (> 0) puis SHA-256 par blocs
  de 64 Ko, mis en cache dans `tracks.audio_hash` (SQLite) lorsque `mtime` est inchangé.
- Doublons probables : même `(artiste_normalisé, titre_normalisé)` (NFD sans accents/casse)
  et durée proche (±3 s), hors pistes déjà classées en doublons exacts.
- Faible bitrate : fichiers audio avec perte uniquement (MP3/M4A/AAC/OGG/Opus/WMA,
  hors FLAC/WAV/ALAC) sous le seuil demandé (`low_bitrate_kbps`, défaut 128).
- Fichiers corrompus / tronqués / manquants : absents du disque, taille 0 octet,
  illisibles par mutagen (ou en-tête audio invalide), et optionnellement vérifiés par
  `ffprobe` (`deep_check=True`, timeout strict 8 s/fichier, `CREATE_NO_WINDOW` Windows).

Actions manuelles sécurisées :
- Jamais de suppression automatique lors du diagnostic.
- Tous les chemins sont strictement confinés dans la racine bibliothèque (anti path-traversal).
- Mode par défaut `quarantine` : déplacement vers `<library_root>/.soundstash_quarantine/<timestamp>/`.
- Mode explicite `delete` : suppression des fichiers choisis + nettoyage des dossiers devenus vides.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from backend.config import FFPROBE_PATH, config
from backend.db import SoundStashDB, get_db, normalize_db_path
from backend.logger import get_logger

try:
    import mutagen  # type: ignore
except ImportError:  # pragma: no cover - environnement sans mutagen
    mutagen = None

logger = get_logger(__name__)

LOSSY_EXTENSIONS: Set[str] = {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wma"}
LOSSLESS_EXTENSIONS: Set[str] = {".flac", ".wav", ".alac", ".aiff", ".aif", ".wv", ".ape"}
QUARANTINE_DIR_NAME = ".soundstash_quarantine"
PORTABLE_META_DIR_NAME = ".soundstash"

HASH_CHUNK_SIZE = 65536
MIN_BITRATE_THRESHOLD = 32
MAX_BITRATE_THRESHOLD = 320
DEFAULT_BITRATE_THRESHOLD = 128
PROBABLE_DUP_DURATION_TOLERANCE_SEC = 3.0
FFPROBE_TIMEOUT_SEC = 8.0

_SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_WIN_RETRY_DELAYS = (0.05, 0.1, 0.15, 0.25, 0.4)


def _normalize_meta_text(value: Any) -> str:
    """Normalisation NFD sans accents, minuscules, ponctuation aplatie."""
    raw = str(value or "").strip()
    if not raw:
        return ""
    decomposed = unicodedata.normalize("NFD", raw)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    cleaned = _NON_ALNUM_RE.sub(" ", stripped.lower()).strip()
    return cleaned


def _to_bitrate_kbps(raw_bitrate: Any) -> Optional[float]:
    """Convertit un bitrate stocké en bps (ex: 128000) ou kbps (ex: 128) vers kbps."""
    if raw_bitrate is None or raw_bitrate == "":
        return None
    try:
        val = float(raw_bitrate)
    except (TypeError, ValueError):
        return None
    if val <= 0:
        return None
    if val > 1000.0:
        return round(val / 1000.0, 1)
    return round(val, 1)


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or val == "":
            return default
        return float(val)
    except (TypeError, ValueError):
        return default


def _is_lossless_track(ext: str, track: Dict[str, Any]) -> bool:
    ext_low = ext.lower()
    if ext_low in LOSSLESS_EXTENSIONS:
        return True
    codec = str(track.get("codec") or track.get("format") or "").strip().lower()
    if any(tok in codec for tok in ("flac", "alac", "pcm", "wav", "lossless")):
        return True
    return False


def _compute_sha256_file(file_path: Path) -> str:
    hasher = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(HASH_CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def _check_audio_header_fallback(file_path: Path, ext: str) -> Tuple[bool, str]:
    """
    Validation légère d'en-tête binaire utilisée uniquement si `mutagen` n'est pas installé.
    Retourne `(ok, reason)`.
    """
    try:
        with open(file_path, "rb") as f:
            head = f.read(4096)
    except OSError as exc:
        return False, f"read_error: {exc}"

    if not head:
        return False, "empty_file"

    ext_low = ext.lower()
    if ext_low == ".flac":
        return (True, "") if head.startswith(b"fLaC") else (False, "corrupted_header")
    if ext_low in (".ogg", ".opus"):
        return (True, "") if head.startswith(b"OggS") else (False, "corrupted_header")
    if ext_low == ".wav":
        return (True, "") if (len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE") else (False, "corrupted_header")
    if ext_low in (".m4a", ".mp4", ".alac"):
        return (True, "") if (len(head) >= 12 and b"ftyp" in head[:32]) else (False, "corrupted_header")
    if ext_low == ".mp3":
        if head.startswith(b"ID3"):
            return True, ""
        # Recherche d'un mot de synchro MPEG (11 bits à 1) dans les 4 premiers Ko
        for i in range(len(head) - 1):
            if head[i] == 0xFF and (head[i + 1] & 0xE0) == 0xE0:
                return True, ""
        return False, "corrupted_header"
    if ext_low == ".aac":
        if head.startswith(b"ID3"):
            return True, ""
        for i in range(len(head) - 1):
            if head[i] == 0xFF and (head[i + 1] & 0xF0) == 0xF0:
                return True, ""
        return False, "corrupted_header"
    if ext_low == ".wma":
        asf_guid = b"\x30\x26\xb2\x75\x8e\x66\xcf\x11"
        return (True, "") if head.startswith(asf_guid) else (False, "corrupted_header")
    return True, ""


def _check_mutagen_integrity(file_path: Path, ext: str) -> Tuple[bool, str, Optional[float]]:
    """
    Vérifie qu'un fichier audio est lisible.
    Utilise `mutagen.File` si installé, sinon validation d'en-tête binaire.
    Retourne `(ok, reason, detected_bitrate_kbps)`.
    """
    if mutagen is None:
        ok, reason = _check_audio_header_fallback(file_path, ext)
        return ok, reason, None

    try:
        audio = mutagen.File(str(file_path))
        if audio is None:
            return False, "unreadable_audio", None
        br_kbps = None
        info = getattr(audio, "info", None)
        if info is not None:
            br_kbps = _to_bitrate_kbps(getattr(info, "bitrate", None))
        return True, "", br_kbps
    except Exception as exc:
        return False, f"unreadable_audio: {exc}", None


def _run_ffprobe_check(file_path: Path, ffprobe_bin: Optional[str] = None) -> Tuple[bool, str]:
    """Vérification approfondie optionnelle via ffprobe (timeout strict 8 s, sans fenêtre Windows)."""
    exe = str(ffprobe_bin or FFPROBE_PATH or "ffprobe")
    if not Path(exe).exists() and shutil.which(exe) is None:
        return True, ""

    cmd = [
        exe,
        "-v", "error",
        "-show_entries", "format=duration,bit_rate",
        "-of", "json",
        str(file_path),
    ]
    kwargs: Dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": FFPROBE_TIMEOUT_SEC,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

    try:
        proc = subprocess.run(cmd, **kwargs)
    except subprocess.TimeoutExpired:
        return False, "ffprobe_timeout"
    except OSError as exc:
        logger.debug(f"ffprobe indisponible pour {file_path}: {exc}")
        return True, ""

    if proc.returncode != 0:
        err_msg = (proc.stderr or "").strip().splitlines()
        detail = err_msg[0][:160] if err_msg else f"code {proc.returncode}"
        return False, f"ffprobe_error: {detail}"

    try:
        payload = json.loads(proc.stdout or "{}")
        fmt = payload.get("format") or {}
        dur = _safe_float(fmt.get("duration"), -1.0)
        if dur <= 0:
            return False, "ffprobe_invalid_duration"
    except Exception:
        return False, "ffprobe_parse_error"

    return True, ""


def _keep_rank_key(item: Dict[str, Any]) -> Tuple[int, float, int, int, str]:
    """Clé de tri croissante : la première piste est recommandée à conserver."""
    is_lossless = 0 if item.get("is_lossless") else 1
    bitrate = float(item.get("bitrate_kbps") or 0.0)
    size = int(item.get("file_size") or 0)
    path_str = str(item.get("path") or "")
    return (is_lossless, -bitrate, -size, len(path_str), path_str.lower())


def _is_path_inside_root(candidate: Path, root: Path) -> bool:
    """Vérifie strictement par Path.is_relative_to qu'un chemin est enfant direct/indirect de root."""
    try:
        resolved_cand = candidate.resolve()
        resolved_root = root.resolve()
        if resolved_cand == resolved_root:
            return False
        if not resolved_cand.is_relative_to(resolved_root):
            return False
        rel_parts = [p.lower() for p in resolved_cand.relative_to(resolved_root).parts]
        if any(part in (QUARANTINE_DIR_NAME, PORTABLE_META_DIR_NAME) for part in rel_parts):
            return False
        return True
    except Exception:
        return False


def _retry_win_fs_op(fn, *args, **kwargs):
    """Exécute une opération fichier avec court retry pour les verrous temporaires Windows (5, 32, 33)."""
    last_err: Optional[Exception] = None
    for attempt in range(len(_WIN_RETRY_DELAYS) + 1):
        try:
            return fn(*args, **kwargs)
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


def scan_library_doctor(
    low_bitrate_kbps: int = DEFAULT_BITRATE_THRESHOLD,
    deep_check: bool = False,
    db: Optional[SoundStashDB] = None,
    library_root: Optional[Path | str] = None,
    ffprobe_path: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Exécute un diagnostic complet non destructif sur les pistes indexées dans SQLite.
    Ne modifie ni ne supprime aucun fichier audio ; met uniquement en cache `tracks.audio_hash`.
    """
    t0 = time.monotonic()
    threshold = max(MIN_BITRATE_THRESHOLD, min(MAX_BITRATE_THRESHOLD, int(low_bitrate_kbps or DEFAULT_BITRATE_THRESHOLD)))
    database = db or get_db()
    raw_tracks = database.get_tracks_for_doctor()

    root_resolved: Optional[Path] = None
    raw_root = library_root if library_root is not None else getattr(config, "library_dir", None)
    if raw_root:
        try:
            p = Path(raw_root)
            if p.exists() and p.is_dir():
                root_resolved = p.resolve()
        except Exception:
            root_resolved = None

    enriched: List[Dict[str, Any]] = []
    corrupted: List[Dict[str, Any]] = []
    size_buckets: Dict[int, List[Dict[str, Any]]] = {}

    for tr in raw_tracks:
        raw_path = str(tr.get("path") or "").strip()
        if not raw_path:
            continue
        p = Path(raw_path)
        ext = p.suffix.lower()
        db_mtime = _safe_float(tr.get("mtime"), 0.0)
        db_size = int(tr.get("file_size") or 0)
        duration = _safe_float(tr.get("duration"), 0.0)
        bitrate_kbps = _to_bitrate_kbps(tr.get("bitrate"))
        is_lossless = _is_lossless_track(ext, tr)
        title = str(tr.get("title") or p.stem)
        artist = str(tr.get("artist") or tr.get("album_artist") or "")
        album = str(tr.get("album") or "")
        folder_path = str(tr.get("folder_path") or p.parent)

        if not p.is_file():
            corrupted.append({
                "path": raw_path,
                "title": title,
                "artist": artist,
                "album": album,
                "ext": ext,
                "file_size": 0,
                "reason": "missing",
            })
            continue

        try:
            st = p.stat()
            disk_size = int(st.st_size)
            disk_mtime = float(st.st_mtime)
        except OSError as exc:
            corrupted.append({
                "path": raw_path,
                "title": title,
                "artist": artist,
                "album": album,
                "ext": ext,
                "file_size": db_size,
                "reason": f"stat_error: {exc}",
            })
            continue

        if disk_size == 0:
            corrupted.append({
                "path": raw_path,
                "title": title,
                "artist": artist,
                "album": album,
                "ext": ext,
                "file_size": 0,
                "reason": "empty_file",
            })
            continue

        ok_integrity, bad_reason, detected_br = _check_mutagen_integrity(p, ext)
        if bitrate_kbps is None and detected_br is not None:
            bitrate_kbps = detected_br

        is_corrupt = False
        if not ok_integrity:
            corrupted.append({
                "path": raw_path,
                "title": title,
                "artist": artist,
                "album": album,
                "ext": ext,
                "file_size": disk_size,
                "reason": bad_reason,
            })
            is_corrupt = True
        elif deep_check:
            ok_probe, probe_reason = _run_ffprobe_check(p, ffprobe_bin=ffprobe_path)
            if not ok_probe:
                corrupted.append({
                    "path": raw_path,
                    "title": title,
                    "artist": artist,
                    "album": album,
                    "ext": ext,
                    "file_size": disk_size,
                    "reason": probe_reason,
                })
                is_corrupt = True

        item = {
            "path": raw_path,
            "norm_path": normalize_db_path(raw_path),
            "title": title,
            "artist": artist,
            "album": album,
            "folder_path": folder_path,
            "ext": ext,
            "file_size": disk_size,
            "disk_mtime": disk_mtime,
            "db_mtime": db_mtime,
            "duration": round(duration, 2),
            "bitrate_kbps": bitrate_kbps,
            "is_lossless": is_lossless,
            "cached_hash": str(tr.get("audio_hash") or "").strip(),
            "is_corrupt": is_corrupt,
        }
        enriched.append(item)
        if not is_corrupt:
            size_buckets.setdefault(disk_size, []).append(item)

    # 1. Doublons exacts : SHA-256 uniquement sur les groupes de même taille >= 2
    new_hashes: List[Tuple[str, str]] = []
    hashes_computed = 0
    hashes_from_cache = 0
    exact_duplicates: List[Dict[str, Any]] = []
    exact_dup_paths: Set[str] = set()

    for file_size, bucket in size_buckets.items():
        if len(bucket) < 2:
            continue
        by_hash: Dict[str, List[Dict[str, Any]]] = {}
        for item in bucket:
            cached = item["cached_hash"]
            mtime_unchanged = item["db_mtime"] > 0 and abs(item["disk_mtime"] - item["db_mtime"]) <= 0.05
            if cached and _SHA256_HEX_RE.match(cached) and mtime_unchanged:
                digest = cached.lower()
                hashes_from_cache += 1
            else:
                try:
                    digest = _compute_sha256_file(Path(item["path"]))
                    hashes_computed += 1
                    new_hashes.append((item["path"], digest))
                except OSError:
                    continue
            by_hash.setdefault(digest, []).append(item)

        for digest, group in by_hash.items():
            if len(group) < 2:
                continue
            ordered = sorted(group, key=_keep_rank_key)
            keep_path = ordered[0]["path"]
            group_tracks = []
            for idx, tr_item in enumerate(ordered):
                exact_dup_paths.add(tr_item["norm_path"])
                group_tracks.append({
                    "path": tr_item["path"],
                    "title": tr_item["title"],
                    "artist": tr_item["artist"],
                    "album": tr_item["album"],
                    "folder_path": tr_item["folder_path"],
                    "ext": tr_item["ext"],
                    "bitrate_kbps": tr_item["bitrate_kbps"],
                    "duration": tr_item["duration"],
                    "file_size": tr_item["file_size"],
                    "recommended_keep": idx == 0,
                })
            exact_duplicates.append({
                "group_id": f"exact_{digest[:12]}",
                "hash": digest,
                "file_size": file_size,
                "count": len(group_tracks),
                "wasted_bytes": file_size * (len(group_tracks) - 1),
                "recommended_keep_path": keep_path,
                "tracks": group_tracks,
            })

    if new_hashes:
        try:
            database.update_track_hashes_batch(new_hashes)
        except Exception as exc:
            logger.warning(f"Impossible de persister les empreintes audio_hash : {exc}")

    exact_duplicates.sort(key=lambda g: (-int(g["wasted_bytes"]), str(g["group_id"])))

    # 2. Doublons probables (métadonnées normalisées + durée ±3 s, hors doublons exacts)
    meta_buckets: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
    for item in enriched:
        if item["is_corrupt"] or item["norm_path"] in exact_dup_paths:
            continue
        n_artist = _normalize_meta_text(item["artist"])
        n_title = _normalize_meta_text(item["title"])
        if not n_title or not n_artist:
            continue
        meta_buckets.setdefault((n_artist, n_title), []).append(item)

    probable_duplicates: List[Dict[str, Any]] = []
    prob_idx = 0
    for (n_artist, n_title), candidates in meta_buckets.items():
        if len(candidates) < 2:
            continue
        # Regroupement par proximité de durée (±3 s)
        sorted_cands = sorted(candidates, key=lambda x: x["duration"])
        clusters: List[List[Dict[str, Any]]] = []
        for cand in sorted_cands:
            placed = False
            for cl in clusters:
                ref_dur = cl[0]["duration"]
                if ref_dur <= 0 or cand["duration"] <= 0 or abs(cand["duration"] - ref_dur) <= PROBABLE_DUP_DURATION_TOLERANCE_SEC:
                    cl.append(cand)
                    placed = True
                    break
            if not placed:
                clusters.append([cand])

        for cl in clusters:
            if len(cl) < 2:
                continue
            prob_idx += 1
            ordered = sorted(cl, key=_keep_rank_key)
            fmt_descs: List[str] = []
            for tr_item in ordered:
                ext_lbl = tr_item["ext"].lstrip(".").upper() or "?"
                if tr_item["is_lossless"]:
                    fmt_descs.append(ext_lbl)
                elif tr_item["bitrate_kbps"]:
                    fmt_descs.append(f"{ext_lbl} {int(round(tr_item['bitrate_kbps']))} kbps")
                else:
                    fmt_descs.append(ext_lbl)
            unique_fmts = list(dict.fromkeys(fmt_descs))
            diff_label = " vs ".join(unique_fmts) if len(unique_fmts) > 1 else unique_fmts[0]

            tracks_out = []
            for idx, tr_item in enumerate(ordered):
                tracks_out.append({
                    "path": tr_item["path"],
                    "title": tr_item["title"],
                    "artist": tr_item["artist"],
                    "album": tr_item["album"],
                    "folder_path": tr_item["folder_path"],
                    "ext": tr_item["ext"],
                    "bitrate_kbps": tr_item["bitrate_kbps"],
                    "is_lossless": tr_item["is_lossless"],
                    "duration": tr_item["duration"],
                    "file_size": tr_item["file_size"],
                    "recommended_keep": idx == 0,
                })
            probable_duplicates.append({
                "group_id": f"probable_{prob_idx}",
                "normalized_key": f"{n_artist} - {n_title}",
                "artist": ordered[0]["artist"],
                "title": ordered[0]["title"],
                "count": len(tracks_out),
                "differences": diff_label,
                "recommended_keep_path": ordered[0]["path"],
                "tracks": tracks_out,
            })

    probable_duplicates.sort(key=lambda g: (str(g["artist"]).lower(), str(g["title"]).lower()))

    # 3. Faible bitrate (avec perte uniquement, hors FLAC/WAV/ALAC)
    low_bitrate: List[Dict[str, Any]] = []
    for item in enriched:
        if item["is_corrupt"] or item["is_lossless"]:
            continue
        if item["ext"] not in LOSSY_EXTENSIONS:
            continue
        br = item["bitrate_kbps"]
        if br is not None and 0 < br < threshold:
            low_bitrate.append({
                "path": item["path"],
                "title": item["title"],
                "artist": item["artist"],
                "album": item["album"],
                "folder_path": item["folder_path"],
                "ext": item["ext"],
                "bitrate_kbps": br,
                "threshold_kbps": threshold,
                "file_size": item["file_size"],
                "duration": item["duration"],
            })

    low_bitrate.sort(key=lambda x: (float(x["bitrate_kbps"] or 0.0), str(x["path"]).lower()))
    corrupted.sort(key=lambda x: (str(x["reason"]), str(x["path"]).lower()))

    reclaimable_bytes = sum(int(g["wasted_bytes"]) for g in exact_duplicates)
    elapsed_ms = int((time.monotonic() - t0) * 1000)

    return {
        "exact_duplicates": exact_duplicates,
        "probable_duplicates": probable_duplicates,
        "low_bitrate": low_bitrate,
        "corrupted": corrupted,
        "summary": {
            "total_tracks_scanned": len(raw_tracks),
            "exact_duplicate_groups": len(exact_duplicates),
            "exact_duplicate_files": sum(int(g["count"]) for g in exact_duplicates),
            "exact_duplicate_redundant": sum(int(g["count"]) - 1 for g in exact_duplicates),
            "reclaimable_bytes": reclaimable_bytes,
            "probable_duplicate_groups": len(probable_duplicates),
            "probable_duplicate_files": sum(int(g["count"]) for g in probable_duplicates),
            "low_bitrate_count": len(low_bitrate),
            "low_bitrate_kbps": threshold,
            "corrupted_count": len(corrupted),
            "deep_check": bool(deep_check),
            "hashes_computed": hashes_computed,
            "hashes_from_cache": hashes_from_cache,
            "library_root": str(root_resolved) if root_resolved else "",
            "elapsed_ms": elapsed_ms,
        },
    }


def _cleanup_empty_parents(start_dir: Path, root_resolved: Path) -> int:
    """Supprime les dossiers parents devenus vides sans jamais remonter jusqu'à root_resolved."""
    removed = 0
    curr = start_dir
    while True:
        try:
            curr_res = curr.resolve()
        except Exception:
            break
        if curr_res == root_resolved or not curr_res.is_relative_to(root_resolved):
            break
        if curr_res.name.lower() in (QUARANTINE_DIR_NAME, PORTABLE_META_DIR_NAME):
            break
        try:
            if any(curr_res.iterdir()):
                break
            _retry_win_fs_op(curr_res.rmdir)
            removed += 1
            curr = curr_res.parent
        except OSError:
            break
    return removed


def quarantine_or_delete_tracks(
    paths: Sequence[str],
    mode: str = "quarantine",
    library_root: Optional[Path | str] = None,
    db: Optional[SoundStashDB] = None,
    indexer: Any = None,
) -> Dict[str, Any]:
    """
    Met en quarantaine (défaut) ou supprime explicitement les pistes sélectionnées par l'utilisateur.
    Tout chemin hors de la racine bibliothèque est strictement rejeté (anti path-traversal).
    """
    clean_mode = str(mode or "quarantine").strip().lower()
    if clean_mode not in ("quarantine", "delete"):
        raise ValueError(f"Mode d'action invalide : '{mode}'. Attendu : 'quarantine' ou 'delete'.")

    raw_root = library_root if library_root is not None else getattr(config, "library_dir", None)
    if not raw_root:
        raise ValueError("Aucun dossier bibliothèque configuré.")
    root_resolved = Path(raw_root).resolve()
    if not root_resolved.is_dir():
        raise ValueError(f"Le dossier bibliothèque est introuvable : {root_resolved}")

    database = db or get_db()
    unique_paths: List[str] = []
    seen: Set[str] = set()
    for raw in paths or []:
        s = str(raw or "").strip()
        if not s:
            continue
        key = normalize_db_path(s)
        if key not in seen:
            seen.add(key)
            unique_paths.append(s)

    ts_label = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    quarantine_batch_dir = root_resolved / QUARANTINE_DIR_NAME / ts_label

    processed: List[Dict[str, str]] = []
    rejected: List[Dict[str, str]] = []
    errors: List[Dict[str, str]] = []
    cleaned_dirs = 0
    db_paths_to_remove: List[str] = []

    for raw_p in unique_paths:
        cand = Path(raw_p)
        if not _is_path_inside_root(cand, root_resolved):
            rejected.append({
                "path": raw_p,
                "reason": "Chemin hors du dossier bibliothèque (refusé par sécurité).",
            })
            continue

        resolved_src = cand.resolve()
        if not resolved_src.exists():
            # Piste déjà disparue du disque (ex: signalée 'missing') : nettoyage de l'index SQLite
            db_paths_to_remove.append(raw_p)
            db_paths_to_remove.append(str(resolved_src))
            processed.append({
                "path": raw_p,
                "action": "removed_missing_from_index",
                "destination": "",
            })
            continue

        if not resolved_src.is_file():
            rejected.append({
                "path": raw_p,
                "reason": "La cible n'est pas un fichier.",
            })
            continue

        try:
            if clean_mode == "quarantine":
                rel = resolved_src.relative_to(root_resolved)
                dest = quarantine_batch_dir / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists():
                    stem = dest.stem
                    suffix = dest.suffix
                    counter = 1
                    while dest.exists():
                        dest = dest.parent / f"{stem}_{counter}{suffix}"
                        counter += 1
                _retry_win_fs_op(shutil.move, str(resolved_src), str(dest))
                cleaned_dirs += _cleanup_empty_parents(resolved_src.parent, root_resolved)
                processed.append({
                    "path": str(resolved_src),
                    "action": "quarantined",
                    "destination": str(dest),
                })
            else:
                _retry_win_fs_op(resolved_src.unlink)
                cleaned_dirs += _cleanup_empty_parents(resolved_src.parent, root_resolved)
                processed.append({
                    "path": str(resolved_src),
                    "action": "deleted",
                    "destination": "",
                })
            db_paths_to_remove.append(raw_p)
            db_paths_to_remove.append(str(resolved_src))
        except Exception as exc:
            errors.append({
                "path": str(resolved_src),
                "error": str(exc),
            })

    db_removed = 0
    if db_paths_to_remove:
        try:
            db_removed = database.delete_tracks_by_paths(db_paths_to_remove)
        except Exception as exc:
            logger.warning(f"Erreur nettoyage SQLite après action Docteur : {exc}")

    # Synchronisation non bloquante de library_indexer en mémoire si fourni
    if indexer is not None and processed:
        try:
            if hasattr(indexer, "scan") and root_resolved.is_dir():
                indexer.scan(force=True, custom_dir=str(root_resolved))
        except Exception as exc:
            logger.debug(f"Rafraîchissement library_indexer après Docteur ignoré : {exc}")

    return {
        "status": "ok",
        "mode": clean_mode,
        "processed_count": len(processed),
        "rejected_count": len(rejected),
        "error_count": len(errors),
        "db_removed": db_removed,
        "cleaned_empty_dirs": cleaned_dirs,
        "quarantine_dir": str(quarantine_batch_dir) if (clean_mode == "quarantine" and any(p["action"] == "quarantined" for p in processed)) else "",
        "processed": processed,
        "rejected": rejected,
        "errors": errors,
    }
