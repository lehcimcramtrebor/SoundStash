"""CD Ripper orchestration service (CdRipperManager singleton).

Manages exclusive per-drive locking, staging in
``temp_downloads/.downloading/cdrip_<task_id>/``, multi-CD ``CD <N>/``
organization, Windows-safe path sanitization (<= 240 chars), ``.album_meta.json``
and ``.cd_rip_report.json`` persistence, ``cover.jpg`` normalization, batch
tagging via ``kid3-cli.exe``, atomic promotion to ``temp_downloads/``, NSIS
lock coordination, and throttled WebSocket notifications.
"""

from __future__ import annotations

import asyncio
import copy
import json
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import unicodedata
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend.config import KID3_CLI_PATH, TEMP_DOWNLOAD_DIR, config
from backend.downloader import set_download_lock_state
from backend.library_indexer import (
    DISC_SUBFOLDER_RE,
    clean_genre_str,
    is_artist_compatible,
    library_indexer,
    normalize_text,
)
from backend.logger import get_logger
from backend.tagger_pkg.album_info import invalidate_album_cache
from backend.tagger_pkg.audio_metadata import _kid3_escape
from backend.tagger_pkg.covers import normalize_cover_artwork
from backend.tagger_pkg.text_utils import clean_artist_name, strip_feat_from_artist
from backend.ws_manager import _dispatch_ws_payload, dispatch_temp_updated

from .discid_toc import DiscTocAnalysis, analyze_toc, decode_cdtext_packs
from .extractor import (
    AUDIO_FORMATS,
    DEFAULT_AUDIO_FORMAT,
    ERROR_PAUSE_CONSECUTIVE_TIMEOUTS,
    ERROR_PAUSE_UNREADABLE_THRESHOLD,
    WATCHDOG_STALL_TIMEOUT_SEC,
    AlbumRipReport,
    CdSectorExtractor,
    CdTrackPauseDecision,
    RipMode,
    TrackErrorPauseInfo,
    TrackRipReport,
    build_album_rip_report,
    write_rip_report,
)
from .metadata_mb import fetch_cd_cover_artwork, lookup_discid_musicbrainz
from .win32_ioctl import (
    DEFAULT_EJECT_TIMEOUT_SEC,
    ERROR_INVALID_HANDLE,
    ERROR_MEDIA_CHANGED,
    ERROR_NO_MEDIA_IN_DRIVE,
    ERROR_NOT_READY,
    SECTOR_SIZE_CDDA,
    TRACK_MODE_CDDA,
    CdDriveError,
    CdDriveTransport,
    CdMediaNotReadyError,
    CdReadCancelledError,
    DriveInfo,
    Win32CdDriveTransport,
    eject_optical_drive_windows,
    normalize_drive_letter,
)

logger = get_logger(__name__)

DOS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)
WINDOWS_ILLEGAL_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
MAX_WINDOWS_PATH_LEN = 240
PROGRESS_THROTTLE_SECONDS = 0.20
WATCHDOG_POLL_INTERVAL_SEC = 0.5
REINSERT_WAIT_TIMEOUT_SEC = 8.0
REINSERT_POLL_INTERVAL_SEC = 0.4
ACTIVE_RIP_STATES = frozenset(
    {"starting", "ripping", "paused_on_error", "waiting_for_disc", "tagging", "promoting"}
)
PAUSE_REASON_MESSAGES: dict[str, str] = {
    "scratched_sectors": (
        "Plusieurs secteurs illisibles ont été détectés sur cette piste "
        "(disque rayé ou sale)."
    ),
    "read_timeouts": (
        "Le lecteur optique enchaîne les délais d'attente dépassés sur cette piste."
    ),
    "drive_stalled": (
        "Le lecteur optique ne progresse plus depuis 25 secondes sur cette piste."
    ),
    "unrecoverable_track": (
        "Cette piste paraît irrécupérable avec ce lecteur : "
        "les options de récupération déjà tentées ont échoué."
    ),
}
UNRECOVERABLE_CONSECUTIVE_STALLS = 2
PREVIEW_BLOCK_SECTORS = 16
PREVIEW_MIN_DURATION_SEC = 5
PREVIEW_MAX_DURATION_SEC = 90
PREVIEW_DEFAULT_DURATION_SEC = 45
_RETRYABLE_WINERRORS = (5, 32, 33, 145)
_FS_RETRY_DELAYS = (0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50)
_STOP_PRIORITY_ACTIONS = frozenset({"abort_keep_done", "stop_and_delete"})
SESSION_HISTORY_MAX_ENTRIES = 20


def _is_missing_or_changed_media_error(exc: BaseException) -> bool:
    if isinstance(exc, CdMediaNotReadyError):
        return True
    winerr = getattr(exc, "winerror", None)
    return winerr in (ERROR_NOT_READY, ERROR_NO_MEDIA_IN_DRIVE, ERROR_MEDIA_CHANGED)


def _is_retryable_fs_error(exc: BaseException) -> bool:
    if isinstance(exc, PermissionError):
        return True
    if isinstance(exc, OSError):
        return getattr(exc, "winerror", None) in _RETRYABLE_WINERRORS
    return False


def _retry_fs_op(fn: Any, label: str) -> Any:
    """Execute a filesystem operation with short backoff retries on Windows lock errors."""
    last_exc: BaseException | None = None
    for attempt in range(len(_FS_RETRY_DELAYS) + 1):
        try:
            return fn()
        except Exception as exc:
            if not _is_retryable_fs_error(exc) or attempt >= len(_FS_RETRY_DELAYS):
                raise
            last_exc = exc
            delay = _FS_RETRY_DELAYS[attempt]
            logger.debug(f"Retry {attempt + 1}/{len(_FS_RETRY_DELAYS)} ({label}) after lock error: {exc}")
            time.sleep(delay)
    if last_exc is not None:
        raise last_exc
    return None


def _copy_tree_with_verify(src_dir: Path, dst_dir: Path) -> None:
    """Copy a directory tree file-by-file with retry and size verification."""
    dst_dir.mkdir(parents=True, exist_ok=True)
    for root, dirs, files in os.walk(src_dir):
        rel = Path(root).relative_to(src_dir)
        target_root = dst_dir / rel
        target_root.mkdir(parents=True, exist_ok=True)
        for dname in dirs:
            (target_root / dname).mkdir(parents=True, exist_ok=True)
        for fname in files:
            src_file = Path(root) / fname
            dst_file = target_root / fname
            _retry_fs_op(lambda s=src_file, d=dst_file: shutil.copy2(str(s), str(d)), f"copy2 {fname}")
            if not dst_file.is_file() or dst_file.stat().st_size != src_file.stat().st_size:
                raise OSError(f"Copy verification failed for {dst_file}")


def _deliver_dir_to_sas(src_dir: Path, dst_dir: Path) -> None:
    """Move a staged directory into the Sas, falling back to per-file copy2 on Windows locks."""
    try:
        _retry_fs_op(lambda: shutil.move(str(src_dir), str(dst_dir)), f"move {src_dir.name}")
    except Exception as exc:
        if not _is_retryable_fs_error(exc):
            raise
        logger.warning(
            f"Move locked for '{src_dir}' -> '{dst_dir}' ({exc}); falling back to verified copy2."
        )
        _copy_tree_with_verify(src_dir, dst_dir)


def _deliver_file_to_sas(src_file: Path, dst_file: Path) -> None:
    """Move a staged file into the Sas, falling back to copy2 on Windows locks."""
    dst_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        _retry_fs_op(lambda: shutil.move(str(src_file), str(dst_file)), f"move {src_file.name}")
    except Exception as exc:
        if not _is_retryable_fs_error(exc):
            raise
        logger.warning(
            f"File move locked for '{src_file.name}' ({exc}); falling back to verified copy2."
        )
        _retry_fs_op(lambda: shutil.copy2(str(src_file), str(dst_file)), f"copy2 {src_file.name}")
        if not dst_file.is_file():
            raise OSError(f"File copy verification failed for {dst_file}")


def _best_effort_rmtree(path: Path, label: str = "cleanup") -> None:
    """Remove a directory tree with retries; never raises if Windows/Drive still holds a lock."""
    if not path.exists():
        return
    try:
        _retry_fs_op(lambda: shutil.rmtree(str(path)), label)
    except Exception as exc:
        logger.warning(f"Best-effort cleanup deferred for '{path}' ({label}): {exc}")


def build_wav_header(
    data_bytes: int,
    sample_rate: int = 44100,
    channels: int = 2,
    bits_per_sample: int = 16,
) -> bytes:
    """Build a standard 44-byte RIFF/WAVE PCM header."""
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    riff_size = 36 + max(0, int(data_bytes))
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        max(0, int(data_bytes)),
    )


class CdTrackPreviewSession:
    """Managed streaming session reading raw CDDA sectors for WAV preview."""

    def __init__(
        self,
        transport: CdDriveTransport,
        drive_letter: str,
        handle: int,
        start_lba: int,
        total_sectors: int,
        cancel_event: threading.Event,
        done_event: threading.Event,
        on_close: Any = None,
    ) -> None:
        self._transport = transport
        self.drive_letter = drive_letter
        self._handle: int | None = handle
        self._cur_lba = int(start_lba)
        self._remaining = max(0, int(total_sectors))
        self.total_sectors = self._remaining
        self.data_bytes = self._remaining * SECTOR_SIZE_CDDA
        self.wav_header = build_wav_header(self.data_bytes)
        self.cancel_event = cancel_event
        self.done_event = done_event
        self._on_close = on_close
        self._closed = False
        self._close_lock = threading.Lock()

    def read_next_chunk(self) -> bytes:
        if self._closed or self.cancel_event.is_set() or self._remaining <= 0 or self._handle is None:
            return b""
        count = min(PREVIEW_BLOCK_SECTORS, self._remaining)
        try:
            data = self._transport.read_raw_sectors(
                self._handle,
                self._cur_lba,
                count,
                TRACK_MODE_CDDA,
                timeout_ms=8000,
                cancel_event=self.cancel_event,
            )
        except CdReadCancelledError:
            return b""
        except Exception as exc:
            logger.debug(f"CD preview read ended on {self.drive_letter} LBA {self._cur_lba}: {exc}")
            return b""
        self._cur_lba += count
        self._remaining -= count
        return bytes(data)

    def close(self) -> None:
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
            self.cancel_event.set()
            h = self._handle
            self._handle = None
        if h is not None:
            try:
                self._transport.close_drive(h)
            except Exception:
                pass
        self.done_event.set()
        if callable(self._on_close):
            try:
                self._on_close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Path Sanitization Helpers
# ---------------------------------------------------------------------------


def _normalize_basic_label(text: str | None) -> str:
    """Unicode NFD, lowercase, punctuation/whitespace normalization without stripping words."""
    if not text:
        return ""
    s = unicodedata.normalize("NFD", str(text).strip().lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = s.replace("&", " and ").replace("+", " and ")
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _format_label_from_track(filename: str, bitrate_kbps: int | None) -> str:
    ext = Path(filename or "").suffix.lower()
    if ext == ".flac":
        return "FLAC"
    if ext == ".wav":
        return "WAV"
    if ext == ".mp3":
        return f"MP3 {int(bitrate_kbps)} kbps" if bitrate_kbps and bitrate_kbps > 0 else "MP3"
    if ext == ".opus":
        return f"Opus {int(bitrate_kbps)} kbps" if bitrate_kbps and bitrate_kbps > 0 else "Opus"
    if ext == ".ogg":
        return f"OGG {int(bitrate_kbps)} kbps" if bitrate_kbps and bitrate_kbps > 0 else "OGG"
    if ext == ".m4a":
        if bitrate_kbps and bitrate_kbps >= 450:
            return "ALAC"
        return f"AAC/M4A {int(bitrate_kbps)} kbps" if bitrate_kbps and bitrate_kbps > 0 else "M4A"
    if ext:
        return ext.lstrip(".").upper()
    return "Audio"


def _infer_disc_number_from_relpath(rel_path: str | None) -> int | None:
    if not rel_path:
        return None
    parts = Path(rel_path).parts
    if len(parts) >= 2:
        m = DISC_SUBFOLDER_RE.match(parts[0])
        if m and m.group(1):
            try:
                return max(1, int(m.group(1)))
            except ValueError:
                pass
    return None


def check_library_duplicates(
    artist: str,
    album: str,
    disc_number: int | None = None,
    indexer: Any = None,
) -> dict[str, Any]:
    """Detect whether Artist + Album already exists in the configured music library.

    Uses accent-insensitive (NFD), case-insensitive, punctuation-tolerant matching
    reusing ``normalize_text`` and ``is_artist_compatible`` from ``library_indexer``.
    """
    raw_artist = (artist or "").strip()
    raw_album = (album or "").strip()
    norm_artist = normalize_text(raw_artist)
    norm_album = normalize_text(raw_album)
    basic_artist = _normalize_basic_label(raw_artist)
    basic_album = _normalize_basic_label(raw_album)

    if not norm_album and not basic_album:
        return {
            "exists": False,
            "matches": [],
            "recommended_action": "merge",
            "same_disc_exists": False,
            "existing_disc_numbers": [],
        }
    if not norm_artist and not basic_artist:
        return {
            "exists": False,
            "matches": [],
            "recommended_action": "merge",
            "same_disc_exists": False,
            "existing_disc_numbers": [],
        }

    idx = indexer if indexer is not None else library_indexer
    try:
        if hasattr(idx, "ensure_tracks_indexed"):
            idx.ensure_tracks_indexed()
    except Exception:
        pass

    req_disc: int | None = None
    if disc_number is not None:
        try:
            d_val = int(disc_number)
            if d_val >= 1:
                req_disc = d_val
        except (TypeError, ValueError):
            req_disc = None

    matches: list[dict[str, Any]] = []
    all_existing_discs: set[int] = set()

    for alb in idx.get_all_albums():
        if getattr(alb, "source", "library") == "temp":
            continue
        alb_norm_title = alb.norm_album or normalize_text(alb.album)
        alb_basic_title = _normalize_basic_label(alb.album)
        title_match = (
            (bool(norm_album) and alb_norm_title == norm_album)
            or (bool(basic_album) and alb_basic_title == basic_album)
        )
        if not title_match:
            continue

        alb_norm_artist = alb.norm_artist or normalize_text(alb.artist)
        alb_basic_artist = _normalize_basic_label(alb.artist)
        art_compat, _ = is_artist_compatible(norm_artist, alb_norm_artist)
        artist_match = (
            art_compat
            or (bool(basic_artist) and alb_basic_artist == basic_artist)
        )
        if not artist_match:
            continue

        tracks = list(getattr(alb, "tracks", None) or [])
        track_count = len(tracks) if tracks else int(getattr(alb, "track_count", 0) or 0)
        disc_set: set[int] = set()
        fmt_set: set[str] = set()

        for trk in tracks:
            d_num = getattr(trk, "disc_number", None)
            inferred = _infer_disc_number_from_relpath(getattr(trk, "rel_path", ""))
            if inferred is not None:
                disc_set.add(inferred)
            elif d_num is not None and int(d_num) >= 1:
                disc_set.add(int(d_num))
            else:
                disc_set.add(1)
            fmt_set.add(
                _format_label_from_track(
                    getattr(trk, "filename", "") or getattr(trk, "rel_path", ""),
                    getattr(trk, "bitrate_kbps", None),
                )
            )

        alb_path_obj = Path(alb.path)
        if not disc_set and alb_path_obj.is_dir():
            try:
                for sub in alb_path_obj.iterdir():
                    if sub.is_dir():
                        m = DISC_SUBFOLDER_RE.match(sub.name)
                        if m and m.group(1):
                            disc_set.add(max(1, int(m.group(1))))
            except Exception:
                pass
        if not disc_set and track_count > 0:
            disc_set.add(1)
        if not fmt_set:
            fmt_set.add("FLAC" if getattr(alb, "is_flac", False) else "Audio")

        sorted_discs = sorted(disc_set)
        all_existing_discs.update(sorted_discs)
        same_disc = True if req_disc is None else (req_disc in disc_set)
        resolved_dir = str(alb_path_obj.resolve()) if alb_path_obj.exists() else str(alb.path)

        matches.append(
            {
                "artist": alb.artist,
                "album": alb.album,
                "track_count": track_count,
                "formats": sorted(fmt_set),
                "disc_numbers": sorted_discs,
                "same_disc_exists": same_disc,
                "album_dir": resolved_dir,
                "album_dirs": [resolved_dir],
            }
        )

    exists = len(matches) > 0
    any_same_disc = any(m["same_disc_exists"] for m in matches) if exists else False
    sorted_all_discs = sorted(all_existing_discs)
    if not exists:
        recommended_action = "merge"
    elif req_disc is not None and not any_same_disc:
        recommended_action = "merge"
    elif len(sorted_all_discs) > 1:
        recommended_action = "replace_disc"
    else:
        recommended_action = "replace_album"

    return {
        "exists": exists,
        "matches": matches,
        "recommended_action": recommended_action,
        "same_disc_exists": any_same_disc,
        "existing_disc_numbers": sorted_all_discs,
    }


def sanitize_windows_component(name: str, fallback: str = "Untitled") -> str:
    """Clean a single folder/file name component for Windows filesystems."""
    cleaned = WINDOWS_ILLEGAL_CHARS_RE.sub("_", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned:
        cleaned = fallback
    stem_upper = cleaned.split(".", 1)[0].upper()
    if stem_upper in DOS_RESERVED_NAMES:
        cleaned = f"_{cleaned}"
    return cleaned


def build_safe_track_path(
    target_dir: Path,
    track_number: int,
    raw_title: str,
    extension: str,
    max_path_len: int = MAX_WINDOWS_PATH_LEN,
) -> Path:
    """Build a Windows-safe track path capped at ``<= 240`` characters."""
    prefix = f"{track_number:02d} "
    safe_title = sanitize_windows_component(raw_title, fallback=f"Track {track_number:02d}")
    ext = extension if extension.startswith(".") else f".{extension}"

    dir_str = str(target_dir.resolve())
    # Reserve dir + '\' + prefix + ext
    budget = max_path_len - (len(dir_str) + 1 + len(prefix) + len(ext))
    if budget < 8:
        safe_title = f"T{track_number:02d}"
    elif len(safe_title) > budget:
        safe_title = safe_title[:budget].rstrip(" .")
        if not safe_title:
            safe_title = f"T{track_number:02d}"

    return target_dir / f"{prefix}{safe_title}{ext}"


# ---------------------------------------------------------------------------
# Active Job State
# ---------------------------------------------------------------------------


@dataclass
class ActiveRipJob:
    task_id: str
    drive_letter: str
    album: str
    artist: str
    audio_format: str
    rip_mode: str
    disc_number: int
    total_discs: int
    total_tracks: int
    year: str = ""
    has_explicit_album: bool = True
    cancel_event: threading.Event = field(default_factory=threading.Event)
    decision_event: threading.Event = field(default_factory=threading.Event)
    watchdog_stall_event: threading.Event = field(default_factory=threading.Event)
    attempt_abort_event: threading.Event = field(default_factory=threading.Event)
    pending_decision: dict[str, Any] | None = None
    thread: threading.Thread | None = None
    active_proc: subprocess.Popen[bytes] | None = None
    active_handle: Any = None
    state: str = "starting"  # starting | ripping | paused_on_error | waiting_for_disc | tagging | promoting | completed | cancelled | error
    current_track: int = 0
    current_track_title: str = ""
    track_percent: float = 0.0
    overall_percent: float = 0.0
    sectors_clean: int = 0
    sectors_corrected: int = 0
    sectors_unreadable: int = 0
    read_speed: int | None = None
    error: str | None = None
    error_prompt: dict[str, Any] | None = None
    output_album_dir: str | None = None
    report_summary: dict[str, Any] | None = None
    perfect_count: int = 0
    warning_tracks: list[dict[str, Any]] = field(default_factory=list)
    skipped_tracks: list[dict[str, Any]] = field(default_factory=list)
    unrecoverable_tracks: list[dict[str, Any]] = field(default_factory=list)
    paranoid_recovered_tracks: list[dict[str, Any]] = field(default_factory=list)
    last_sector_progress_at: float = field(default_factory=time.monotonic)
    current_track_force_mask: bool = False
    started_at: float = field(default_factory=time.time)
    staging_root: str | None = None
    staging_owned: bool = False
    completed_tracks_count: int = 0
    decision_in_progress: bool = False
    decision_in_progress_action: str | None = None
    decision_seq: int = 0
    delete_result: dict[str, Any] | None = None

    def to_status_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "drive_letter": self.drive_letter,
            "state": self.state,
            "album": self.album,
            "artist": self.artist,
            "year": self.year,
            "audio_format": self.audio_format,
            "rip_mode": self.rip_mode,
            "read_speed": self.read_speed,
            "disc_number": self.disc_number,
            "total_discs": self.total_discs,
            "current_track": self.current_track,
            "total_tracks": self.total_tracks,
            "completed_tracks_count": self.completed_tracks_count,
            "current_track_title": self.current_track_title,
            "track_percent": round(self.track_percent, 1),
            "overall_percent": round(self.overall_percent, 1),
            "sectors_clean": self.sectors_clean,
            "sectors_corrected": self.sectors_corrected,
            "sectors_unreadable": self.sectors_unreadable,
            "error": self.error,
            "error_prompt": dict(self.error_prompt) if self.error_prompt is not None else None,
            "decision_in_progress": self.decision_in_progress,
            "decision_in_progress_action": self.decision_in_progress_action,
            "decision_seq": self.decision_seq,
            "output_album_dir": self.output_album_dir,
            "report_summary": self.report_summary,
            "delete_result": dict(self.delete_result) if self.delete_result is not None else None,
            "perfect_count": self.perfect_count,
            "warning_tracks": list(self.warning_tracks),
            "skipped_tracks": list(self.skipped_tracks),
            "unrecoverable_tracks": list(self.unrecoverable_tracks),
            "paranoid_recovered_tracks": list(self.paranoid_recovered_tracks),
        }


# ---------------------------------------------------------------------------
# CdRipperManager Service
# ---------------------------------------------------------------------------


class CdRipperManager:
    """Singleton service coordinating optical drive inspection and CD ripping."""

    def __init__(
        self,
        transport: CdDriveTransport | None = None,
        ffmpeg_path: Path | str | None = None,
        temp_dir: Path | str | None = None,
    ) -> None:
        self._transport: CdDriveTransport = transport or Win32CdDriveTransport()
        self._ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path is not None else None
        self._custom_temp_dir = Path(temp_dir) if temp_dir is not None else None

        self._mutex = threading.Lock()
        self._drive_locks: dict[str, threading.Lock] = {}
        self._active_jobs: dict[str, ActiveRipJob] = {}
        self._last_jobs: dict[str, dict[str, Any]] = {}
        self._session_history: deque[dict[str, Any]] = deque(maxlen=SESSION_HISTORY_MAX_ENTRIES)
        self._last_progress_emit: dict[str, float] = {}
        self._inspecting_drives: set[str] = set()
        self._preview_mutex = threading.Lock()
        self._active_previews: dict[str, CdTrackPreviewSession] = {}
        self.watchdog_timeout_sec: float = WATCHDOG_STALL_TIMEOUT_SEC
        self.watchdog_poll_sec: float = WATCHDOG_POLL_INTERVAL_SEC
        self.reinsert_timeout_sec: float = REINSERT_WAIT_TIMEOUT_SEC
        self.reinsert_poll_sec: float = REINSERT_POLL_INTERVAL_SEC
        self.eject_timeout_sec: float = DEFAULT_EJECT_TIMEOUT_SEC
        self._eject_mci_fallback: Any = None
        self._eject_powershell_fallback: Any = None

    @property
    def transport(self) -> CdDriveTransport:
        return self._transport

    def set_transport(self, transport: CdDriveTransport) -> None:
        """Replace transport (primarily for unit/integration testing)."""
        self._transport = transport

    def _get_temp_dir(self) -> Path:
        if self._custom_temp_dir is not None:
            return self._custom_temp_dir
        cfg_dir = getattr(config, "temp_download_dir", None)
        return Path(cfg_dir) if cfg_dir else Path(TEMP_DOWNLOAD_DIR)

    def _get_drive_lock(self, drive_letter: str) -> threading.Lock:
        letter, _, _ = normalize_drive_letter(drive_letter)
        with self._mutex:
            lock = self._drive_locks.get(letter)
            if lock is None:
                lock = threading.Lock()
                self._drive_locks[letter] = lock
            return lock

    @property
    def is_ripping(self) -> bool:
        with self._mutex:
            return any(job.state in ACTIVE_RIP_STATES for job in self._active_jobs.values())

    def list_drives(self) -> list[dict[str, Any]]:
        """Enumerate detected optical drives and report basic status."""
        drives: list[DriveInfo] = self._transport.list_drives()
        result: list[dict[str, Any]] = []
        for drv in drives:
            has_media = False
            busy = False
            with self._mutex:
                job = self._active_jobs.get(drv.letter)
                busy = bool(job and job.state in ACTIVE_RIP_STATES)
            if not busy:
                handle = None
                try:
                    handle = self._transport.open_drive(drv.letter)
                    has_media = bool(self._transport.check_media(handle))
                except Exception:
                    has_media = False
                finally:
                    if handle is not None:
                        try:
                            self._transport.close_drive(handle)
                        except Exception:
                            pass
            result.append(
                {
                    "letter": drv.letter,
                    "device_path": drv.device_path,
                    "root_path": drv.root_path,
                    "has_media": has_media,
                    "busy": busy,
                }
            )
        return result

    def check_drive_presence(self, drive_letter: str) -> dict[str, Any]:
        """Fast, non-destructive media-presence check without TOC read or MusicBrainz.

        Returns ``busy: True`` without touching the drive handle whenever a rip,
        pause, inspection, preview, or exclusive drive lock is active.
        """
        letter, _, _ = normalize_drive_letter(drive_letter)
        with self._mutex:
            job = self._active_jobs.get(letter)
            if (job is not None and job.state in ACTIVE_RIP_STATES) or (
                letter in self._inspecting_drives
            ):
                return {"drive": letter, "has_disc": False, "busy": True}
        with self._preview_mutex:
            if letter in self._active_previews:
                return {"drive": letter, "has_disc": False, "busy": True}

        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            return {"drive": letter, "has_disc": False, "busy": True}

        handle = None
        try:
            handle = self._transport.open_drive(letter)
            has_disc = bool(self._transport.check_media(handle))
            return {"drive": letter, "has_disc": has_disc, "busy": False}
        except Exception:
            return {"drive": letter, "has_disc": False, "busy": False}
        finally:
            if handle is not None:
                try:
                    self._transport.close_drive(handle)
                except Exception:
                    pass
            lock.release()

    def cancel_preview(self, drive_letter: str | None = None, wait_timeout: float = 2.0) -> None:
        """Stop any active CD track preview session and wait briefly for its handle to close."""
        sessions: list[CdTrackPreviewSession] = []
        with self._preview_mutex:
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                sess = self._active_previews.get(letter)
                if sess is not None:
                    sess.cancel_event.set()
                    sessions.append(sess)
            else:
                for sess in self._active_previews.values():
                    sess.cancel_event.set()
                    sessions.append(sess)
        deadline = time.monotonic() + max(0.1, float(wait_timeout))
        for sess in sessions:
            rem = max(0.05, deadline - time.monotonic())
            if not sess.done_event.wait(timeout=rem):
                sess.close()

    def open_track_preview(
        self,
        drive_letter: str,
        track_number: int,
        duration_sec: int = PREVIEW_DEFAULT_DURATION_SEC,
    ) -> CdTrackPreviewSession:
        """Open a raw CDDA streaming preview session for a single track."""
        letter, _, _ = normalize_drive_letter(drive_letter)
        if self.is_ripping:
            raise CdDriveError("Impossible de pré-écouter pendant une extraction CD active.")

        clamped_dur = max(PREVIEW_MIN_DURATION_SEC, min(PREVIEW_MAX_DURATION_SEC, int(duration_sec)))
        self.cancel_preview(letter, wait_timeout=2.0)

        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            raise CdDriveError(f"Drive {letter} is busy with an active operation")

        handle = None
        try:
            handle = self._transport.open_drive(letter)
            if not self._transport.check_media(handle):
                raise CdDriveError(f"Aucun CD inséré dans le lecteur {letter}")

            raw_toc = self._transport.read_toc(handle)
            full_toc = None
            try:
                full_toc = self._transport.read_full_toc(handle)
            except Exception:
                full_toc = None

            analysis = analyze_toc(raw_toc, full_toc=full_toc)
            target_track = next(
                (t for t in analysis.audio_tracks if t.number == int(track_number)),
                None,
            )
            if target_track is None:
                raise ValueError(f"Piste audio {track_number} introuvable sur le CD")

            max_sectors = min(target_track.length_sectors, clamped_dur * 75)
            if max_sectors <= 0:
                raise ValueError(f"Piste audio {track_number} vide")

            cancel_ev = threading.Event()
            done_ev = threading.Event()

            def _cleanup_ref() -> None:
                with self._preview_mutex:
                    if self._active_previews.get(letter) is session:
                        del self._active_previews[letter]

            session = CdTrackPreviewSession(
                transport=self._transport,
                drive_letter=letter,
                handle=handle,
                start_lba=target_track.start_lba,
                total_sectors=max_sectors,
                cancel_event=cancel_ev,
                done_event=done_ev,
                on_close=_cleanup_ref,
            )
            with self._preview_mutex:
                self._active_previews[letter] = session
            handle = None  # Ownership transferred to session
            return session
        finally:
            if handle is not None:
                try:
                    self._transport.close_drive(handle)
                except Exception:
                    pass
            lock.release()

    def _purge_orphan_staging_dirs(self) -> None:
        """Best-effort cleanup of stale .downloading/cdrip_* directories from earlier runs."""
        downloading_root = self._get_temp_dir() / ".downloading"
        if not downloading_root.is_dir():
            return
        with self._mutex:
            active_ids = {j.task_id for j in self._active_jobs.values()}
        try:
            for entry in downloading_root.iterdir():
                if not entry.is_dir() or not entry.name.startswith("cdrip_"):
                    continue
                tid = entry.name[len("cdrip_"):]
                if tid in active_ids:
                    continue
                _best_effort_rmtree(entry, f"purge orphan {entry.name}")
        except Exception as exc:
            logger.debug(f"Orphan staging scan skipped: {exc}")

    def _eject_drive_media(self, drive_letter: str) -> dict[str, Any]:
        """Shared bounded optical drive eject helper (IOCTL + MCI/PowerShell fallback)."""
        return eject_optical_drive_windows(
            drive_letter,
            transport=self._transport,
            timeout_sec=self.eject_timeout_sec,
            mci_fallback=self._eject_mci_fallback,
            powershell_fallback=self._eject_powershell_fallback,
        )

    def _validate_owned_staging_dir(
        self,
        target_dir: Path,
        staging_owned: bool,
    ) -> tuple[bool, str | None]:
        """Strictly validate that target_dir is an owned rip staging folder inside temp_downloads/.downloading/."""
        if not staging_owned:
            reason = (
                f"Suppression refusée : le dossier '{target_dir}' n'est pas enregistré "
                "comme créé par la session d'extraction active."
            )
            logger.warning(reason)
            return False, reason

        try:
            if target_dir.is_symlink():
                reason = f"Suppression refusée : la cible '{target_dir}' est un lien symbolique."
                logger.warning(reason)
                return False, reason

            temp_root = self._get_temp_dir().resolve()
            downloading_root = (temp_root / ".downloading").resolve()
            resolved = target_dir.resolve()
        except Exception as exc:
            reason = f"Suppression refusée : chemin temporaire invalide ({exc})."
            logger.warning(reason)
            return False, reason

        if resolved == temp_root or resolved == downloading_root:
            reason = (
                f"Suppression refusée : la cible '{resolved}' correspond à la racine temporaire."
            )
            logger.warning(reason)
            return False, reason

        if not resolved.is_relative_to(temp_root) or not resolved.is_relative_to(downloading_root):
            reason = (
                f"Suppression refusée : '{resolved}' est en dehors du dossier temporaire dédié."
            )
            logger.warning(reason)
            return False, reason

        if any(part.lower() == "_external" for part in (*target_dir.parts, *resolved.parts)):
            reason = f"Suppression refusée : chemin protégé '_external' détecté ('{resolved}')."
            logger.warning(reason)
            return False, reason

        for attr_name in ("library_dir", "export_dir", "video_library_dir", "video_export_dir", "music_dir"):
            protected_cfg = getattr(config, attr_name, None)
            if not protected_cfg:
                continue
            try:
                protected_root = Path(protected_cfg).resolve()
                if protected_root != temp_root and (
                    resolved == protected_root or resolved.is_relative_to(protected_root)
                ):
                    reason = (
                        f"Suppression refusée : '{resolved}' se trouve dans un dossier protégé ({attr_name})."
                    )
                    logger.warning(reason)
                    return False, reason
            except Exception:
                pass

        if target_dir.exists():
            for root, dirs, files in os.walk(target_dir, followlinks=False):
                root_path = Path(root)
                for name in (*dirs, *files):
                    entry = root_path / name
                    if entry.is_symlink():
                        try:
                            link_target = entry.resolve()
                            escapes = not link_target.is_relative_to(resolved)
                        except Exception:
                            escapes = True
                        if escapes:
                            reason = (
                                f"Suppression refusée : lien symbolique sortant détecté dans '{entry}'."
                            )
                            logger.warning(reason)
                            return False, reason

        return True, None

    def _safe_delete_staging_dir(
        self,
        target_dir: Path,
        staging_owned: bool,
        label: str = "stop_and_delete",
    ) -> dict[str, Any]:
        """Safely delete an owned rip staging directory with Windows lock retries and honest reporting."""
        valid, reason = self._validate_owned_staging_dir(target_dir, staging_owned)
        if not valid:
            return {
                "deleted": False,
                "refused": True,
                "remaining_files": [],
                "remaining_count": 0,
                "error": reason,
            }

        if not target_dir.exists():
            try:
                invalidate_album_cache()
            except Exception:
                pass
            dispatch_temp_updated()
            return {
                "deleted": True,
                "refused": False,
                "remaining_files": [],
                "remaining_count": 0,
                "error": None,
            }

        last_exc: BaseException | None = None
        try:
            _retry_fs_op(lambda: shutil.rmtree(str(target_dir)), label)
        except Exception as exc:
            last_exc = exc
            # Fallback: best-effort bottom-up removal so unlocked files are cleaned and locked ones are enumerated
            for root, dirs, files in os.walk(target_dir, topdown=False, followlinks=False):
                root_p = Path(root)
                for fname in files:
                    fpath = root_p / fname
                    try:
                        _retry_fs_op(lambda p=fpath: p.unlink(), f"{label} unlink {fname}")
                    except Exception as f_exc:
                        last_exc = f_exc
                for dname in dirs:
                    dpath = root_p / dname
                    try:
                        dpath.rmdir()
                    except Exception as d_exc:
                        last_exc = d_exc
            try:
                target_dir.rmdir()
            except Exception as r_exc:
                last_exc = r_exc

        if not target_dir.exists():
            try:
                invalidate_album_cache()
            except Exception:
                pass
            dispatch_temp_updated()
            return {
                "deleted": True,
                "refused": False,
                "remaining_files": [],
                "remaining_count": 0,
                "error": None,
            }

        remaining_files: list[str] = []
        try:
            for root, _, files in os.walk(target_dir, followlinks=False):
                for fname in files:
                    fpath = Path(root) / fname
                    try:
                        remaining_files.append(str(fpath.relative_to(target_dir)))
                    except Exception:
                        remaining_files.append(fname)
        except Exception:
            pass

        rem_count = len(remaining_files)
        err_detail = (
            f"Suppression incomplète du dossier temporaire ({rem_count} fichier(s) encore verrouillé(s)) : {last_exc}"
            if rem_count > 0
            else f"Impossible de supprimer le dossier temporaire : {last_exc}"
        )
        logger.warning(
            f"Safe staging deletion incomplete for '{target_dir}' ({label}): {err_detail} "
            f"remaining={remaining_files[:10]}"
        )
        return {
            "deleted": False,
            "refused": False,
            "remaining_files": remaining_files,
            "remaining_count": rem_count,
            "error": err_detail,
        }

    def eject_drive(self, drive_letter: str) -> dict[str, Any]:
        """Eject the requested optical drive if not currently ripping."""
        letter, _, _ = normalize_drive_letter(drive_letter)
        self.cancel_preview(letter, wait_timeout=2.0)
        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            raise CdDriveError(f"Drive {letter} is busy with an active operation")
        try:
            return self._eject_drive_media(letter)
        finally:
            lock.release()

    def _inspect_drive_sync(self, drive_letter: str) -> dict[str, Any]:
        letter, device_path, _ = normalize_drive_letter(drive_letter)
        self.cancel_preview(letter, wait_timeout=2.0)
        with self._mutex:
            self._inspecting_drives.add(letter)
        handle = None
        try:
            handle = self._transport.open_drive(letter)
            if not self._transport.check_media(handle):
                return {
                    "drive_letter": letter,
                    "device_path": device_path,
                    "has_media": False,
                    "disc_type": None,
                    "discid": None,
                    "toc_string": None,
                    "tracks": [],
                    "cd_text": None,
                }

            raw_toc = self._transport.read_toc(handle)
            full_toc = None
            try:
                full_toc = self._transport.read_full_toc(handle)
            except Exception:
                full_toc = None

            analysis: DiscTocAnalysis = analyze_toc(raw_toc, full_toc=full_toc)

            cdtext_info = None
            try:
                raw_cdtext = self._transport.read_cdtext(handle)
                if raw_cdtext:
                    cdtext_info = decode_cdtext_packs(raw_cdtext)
            except Exception:
                cdtext_info = None

            tracks_payload = []
            for trk in analysis.audio_tracks:
                t_title = (
                    cdtext_info.track_titles.get(trk.number, "")
                    if cdtext_info is not None
                    else ""
                )
                t_artist = (
                    cdtext_info.track_artists.get(trk.number, "")
                    if cdtext_info is not None
                    else ""
                )
                tracks_payload.append(
                    {
                        "number": trk.number,
                        "start_lba": trk.start_lba,
                        "end_lba": trk.end_lba,
                        "length_sectors": trk.length_sectors,
                        "duration_seconds": round(trk.duration_seconds, 2),
                        "title": t_title or f"Track {trk.number:02d}",
                        "artist": t_artist,
                    }
                )

            cdtext_dict = None
            if cdtext_info is not None and (
                cdtext_info.album_title
                or cdtext_info.album_artist
                or cdtext_info.genre
                or cdtext_info.track_titles
            ):
                cdtext_dict = {
                    "album_title": cdtext_info.album_title,
                    "album_artist": cdtext_info.album_artist,
                    "genre": cdtext_info.genre,
                    "track_titles": cdtext_info.track_titles,
                    "track_artists": cdtext_info.track_artists,
                }

            return {
                "drive_letter": letter,
                "device_path": device_path,
                "has_media": True,
                "disc_type": analysis.disc_type,
                "first_track": analysis.first_track,
                "last_track": analysis.last_track,
                "leadout_frame": analysis.leadout_frame,
                "leadout_lba": analysis.leadout_lba,
                "discid": analysis.discid,
                "toc_string": analysis.toc_string,
                "total_audio_seconds": round(analysis.total_audio_seconds, 2),
                "audio_track_count": len(analysis.audio_tracks),
                "data_track_count": len(analysis.data_tracks),
                "tracks": tracks_payload,
                "cd_text": cdtext_dict,
            }
        finally:
            if handle is not None:
                try:
                    self._transport.close_drive(handle)
                except Exception:
                    pass
            with self._mutex:
                self._inspecting_drives.discard(letter)

    async def inspect_disc(
        self,
        drive_letter: str,
        lookup_mb: bool = True,
    ) -> dict[str, Any]:
        """Inspect inserted disc TOC, CD-Text, and optionally query MusicBrainz."""
        info = await asyncio.to_thread(self._inspect_drive_sync, drive_letter)
        if not info.get("has_media") or not info.get("discid"):
            info["musicbrainz"] = {
                "found": False,
                "match_type": "none",
                "offline": False,
                "releases": [],
            }
            return info

        if lookup_mb:
            mb_result = await lookup_discid_musicbrainz(
                disc_id=info["discid"],
                toc_string=info.get("toc_string"),
                expected_track_count=info.get("audio_track_count"),
            )
            info["musicbrainz"] = mb_result
        else:
            info["musicbrainz"] = {
                "found": False,
                "match_type": "skipped",
                "offline": False,
                "releases": [],
            }
        return info

    def _emit_status(self, job: ActiveRipJob) -> None:
        payload = {"type": "cd_rip_status", **job.to_status_dict(), "timestamp": time.time()}
        _dispatch_ws_payload(payload, "cd_rip_status")

    def _emit_progress(self, job: ActiveRipJob, force: bool = False) -> None:
        now = time.monotonic()
        last = self._last_progress_emit.get(job.drive_letter, 0.0)
        if not force and (now - last) < PROGRESS_THROTTLE_SECONDS:
            return
        self._last_progress_emit[job.drive_letter] = now
        payload = {"type": "cd_rip_progress", **job.to_status_dict(), "timestamp": time.time()}
        _dispatch_ws_payload(payload, "cd_rip_progress")

    def _batch_tag_with_kid3(
        self,
        track_dir: Path,
        tracks_meta: list[dict[str, Any]],
        album: str,
        album_artist: str,
        year: str,
        genre: str,
        disc_number: int,
        total_discs: int,
        cover_path: Path | None,
    ) -> None:
        """Apply metadata tags and cover artwork in a single kid3-cli batch session."""
        if not KID3_CLI_PATH or not Path(KID3_CLI_PATH).is_file():
            return
        if not tracks_meta:
            return

        total_tracks = len(tracks_meta)
        disc_str = f"{disc_number}/{max(1, total_discs)}"
        cmds: list[str] = [f'cd "{track_dir.resolve()}"']
        for item in tracks_meta:
            filename = item["filename"]
            t_num = int(item["number"])
            t_title = str(item["title"])
            t_artist = str(item["artist"] or album_artist)
            cmds.append("select none")
            cmds.append(f'select "{filename}"')
            cmds.append(f'set title "{_kid3_escape(t_title)}"')
            cmds.append(f'set artist "{_kid3_escape(t_artist)}"')
            cmds.append(f'set album "{_kid3_escape(album)}"')
            cmds.append(f'set \'album artist\' "{_kid3_escape(album_artist)}"')
            cmds.append(f'set \'track number\' "{t_num:02d}/{total_tracks:02d}"')
            cmds.append(f'set \'disc number\' "{disc_str}"')
            if year:
                cmds.append(f'set year "{_kid3_escape(year)}"')
                cmds.append(f'set date "{_kid3_escape(year)}"')
            if genre:
                cmds.append(f'set genre "{_kid3_escape(genre)}"')
            if cover_path and cover_path.is_file():
                cov_str = str(cover_path.resolve()).replace("\\", "/")
                cmds.append(f'set picture:"{cov_str}" "Front Cover"')
        cmds.extend(["save", "exit"])

        try:
            subprocess.run(
                [KID3_CLI_PATH],
                input="\n".join(cmds) + "\n",
                cwd=str(track_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                timeout=max(30, total_tracks * 3),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception as exc:
            logger.warning(f"kid3-cli batch tagging skipped/failed in {track_dir.name}: {exc}")

    @staticmethod
    def _merge_rip_reports(existing_path: Path, new_report: AlbumRipReport) -> dict[str, Any]:
        """Merge a new disc report into an existing multi-CD .cd_rip_report.json."""
        new_data = new_report.to_dict()
        if not existing_path.is_file():
            return new_data
        try:
            with open(existing_path, "r", encoding="utf-8") as fh:
                old = json.load(fh)
            if not isinstance(old, dict):
                return new_data
        except Exception:
            return new_data

        old_tracks = old.get("tracks") if isinstance(old.get("tracks"), list) else []
        merged_tracks = list(old_tracks) + list(new_data.get("tracks") or [])
        s_total = int(old.get("sectors_total") or 0) + int(new_data["sectors_total"])
        s_clean = int(old.get("sectors_clean") or 0) + int(new_data["sectors_clean"])
        s_corr = int(old.get("sectors_corrected") or 0) + int(new_data["sectors_corrected"])
        s_unr = int(old.get("sectors_unreadable") or 0) + int(new_data["sectors_unreadable"])
        status = "degraded" if s_unr > 0 else ("corrected" if s_corr > 0 else "perfect")

        return {
            **new_data,
            "status": status,
            "sectors_total": s_total,
            "sectors_clean": s_clean,
            "sectors_corrected": s_corr,
            "sectors_unreadable": s_unr,
            "tracks": merged_tracks,
        }

    def start_rip(
        self,
        drive_letter: str,
        audio_format: str = DEFAULT_AUDIO_FORMAT,
        rip_mode: RipMode = "standard",
        album: str | None = None,
        artist: str | None = None,
        year: str | None = None,
        genre: str | None = None,
        disc_number: int = 1,
        total_discs: int = 1,
        release_mbid: str | None = None,
        release_group_mbid: str | None = None,
        cover_url: str | None = None,
        tracks_override: list[dict[str, Any]] | None = None,
        selected_tracks: list[int] | None = None,
        eject_when_done: bool = False,
        fetch_cover: bool = True,
        read_speed: int | None = None,
        conflict_strategy: str = "merge",
        replace_target: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Start an asynchronous CD rip job in a dedicated worker thread."""
        if audio_format not in AUDIO_FORMATS:
            raise ValueError(f"Unsupported audio_format: {audio_format!r}")
        if rip_mode not in ("standard", "paranoid"):
            raise ValueError(f"Unsupported rip_mode: {rip_mode!r}")

        eff_conflict_strategy = str(conflict_strategy or "merge").strip().lower()
        if eff_conflict_strategy not in ("merge", "replace_disc", "replace_album"):
            raise ValueError(f"Unsupported conflict_strategy: {conflict_strategy!r}")
        eff_replace_target: dict[str, Any] | None = (
            dict(replace_target) if isinstance(replace_target, dict) else None
        )

        norm_speed: int | None = None
        if read_speed is not None and int(read_speed) > 0:
            norm_speed = int(read_speed)

        letter, _, _ = normalize_drive_letter(drive_letter)
        self.cancel_preview(letter, wait_timeout=2.0)
        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            raise CdDriveError(f"Drive {letter} already has an active rip job")

        task_id = uuid.uuid4().hex[:12]
        explicit_artist = (artist or "").strip()
        raw_artist = clean_artist_name(explicit_artist) if explicit_artist else "Artiste inconnu"
        if raw_artist not in {"Various Artists", "Artiste inconnu"}:
            raw_artist = clean_artist_name(strip_feat_from_artist(raw_artist)) or raw_artist
        # Align compilation rule (>30% distinct track artists -> Various Artists) when no explicit artist
        if not explicit_artist and tracks_override:
            ov_artists = [
                clean_artist_name(str(ov.get("artist") or "").strip())
                for ov in tracks_override
                if str(ov.get("artist") or "").strip()
            ]
            if ov_artists:
                first_art = clean_artist_name(strip_feat_from_artist(ov_artists[0]))
                main_low = first_art.lower()
                diff = sum(1 for a in ov_artists if main_low not in a.lower() and a.lower() not in main_low)
                raw_artist = "Various Artists" if (diff / len(ov_artists)) > 0.30 else (first_art or raw_artist)

        norm_genre = clean_genre_str(genre) or ""
        explicit_album = (album or "").strip()
        raw_album = explicit_album or f"CD Audio ({letter.rstrip(':')})"
        eff_disc_num = max(1, int(disc_number))
        eff_total_discs = max(eff_disc_num, int(total_discs))
        job = ActiveRipJob(
            task_id=task_id,
            drive_letter=letter,
            album=raw_album,
            artist=raw_artist,
            year=(year or "").strip(),
            has_explicit_album=bool(explicit_album),
            audio_format=audio_format,
            rip_mode=rip_mode,
            disc_number=eff_disc_num,
            total_discs=eff_total_discs,
            total_tracks=0,
            read_speed=norm_speed,
        )

        with self._mutex:
            self._active_jobs[letter] = job

        def _build_error_prompt(
            step: str,
            track_number: int,
            track_title: str,
            track_percent: float,
            reason: str,
            current_mode: str,
            current_speed: int | None,
            unreadable_sectors: int,
            repaired_sectors: int,
            reinsert_error: str | None = None,
            decision_error: str | None = None,
            eject_status: str | None = None,
            attempted_actions: list[str] | None = None,
            unrecoverable: bool = False,
        ) -> dict[str, Any]:
            attempted = list(dict.fromkeys(str(a) for a in (attempted_actions or []) if a))
            is_unrec = bool(unrecoverable)
            eff_reason = (
                "unrecoverable_track"
                if (is_unrec and step == "choose_action")
                else str(reason)
            )
            if step == "awaiting_reinsert":
                actions = ["resume_after_clean", "skip_track", "abort_keep_done", "stop_and_delete"]
            elif is_unrec:
                actions = ["skip_track"]
                if "eject_for_clean" not in attempted:
                    actions.append("eject_for_clean")
                actions.extend(["abort_keep_done", "stop_and_delete"])
            else:
                actions = []
                if current_mode == "standard":
                    if "retry_paranoid" not in attempted:
                        actions.append("retry_paranoid")
                else:
                    if "retry_track" not in attempted and "retry_paranoid" not in attempted:
                        actions.append("retry_track")
                if "eject_for_clean" not in attempted:
                    actions.append("eject_for_clean")
                if "force_mask" not in attempted:
                    actions.append("force_mask")
                actions.extend(["skip_track", "abort_keep_done", "stop_and_delete"])
            return {
                "prompt_id": uuid.uuid4().hex[:10],
                "step": step,
                "track_number": int(track_number),
                "track_title": str(track_title),
                "track_percent": round(float(track_percent), 1),
                "reason": eff_reason,
                "message": PAUSE_REASON_MESSAGES.get(
                    eff_reason,
                    "Difficulté de lecture détectée sur cette piste.",
                ),
                "reinsert_error": reinsert_error,
                "decision_error": decision_error if decision_error is not None else reinsert_error,
                "eject_status": eject_status,
                "current_mode": current_mode,
                "current_speed": current_speed,
                "track_unreadable_sectors": int(unreadable_sectors),
                "track_repaired_sectors": int(repaired_sectors),
                "completed_tracks_count": int(job.completed_tracks_count),
                "available_actions": actions,
                "attempted_actions": attempted,
                "unrecoverable": is_unrec,
            }

        def _apply_speed_on_handle(
            h: Any,
            speed_val: int | None,
            end_lba: int,
            log_result: bool = True,
            timeout_ms: int = 3000,
        ) -> bool:
            apply_speed_fn = getattr(self._transport, "apply_drive_speed", None)
            set_speed_fn = getattr(self._transport, "set_drive_speed", None)
            if callable(apply_speed_fn):
                apply_speed_fn(
                    h,
                    speed_val,
                    timeout_ms=timeout_ms,
                    end_lba=end_lba,
                    log_result=log_result,
                )
                return speed_val is not None and speed_val > 0
            if callable(set_speed_fn):
                set_speed_fn(h, speed_val)
                return speed_val is not None and speed_val > 0
            return False

        def _reopen_drive_handle(old_handle: Any = None) -> Any:
            reopen_fn = getattr(self._transport, "reopen", None)
            if callable(reopen_fn):
                return reopen_fn(letter, old_handle)
            if old_handle is not None:
                try:
                    self._transport.close_drive(old_handle)
                except Exception:
                    pass
            return self._transport.open_drive(letter)

        def _verify_reinserted_disc(
            orig_discid: str | None,
            orig_leadout_lba: int,
            orig_audio_count: int,
        ) -> tuple[Any | None, str | None]:
            deadline = time.monotonic() + max(0.05, float(self.reinsert_timeout_sec))
            poll_sec = max(0.02, float(self.reinsert_poll_sec))
            while True:
                if job.cancel_event.is_set():
                    raise CdReadCancelledError("CD rip cancelled while waiting for disc")
                with self._mutex:
                    pend = job.pending_decision
                    if pend and pend.get("action") in _STOP_PRIORITY_ACTIONS:
                        return None, None
                cand_h = None
                try:
                    cand_h = _reopen_drive_handle()
                    if self._transport.check_media(cand_h):
                        new_toc = self._transport.read_toc(cand_h)
                        new_full = None
                        try:
                            new_full = self._transport.read_full_toc(cand_h)
                        except Exception:
                            new_full = None
                        new_analysis = analyze_toc(new_toc, full_toc=new_full)
                        same_disc = (
                            bool(orig_discid)
                            and new_analysis.discid is not None
                            and new_analysis.discid == orig_discid
                        ) or (
                            new_analysis.leadout_lba == orig_leadout_lba
                            and len(new_analysis.audio_tracks) == orig_audio_count
                        )
                        if same_disc:
                            valid_h = cand_h
                            cand_h = None
                            return valid_h, None
                        try:
                            self._transport.close_drive(cand_h)
                        except Exception:
                            pass
                        cand_h = None
                        return (
                            None,
                            "Ce disque ne correspond pas au CD en cours d'extraction. Réinsérez le CD d'origine.",
                        )
                except CdReadCancelledError:
                    if cand_h is not None:
                        try:
                            self._transport.close_drive(cand_h)
                        except Exception:
                            pass
                    raise
                except Exception:
                    pass
                finally:
                    if cand_h is not None:
                        try:
                            self._transport.close_drive(cand_h)
                        except Exception:
                            pass

                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return (
                        None,
                        "Aucun CD détecté dans le lecteur. Fermez le tiroir puis réessayez.",
                    )
                if job.cancel_event.wait(timeout=min(poll_sec, remaining)):
                    raise CdReadCancelledError("CD rip cancelled while waiting for disc")

        def _worker() -> None:
            staging_root = self._get_temp_dir() / ".downloading" / f"cdrip_{task_id}"
            handle = None
            speed_capped = False
            disc_end_lba_for_speed = 0xFFFFFFFF
            should_eject_after_close = False
            watchdog_stop = threading.Event()
            watchdog_thread: threading.Thread | None = None
            self._purge_orphan_staging_dirs()
            set_download_lock_state(True, f"Rip CD : {raw_artist} - {raw_album}", source="cd_rip")

            def _close_active_proc_and_handle() -> None:
                nonlocal handle, speed_capped
                proc = job.active_proc
                if proc is not None:
                    job.active_proc = None
                    try:
                        if proc.stdin is not None:
                            proc.stdin.close()
                    except OSError:
                        pass
                    try:
                        if proc.poll() is None:
                            proc.terminate()
                            try:
                                proc.wait(timeout=1.0)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                                proc.wait(timeout=0.5)
                    except OSError:
                        pass
                if handle is not None:
                    h_to_close = handle
                    handle = None
                    job.active_handle = None
                    speed_capped = False
                    try:
                        self._transport.close_drive(h_to_close)
                    except Exception:
                        pass

            def _mark_decision_done() -> None:
                with self._mutex:
                    job.decision_in_progress = False
                    job.decision_in_progress_action = None
                    job.decision_seq += 1

            def _watchdog_loop() -> None:
                stall_timeout = max(0.05, float(self.watchdog_timeout_sec))
                poll_interval = max(0.02, float(self.watchdog_poll_sec))
                while not watchdog_stop.wait(timeout=poll_interval):
                    if job.cancel_event.is_set():
                        break
                    if job.state != "ripping":
                        continue
                    if job.watchdog_stall_event.is_set():
                        continue
                    stalled_for = time.monotonic() - job.last_sector_progress_at
                    if stalled_for >= stall_timeout:
                        logger.warning(
                            f"CD rip watchdog on {letter}: no sector progress for {stalled_for:.1f}s "
                            f"(track {job.current_track}), aborting pending I/O and pausing."
                        )
                        job.watchdog_stall_event.set()
                        job.attempt_abort_event.set()
                        cur_h = job.active_handle
                        cancel_io_fn = getattr(self._transport, "cancel_pending_io", None)
                        if cur_h is not None and callable(cancel_io_fn):
                            try:
                                cancel_io_fn(cur_h)
                            except Exception:
                                pass

            try:
                self._emit_status(job)
                handle = self._transport.open_drive(letter)
                job.active_handle = handle
                if not self._transport.check_media(handle):
                    raise CdDriveError(f"Aucun CD audio présent dans le lecteur {letter}")

                raw_toc = self._transport.read_toc(handle)
                full_toc = None
                try:
                    full_toc = self._transport.read_full_toc(handle)
                except Exception:
                    full_toc = None

                analysis = analyze_toc(raw_toc, full_toc=full_toc)
                if not analysis.audio_tracks:
                    raise CdDriveError("Le disque ne contient aucune piste audio")

                disc_end_lba_for_speed = max(1, int(analysis.leadout_lba))

                # Apply requested drive speed once at extraction start (0xBB + 0xB6 / RestoreDefaults)
                speed_capped = _apply_speed_on_handle(
                    handle,
                    norm_speed,
                    disc_end_lba_for_speed,
                    log_result=True,
                )

                selected_set = set(selected_tracks) if selected_tracks else None
                audio_tracks = [
                    t
                    for t in analysis.audio_tracks
                    if selected_set is None or t.number in selected_set
                ]
                if not audio_tracks:
                    raise CdDriveError("Aucune piste audio sélectionnée pour l'extraction")

                overrides_by_num: dict[int, dict[str, Any]] = {}
                if tracks_override:
                    for ov in tracks_override:
                        try:
                            overrides_by_num[int(ov["number"])] = ov
                        except (KeyError, TypeError, ValueError):
                            continue

                job.total_tracks = len(audio_tracks)
                job.state = "ripping"
                job.last_sector_progress_at = time.monotonic()
                self._emit_status(job)

                watchdog_thread = threading.Thread(
                    target=_watchdog_loop,
                    name=f"cd-rip-wd-{letter.rstrip(':')}-{task_id}",
                    daemon=True,
                )
                watchdog_thread.start()

                folder_label = sanitize_windows_component(
                    f"{raw_artist} - {raw_album}",
                    fallback=f"CD_{task_id}",
                )
                downloading_parent = self._get_temp_dir() / ".downloading"
                downloading_parent.mkdir(parents=True, exist_ok=True)
                if not staging_root.exists():
                    staging_root.mkdir(parents=False, exist_ok=False)
                    job.staging_root = str(staging_root.resolve())
                    job.staging_owned = True
                else:
                    job.staging_root = str(staging_root.resolve())
                    job.staging_owned = False
                    logger.warning(
                        f"Staging directory already existed before rip session: {staging_root}"
                    )
                staging_album_dir = staging_root / folder_label
                is_multi_disc = (job.total_discs > 1) or (job.disc_number > 1)
                track_target_dir = (
                    staging_album_dir / f"CD {job.disc_number}"
                    if is_multi_disc
                    else staging_album_dir
                )
                track_target_dir.mkdir(parents=True, exist_ok=True)

                fmt_spec = AUDIO_FORMATS[audio_format]
                extractor = CdSectorExtractor(
                    transport=self._transport,
                    ffmpeg_path=self._ffmpeg_path,
                )

                total_disc_sectors = sum(t.length_sectors for t in audio_tracks)
                completed_sectors_before = 0
                clean_before = 0
                corrected_before = 0
                unreadable_before = 0
                track_reports: list[TrackRipReport] = []
                tagged_entries: list[dict[str, Any]] = []
                aborted_keep_done = False
                aborted_delete_album = False

                for idx, trk in enumerate(audio_tracks, start=1):
                    if job.cancel_event.is_set():
                        raise CdReadCancelledError("CD rip cancelled by user")

                    ov = overrides_by_num.get(trk.number, {})
                    t_title = (str(ov.get("title") or "").strip()) or f"Track {trk.number:02d}"
                    raw_t_artist = (str(ov.get("artist") or "").strip())
                    t_artist = clean_artist_name(raw_t_artist) if raw_t_artist else raw_artist

                    job.current_track = idx
                    job.current_track_title = t_title
                    job.track_percent = 0.0
                    self._emit_progress(job, force=True)

                    out_path = build_safe_track_path(
                        target_dir=track_target_dir,
                        track_number=trk.number,
                        raw_title=t_title,
                        extension=fmt_spec.extension,
                    )

                    meta_for_ffmpeg = {
                        "title": t_title,
                        "artist": t_artist,
                        "album": raw_album,
                        "album_artist": raw_artist,
                        "track": f"{trk.number:02d}/{len(audio_tracks):02d}",
                        "disc": f"{job.disc_number}/{job.total_discs}",
                    }
                    if audio_format in ("flac", "opus_192"):
                        meta_for_ffmpeg["disctotal"] = str(job.total_discs)
                    if year:
                        meta_for_ffmpeg["date"] = str(year).strip()
                    if norm_genre:
                        meta_for_ffmpeg["genre"] = norm_genre

                    track_mode: RipMode = rip_mode
                    track_speed: int | None = norm_speed
                    track_force_mask = False
                    used_paranoid_recovery = False
                    need_restore_speed = False
                    track_done = False
                    attempted_actions: list[str] = []
                    consecutive_stalls_without_progress = 0
                    last_stall_sectors_done: int | None = None
                    track_is_unrecoverable = False
                    handle_reopen_retried = False

                    def _record_attempt(act_name: str) -> None:
                        if act_name and act_name not in attempted_actions:
                            attempted_actions.append(act_name)

                    while not track_done:
                        if job.cancel_event.is_set():
                            raise CdReadCancelledError("CD rip cancelled by user")

                        # If previous track skipped while disc was ejected, verify disc before starting
                        if handle is None:
                            already_waiting = (
                                job.state == "waiting_for_disc" and job.error_prompt is not None
                            )
                            new_h = None
                            err_msg: str | None = None
                            if not already_waiting:
                                new_h, err_msg = _verify_reinserted_disc(
                                    analysis.discid,
                                    analysis.leadout_lba,
                                    len(analysis.audio_tracks),
                                )
                            if new_h is not None and err_msg is None:
                                handle = new_h
                                job.active_handle = handle
                                speed_capped = _apply_speed_on_handle(
                                    handle,
                                    track_speed,
                                    disc_end_lba_for_speed,
                                    log_result=True,
                                )
                            else:
                                # Wait for user to reinsert, skip, or abort
                                wait_reason = "scratched_sectors"
                                if not already_waiting:
                                    job.state = "waiting_for_disc"
                                    job.error_prompt = _build_error_prompt(
                                        step="awaiting_reinsert",
                                        track_number=trk.number,
                                        track_title=t_title,
                                        track_percent=0.0,
                                        reason=wait_reason,
                                        current_mode=track_mode,
                                        current_speed=track_speed,
                                        unreadable_sectors=0,
                                        repaired_sectors=0,
                                        reinsert_error=err_msg,
                                        decision_error=err_msg,
                                    )
                                    self._emit_status(job)
                                while handle is None:
                                    job.decision_event.wait()
                                    if job.cancel_event.is_set():
                                        raise CdReadCancelledError("CD rip cancelled by user")
                                    with self._mutex:
                                        dec = job.pending_decision
                                        job.pending_decision = None
                                        job.decision_event.clear()
                                    if not dec:
                                        continue
                                    d_act = dec["action"]
                                    if d_act == "stop_and_delete":
                                        _mark_decision_done()
                                        aborted_delete_album = True
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if d_act == "abort_keep_done":
                                        _mark_decision_done()
                                        aborted_keep_done = True
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if d_act == "skip_track":
                                        _mark_decision_done()
                                        job.skipped_tracks.append(
                                            {
                                                "track_number": trk.number,
                                                "title": t_title,
                                                "reason": wait_reason,
                                            }
                                        )
                                        completed_sectors_before += trk.length_sectors
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if d_act == "resume_after_clean":
                                        try:
                                            cand_h, cand_err = _verify_reinserted_disc(
                                                analysis.discid,
                                                analysis.leadout_lba,
                                                len(analysis.audio_tracks),
                                            )
                                            if cand_h is not None and cand_err is None:
                                                handle = cand_h
                                                job.active_handle = handle
                                                if dec.get("use_paranoid"):
                                                    track_mode = "paranoid"
                                                    track_speed = (
                                                        norm_speed
                                                        if (norm_speed is not None and norm_speed <= 2)
                                                        else 4
                                                    )
                                                    used_paranoid_recovery = True
                                                    need_restore_speed = True
                                                speed_capped = _apply_speed_on_handle(
                                                    handle,
                                                    track_speed,
                                                    disc_end_lba_for_speed,
                                                    log_result=True,
                                                )
                                                break
                                            with self._mutex:
                                                job.error_prompt = _build_error_prompt(
                                                    step="awaiting_reinsert",
                                                    track_number=trk.number,
                                                    track_title=t_title,
                                                    track_percent=0.0,
                                                    reason=wait_reason,
                                                    current_mode=track_mode,
                                                    current_speed=track_speed,
                                                    unreadable_sectors=0,
                                                    repaired_sectors=0,
                                                    reinsert_error=cand_err,
                                                    decision_error=cand_err,
                                                )
                                        finally:
                                            _mark_decision_done()
                                        self._emit_status(job)
                                if track_done:
                                    break

                        job.watchdog_stall_event.clear()
                        job.attempt_abort_event.clear()
                        job.current_track_force_mask = track_force_mask
                        job.rip_mode = track_mode
                        job.read_speed = track_speed
                        job.error_prompt = None
                        job.state = "ripping"
                        job.last_sector_progress_at = time.monotonic()
                        self._emit_status(job)

                        def _on_progress(
                            done_sec: int,
                            track_sec: int,
                            t_clean: int = 0,
                            t_corr: int = 0,
                            t_unr: int = 0,
                        ) -> None:
                            job.last_sector_progress_at = time.monotonic()
                            job.track_percent = (
                                (done_sec / float(track_sec)) * 100.0 if track_sec > 0 else 100.0
                            )
                            overall_done = completed_sectors_before + done_sec
                            job.overall_percent = (
                                (overall_done / float(total_disc_sectors)) * 100.0
                                if total_disc_sectors > 0
                                else 100.0
                            )
                            job.sectors_clean = clean_before + t_clean
                            job.sectors_corrected = corrected_before + t_corr
                            job.sectors_unreadable = unreadable_before + t_unr
                            self._emit_progress(job, force=False)

                        def _set_active_proc(p: subprocess.Popen[bytes] | None) -> None:
                            job.active_proc = p

                        def _pause_handler(info: TrackErrorPauseInfo) -> str:
                            nonlocal track_force_mask
                            nonlocal consecutive_stalls_without_progress
                            nonlocal last_stall_sectors_done
                            nonlocal track_is_unrecoverable
                            t_pct = (
                                (info.sectors_done / float(info.sectors_total)) * 100.0
                                if info.sectors_total > 0
                                else 0.0
                            )
                            if info.reason == "drive_stalled":
                                if (
                                    last_stall_sectors_done is not None
                                    and info.sectors_done <= last_stall_sectors_done
                                ):
                                    consecutive_stalls_without_progress += 1
                                else:
                                    consecutive_stalls_without_progress = 1
                                last_stall_sectors_done = info.sectors_done
                            else:
                                consecutive_stalls_without_progress = 0

                            is_unrec = (
                                ("force_mask" in attempted_actions)
                                or (
                                    consecutive_stalls_without_progress
                                    >= UNRECOVERABLE_CONSECUTIVE_STALLS
                                )
                            )
                            if is_unrec:
                                track_is_unrecoverable = True
                            eff_reason = "unrecoverable_track" if is_unrec else info.reason

                            job.track_percent = t_pct
                            with self._mutex:
                                job.pending_decision = None
                                job.decision_event.clear()
                                job.state = "paused_on_error"
                                job.error_prompt = _build_error_prompt(
                                    step="choose_action",
                                    track_number=trk.number,
                                    track_title=t_title,
                                    track_percent=t_pct,
                                    reason=eff_reason,
                                    current_mode=track_mode,
                                    current_speed=track_speed,
                                    unreadable_sectors=info.sectors_unreadable,
                                    repaired_sectors=info.sectors_corrected,
                                    reinsert_error=None,
                                    attempted_actions=attempted_actions,
                                    unrecoverable=is_unrec,
                                )
                            self._emit_status(job)

                            while True:
                                job.decision_event.wait()
                                if job.cancel_event.is_set():
                                    raise CdReadCancelledError("CD rip cancelled while paused")
                                with self._mutex:
                                    dec = job.pending_decision
                                    job.pending_decision = None
                                    job.decision_event.clear()
                                if not dec:
                                    continue
                                chosen = str(dec["action"])
                                if chosen == "force_mask":
                                    _record_attempt("force_mask")
                                    track_force_mask = True
                                    job.current_track_force_mask = True
                                    job.watchdog_stall_event.clear()
                                    job.attempt_abort_event.clear()
                                    with self._mutex:
                                        job.decision_in_progress = False
                                        job.decision_in_progress_action = None
                                        job.decision_seq += 1
                                        job.error_prompt = None
                                        job.state = "ripping"
                                    job.last_sector_progress_at = time.monotonic()
                                    self._emit_status(job)
                                    return "force_mask"
                                return chosen

                        try:
                            report = extractor.extract_track(
                                handle=handle,
                                track_number=trk.number,
                                start_lba=trk.start_lba,
                                end_lba=trk.end_lba,
                                output_path=out_path,
                                audio_format=audio_format,
                                rip_mode=track_mode,
                                metadata=meta_for_ffmpeg,
                                cancel_event=job.cancel_event,
                                progress_cb=_on_progress,
                                disc_end_lba=analysis.leadout_lba,
                                proc_hook=_set_active_proc,
                                unreadable_pause_threshold=ERROR_PAUSE_UNREADABLE_THRESHOLD,
                                consecutive_timeout_threshold=ERROR_PAUSE_CONSECUTIVE_TIMEOUTS,
                                pause_handler=_pause_handler,
                                stall_event=job.watchdog_stall_event,
                                io_abort_event=job.attempt_abort_event,
                                force_mask=track_force_mask,
                            )
                        except CdDriveError as drv_exc:
                            drv_winerr = getattr(drv_exc, "winerror", None)
                            is_invalid_or_changed = drv_winerr in (
                                ERROR_INVALID_HANDLE,
                                ERROR_MEDIA_CHANGED,
                            )
                            if not is_invalid_or_changed and not _is_missing_or_changed_media_error(drv_exc):
                                raise
                            out_path.unlink(missing_ok=True)
                            if is_invalid_or_changed and not handle_reopen_retried:
                                handle_reopen_retried = True
                                logger.warning(
                                    f"CD handle invalidated during track {trk.number} on {letter} "
                                    f"(winerror={drv_winerr}): reopening drive once to retry."
                                )
                                _close_active_proc_and_handle()
                                fresh_h = None
                                try:
                                    fresh_h = _reopen_drive_handle()
                                    if self._transport.check_media(fresh_h):
                                        handle = fresh_h
                                        fresh_h = None
                                        job.active_handle = handle
                                        speed_capped = _apply_speed_on_handle(
                                            handle,
                                            track_speed,
                                            disc_end_lba_for_speed,
                                            log_result=False,
                                        )
                                        continue
                                except Exception as re_exc:
                                    logger.warning(
                                        f"CD drive reopen retry failed on {letter}: {re_exc}"
                                    )
                                finally:
                                    if fresh_h is not None:
                                        try:
                                            self._transport.close_drive(fresh_h)
                                        except Exception:
                                            pass
                            logger.warning(
                                f"CD media removed or changed during track {trk.number} on {letter}: {drv_exc}"
                            )
                            _close_active_proc_and_handle()
                            _mark_decision_done()
                            missing_msg = (
                                "Le lecteur optique a été réinitialisé ou le CD n'est plus prêt. "
                                "Réinsérez le CD pour reprendre, ou choisissez Ignorer / Arrêter."
                                if is_invalid_or_changed
                                else (
                                    "Le CD a été éjecté ou n'est plus détecté dans le lecteur. "
                                    "Réinsérez le CD pour reprendre, ou choisissez Ignorer / Arrêter."
                                )
                            )
                            with self._mutex:
                                job.state = "waiting_for_disc"
                                job.error_prompt = _build_error_prompt(
                                    step="awaiting_reinsert",
                                    track_number=trk.number,
                                    track_title=t_title,
                                    track_percent=job.track_percent,
                                    reason="scratched_sectors",
                                    current_mode=track_mode,
                                    current_speed=track_speed,
                                    unreadable_sectors=0,
                                    repaired_sectors=0,
                                    reinsert_error=missing_msg,
                                    decision_error=missing_msg,
                                    attempted_actions=attempted_actions,
                                    unrecoverable=track_is_unrecoverable,
                                )
                            self._emit_status(job)
                            continue
                        except CdTrackPauseDecision as pause_dec:
                            out_path.unlink(missing_ok=True)
                            act = pause_dec.action
                            p_info = pause_dec.info
                            p_pct = (
                                (p_info.sectors_done / float(p_info.sectors_total)) * 100.0
                                if p_info.sectors_total > 0
                                else 0.0
                            )
                            if act == "retry_paranoid":
                                try:
                                    _record_attempt("retry_paranoid")
                                    track_mode = "paranoid"
                                    track_speed = (
                                        2 if (track_speed is not None and track_speed <= 4) else 4
                                    )
                                    track_force_mask = False
                                    used_paranoid_recovery = True
                                    need_restore_speed = True
                                    media_ok = False
                                    if handle is not None:
                                        try:
                                            media_ok = bool(self._transport.check_media(handle))
                                        except Exception as chk_exc:
                                            if _is_missing_or_changed_media_error(chk_exc):
                                                media_ok = False
                                            else:
                                                media_ok = True
                                    if not media_ok:
                                        _close_active_proc_and_handle()
                                        continue
                                    if handle is not None:
                                        speed_capped = _apply_speed_on_handle(
                                            handle,
                                            track_speed,
                                            disc_end_lba_for_speed,
                                            log_result=True,
                                        )
                                finally:
                                    _mark_decision_done()
                                continue
                            if act == "retry_track":
                                try:
                                    _record_attempt("retry_track")
                                    track_force_mask = False
                                    if handle is not None:
                                        try:
                                            if not self._transport.check_media(handle):
                                                _close_active_proc_and_handle()
                                        except Exception as chk_exc:
                                            if _is_missing_or_changed_media_error(chk_exc):
                                                _close_active_proc_and_handle()
                                finally:
                                    _mark_decision_done()
                                continue
                            if act == "skip_track":
                                try:
                                    if need_restore_speed and handle is not None:
                                        speed_capped = _apply_speed_on_handle(
                                            handle,
                                            norm_speed,
                                            disc_end_lba_for_speed,
                                            log_result=False,
                                        )
                                        need_restore_speed = False
                                    job.rip_mode = rip_mode
                                    job.read_speed = norm_speed
                                    job.current_track_force_mask = False
                                    skip_entry = {
                                        "track_number": trk.number,
                                        "title": t_title,
                                        "reason": (
                                            "unrecoverable_track"
                                            if track_is_unrecoverable
                                            else p_info.reason
                                        ),
                                        "unrecoverable": bool(track_is_unrecoverable),
                                    }
                                    job.skipped_tracks.append(skip_entry)
                                    if track_is_unrecoverable:
                                        job.unrecoverable_tracks.append(dict(skip_entry))
                                    completed_sectors_before += trk.length_sectors
                                    job.track_percent = 100.0
                                    job.overall_percent = (
                                        (completed_sectors_before / float(total_disc_sectors)) * 100.0
                                        if total_disc_sectors > 0
                                        else 100.0
                                    )
                                    job.error_prompt = None
                                finally:
                                    _mark_decision_done()
                                self._emit_progress(job, force=True)
                                track_done = True
                                continue
                            if act == "abort_keep_done":
                                _mark_decision_done()
                                aborted_keep_done = True
                                job.error_prompt = None
                                track_done = True
                                continue
                            if act == "stop_and_delete":
                                _mark_decision_done()
                                aborted_delete_album = True
                                job.error_prompt = None
                                track_done = True
                                continue
                            if act == "eject_for_clean":
                                _record_attempt("eject_for_clean")
                                track_force_mask = False
                                job.current_track_force_mask = False
                                eject_note: str | None = None
                                eject_status: str = "ejected"
                                try:
                                    # Release active subprocess and optical handle cleanly BEFORE ejecting
                                    _close_active_proc_and_handle()
                                    self._eject_drive_media(letter)
                                except Exception as ej_exc:
                                    eject_status = "failed"
                                    logger.warning(
                                        f"Software eject unavailable on {letter}: {ej_exc}"
                                    )
                                    eject_note = (
                                        "Éjection logicielle indisponible sur ce lecteur : "
                                        "ouvrez le tiroir manuellement pour nettoyer le CD, puis réinsérez-le."
                                    )
                                finally:
                                    with self._mutex:
                                        # Preserve any preempting stop decision submitted while eject was running
                                        pend = job.pending_decision
                                        has_preempt_stop = bool(
                                            pend and pend.get("action") in _STOP_PRIORITY_ACTIONS
                                        )
                                        if not has_preempt_stop:
                                            job.pending_decision = None
                                            job.decision_event.clear()
                                        job.decision_in_progress = False
                                        job.decision_in_progress_action = None
                                        job.decision_seq += 1
                                        job.state = "waiting_for_disc"
                                        job.error_prompt = _build_error_prompt(
                                            step="awaiting_reinsert",
                                            track_number=trk.number,
                                            track_title=t_title,
                                            track_percent=p_pct,
                                            reason=(
                                                "unrecoverable_track"
                                                if track_is_unrecoverable
                                                else p_info.reason
                                            ),
                                            current_mode=track_mode,
                                            current_speed=track_speed,
                                            unreadable_sectors=p_info.sectors_unreadable,
                                            repaired_sectors=p_info.sectors_corrected,
                                            reinsert_error=eject_note,
                                            decision_error=eject_note,
                                            eject_status=eject_status,
                                            attempted_actions=attempted_actions,
                                            unrecoverable=track_is_unrecoverable,
                                        )
                                self._emit_status(job)

                                # Wait in waiting_for_disc until valid CD confirmed, skip, abort, stop_and_delete, or cancel
                                while True:
                                    job.decision_event.wait()
                                    if job.cancel_event.is_set():
                                        raise CdReadCancelledError("CD rip cancelled while waiting for disc")
                                    with self._mutex:
                                        dec2 = job.pending_decision
                                        job.pending_decision = None
                                        job.decision_event.clear()
                                    if not dec2:
                                        continue
                                    act2 = str(dec2["action"])
                                    if act2 == "stop_and_delete":
                                        _mark_decision_done()
                                        aborted_delete_album = True
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if act2 == "abort_keep_done":
                                        _mark_decision_done()
                                        aborted_keep_done = True
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if act2 == "skip_track":
                                        _mark_decision_done()
                                        skip_entry = {
                                            "track_number": trk.number,
                                            "title": t_title,
                                            "reason": (
                                                "unrecoverable_track"
                                                if track_is_unrecoverable
                                                else p_info.reason
                                            ),
                                            "unrecoverable": bool(track_is_unrecoverable),
                                        }
                                        job.skipped_tracks.append(skip_entry)
                                        if track_is_unrecoverable:
                                            job.unrecoverable_tracks.append(dict(skip_entry))
                                        completed_sectors_before += trk.length_sectors
                                        job.error_prompt = None
                                        track_done = True
                                        break
                                    if act2 == "resume_after_clean":
                                        use_par = bool(dec2.get("use_paranoid"))
                                        cand_h = None
                                        cand_err: str | None = None
                                        try:
                                            cand_h, cand_err = _verify_reinserted_disc(
                                                analysis.discid,
                                                analysis.leadout_lba,
                                                len(analysis.audio_tracks),
                                            )
                                            if cand_h is not None and cand_err is None:
                                                handle = cand_h
                                                job.active_handle = handle
                                                track_force_mask = False
                                                consecutive_stalls_without_progress = 0
                                                last_stall_sectors_done = None
                                                if use_par:
                                                    _record_attempt("retry_paranoid")
                                                    track_mode = "paranoid"
                                                    track_speed = (
                                                        norm_speed
                                                        if (norm_speed is not None and norm_speed <= 2)
                                                        else 4
                                                    )
                                                    used_paranoid_recovery = True
                                                    need_restore_speed = True
                                                else:
                                                    track_mode = rip_mode
                                                    track_speed = norm_speed
                                                    need_restore_speed = False
                                                speed_capped = _apply_speed_on_handle(
                                                    handle,
                                                    track_speed,
                                                    disc_end_lba_for_speed,
                                                    log_result=True,
                                                )
                                                job.error_prompt = None
                                                break
                                        except CdReadCancelledError:
                                            raise
                                        except Exception as res_exc:
                                            logger.warning(
                                                f"Resume after clean failed on {letter}: {res_exc}"
                                            )
                                            cand_err = f"Vérification du CD impossible : {res_exc}"
                                        finally:
                                            _mark_decision_done()

                                        if cand_err is not None:
                                            with self._mutex:
                                                job.state = "waiting_for_disc"
                                                job.error_prompt = _build_error_prompt(
                                                    step="awaiting_reinsert",
                                                    track_number=trk.number,
                                                    track_title=t_title,
                                                    track_percent=p_pct,
                                                    reason=(
                                                        "unrecoverable_track"
                                                        if track_is_unrecoverable
                                                        else p_info.reason
                                                    ),
                                                    current_mode=track_mode,
                                                    current_speed=track_speed,
                                                    unreadable_sectors=p_info.sectors_unreadable,
                                                    repaired_sectors=p_info.sectors_corrected,
                                                    reinsert_error=cand_err,
                                                    decision_error=cand_err,
                                                    eject_status=eject_status,
                                                    attempted_actions=attempted_actions,
                                                    unrecoverable=track_is_unrecoverable,
                                                )
                                            self._emit_status(job)
                                continue
                            raise

                        # Track completed cleanly: restore original mode/speed for next track if needed
                        if need_restore_speed and handle is not None:
                            speed_capped = _apply_speed_on_handle(
                                handle,
                                norm_speed,
                                disc_end_lba_for_speed,
                                log_result=False,
                            )
                            need_restore_speed = False
                        job.rip_mode = rip_mode
                        job.read_speed = norm_speed
                        job.current_track_force_mask = False

                        track_reports.append(report)
                        job.completed_tracks_count = len(track_reports)
                        tagged_entries.append(
                            {
                                "index": trk.number,
                                "number": trk.number,
                                "filename": out_path.name,
                                "title": t_title,
                                "artist": t_artist,
                                "duration_seconds": round(trk.duration_seconds, 2),
                            }
                        )
                        if report.sectors_unreadable > 0 or track_force_mask:
                            job.warning_tracks.append(
                                {
                                    "track_number": trk.number,
                                    "title": t_title,
                                    "sectors_unreadable": report.sectors_unreadable,
                                    "sectors_corrected": report.sectors_corrected,
                                }
                            )
                        elif used_paranoid_recovery:
                            job.paranoid_recovered_tracks.append(
                                {
                                    "track_number": trk.number,
                                    "title": t_title,
                                    "sectors_corrected": report.sectors_corrected,
                                    "sectors_unreadable": report.sectors_unreadable,
                                }
                            )
                        else:
                            job.perfect_count += 1

                        completed_sectors_before += trk.length_sectors
                        clean_before += report.sectors_clean
                        corrected_before += report.sectors_corrected
                        unreadable_before += report.sectors_unreadable
                        job.sectors_clean = clean_before
                        job.sectors_corrected = corrected_before
                        job.sectors_unreadable = unreadable_before
                        job.track_percent = 100.0
                        job.overall_percent = (
                            (completed_sectors_before / float(total_disc_sectors)) * 100.0
                            if total_disc_sectors > 0
                            else 100.0
                        )
                        self._emit_progress(job, force=True)
                        track_done = True

                    if aborted_keep_done or aborted_delete_album:
                        break

                watchdog_stop.set()
                if job.cancel_event.is_set():
                    raise CdReadCancelledError("CD rip cancelled before tagging")

                # Handle stop_and_delete: close handles/procs first, then strictly bounded staging deletion
                if aborted_delete_album:
                    if handle is not None and speed_capped:
                        try:
                            _apply_speed_on_handle(
                                handle,
                                None,
                                disc_end_lba_for_speed,
                                log_result=False,
                                timeout_ms=1000,
                            )
                        except Exception:
                            pass
                    _close_active_proc_and_handle()
                    target_del = Path(job.staging_root) if job.staging_root else staging_root
                    del_res = self._safe_delete_staging_dir(
                        target_del,
                        job.staging_owned,
                        label=f"stop_and_delete {task_id}",
                    )
                    job.delete_result = del_res
                    job.error_prompt = None
                    job.output_album_dir = None
                    job.state = "cancelled"
                    if del_res.get("deleted"):
                        job.error = None
                    else:
                        job.error = (
                            del_res.get("error")
                            or "Extraction arrêtée, mais le dossier temporaire n'a pas pu être supprimé complètement."
                        )
                    job.report_summary = self._build_enriched_report_summary(
                        job,
                        status="aborted_deleted",
                        outcome="aborted_deleted",
                        sectors_clean=job.sectors_clean,
                        sectors_corrected=job.sectors_corrected,
                        sectors_unreadable=job.sectors_unreadable,
                        tracks_done=job.completed_tracks_count,
                        tracks_total=job.total_tracks,
                        kept_partial_album=False,
                        sas_available=False,
                        error=job.error,
                    )
                    self._record_session_history(job.report_summary)
                    self._emit_status(job)
                    return

                # Handle case where 0 tracks were extracted (all skipped or aborted on track 1)
                if not track_reports:
                    if handle is not None:
                        if speed_capped:
                            try:
                                _apply_speed_on_handle(
                                    handle,
                                    None,
                                    disc_end_lba_for_speed,
                                    log_result=False,
                                    timeout_ms=1000,
                                )
                            except Exception:
                                pass
                            speed_capped = False
                        job.active_handle = None
                        try:
                            self._transport.close_drive(handle)
                        except Exception:
                            pass
                        handle = None
                    _best_effort_rmtree(staging_root, f"empty staging {task_id}")
                    job.error_prompt = None
                    empty_status = "degraded" if job.skipped_tracks else "perfect"
                    empty_outcome = "aborted_kept" if aborted_keep_done else empty_status
                    job.state = "cancelled" if aborted_keep_done else "completed"
                    if aborted_keep_done:
                        job.error = "Extraction arrêtée (aucune piste complétée)."
                    job.report_summary = self._build_enriched_report_summary(
                        job,
                        status=empty_status,
                        outcome=empty_outcome,
                        sectors_clean=0,
                        sectors_corrected=0,
                        sectors_unreadable=0,
                        tracks_done=0,
                        tracks_total=job.total_tracks,
                        kept_partial_album=aborted_keep_done,
                        sas_available=False,
                        error=job.error,
                    )
                    self._record_session_history(job.report_summary)
                    self._emit_status(job)
                    return

                job.state = "tagging"
                job.error_prompt = None
                self._emit_status(job)

                # Cover artwork fetch & 1:1 normalization
                cover_path = staging_album_dir / "cover.jpg"
                has_cover = False
                if fetch_cover and (release_mbid or release_group_mbid or cover_url or (raw_artist and raw_album)):
                    try:
                        has_cover = asyncio.run(
                            fetch_cd_cover_artwork(
                                dest_path=cover_path,
                                release_mbid=release_mbid,
                                release_group_mbid=release_group_mbid,
                                artist=raw_artist,
                                album=raw_album,
                                direct_url=cover_url,
                            )
                        )
                    except Exception as exc:
                        logger.debug(f"Cover fetch skipped: {exc}")
                        has_cover = False

                if has_cover and cover_path.is_file():
                    try:
                        normalize_cover_artwork(cover_path, embed_in_tracks=False)
                    except Exception as exc:
                        logger.debug(f"Cover normalization skipped: {exc}")

                # Batch tagging via kid3-cli.exe
                self._batch_tag_with_kid3(
                    track_dir=track_target_dir,
                    tracks_meta=tagged_entries,
                    album=raw_album,
                    album_artist=raw_artist,
                    year=(year or "").strip(),
                    genre=norm_genre,
                    disc_number=job.disc_number,
                    total_discs=job.total_discs,
                    cover_path=cover_path if has_cover else None,
                )

                # Persist .album_meta.json and .cd_rip_report.json
                album_meta = {
                    "source": "cd_rip",
                    "artist": raw_artist,
                    "album_artist": raw_artist,
                    "album": raw_album,
                    "title": raw_album,
                    "year": (year or "").strip(),
                    "genre": norm_genre,
                    "discid": analysis.discid,
                    "disc_number": job.disc_number,
                    "total_discs": job.total_discs,
                    "total_tracks": len(tagged_entries),
                    "tracks": tagged_entries,
                    "conflict_strategy": eff_conflict_strategy,
                    "replace_target": eff_replace_target,
                }
                with open(staging_album_dir / ".album_meta.json", "w", encoding="utf-8") as mf:
                    json.dump(album_meta, mf, indent=2, ensure_ascii=False)

                album_report = build_album_rip_report(
                    tracks=track_reports,
                    discid=analysis.discid,
                    audio_format=audio_format,
                    rip_mode=rip_mode,
                )
                write_rip_report(album_report, staging_album_dir / ".cd_rip_report.json")
                if is_multi_disc:
                    write_rip_report(album_report, track_target_dir / ".cd_rip_report.json")

                # Atomic promotion to temp_downloads/ with Windows/Drive lock resilience
                job.state = "promoting"
                self._emit_status(job)

                temp_dir = self._get_temp_dir()
                temp_dir.mkdir(parents=True, exist_ok=True)
                final_album_dir = temp_dir / folder_label

                if final_album_dir.exists() and is_multi_disc:
                    # Merge CD <N> subfolder into existing multi-disc album folder
                    dest_disc_dir = final_album_dir / f"CD {job.disc_number}"
                    if dest_disc_dir.exists():
                        _best_effort_rmtree(dest_disc_dir, f"replace {dest_disc_dir.name}")
                    _deliver_dir_to_sas(track_target_dir, dest_disc_dir)
                    if has_cover and cover_path.is_file() and not (final_album_dir / "cover.jpg").exists():
                        _deliver_file_to_sas(cover_path, final_album_dir / "cover.jpg")
                    # Merge .album_meta.json (keep total_discs updated)
                    meta_dst = final_album_dir / ".album_meta.json"
                    merged_meta = dict(album_meta)
                    if meta_dst.is_file():
                        try:
                            with open(meta_dst, "r", encoding="utf-8") as emf:
                                prev_meta = json.load(emf)
                            if isinstance(prev_meta, dict):
                                prev_total = int(prev_meta.get("total_discs") or 1)
                                merged_meta["total_discs"] = max(prev_total, job.total_discs, job.disc_number)
                        except Exception:
                            pass
                    with open(meta_dst, "w", encoding="utf-8") as emf:
                        json.dump(merged_meta, emf, indent=2, ensure_ascii=False)
                    merged_rep = self._merge_rip_reports(
                        final_album_dir / ".cd_rip_report.json", album_report
                    )
                    with open(final_album_dir / ".cd_rip_report.json", "w", encoding="utf-8") as rf:
                        json.dump(merged_rep, rf, indent=2, ensure_ascii=False)
                else:
                    if final_album_dir.exists():
                        # Avoid clobbering unrelated folder with identical name
                        final_album_dir = temp_dir / f"{folder_label} ({task_id[:6]})"
                    _deliver_dir_to_sas(staging_album_dir, final_album_dir)

                # Decoupled best-effort staging cleanup: never fail a completed delivery
                _best_effort_rmtree(staging_root, f"staging {task_id}")

                # Release optical drive handle cleanly BEFORE emitting completion & ejecting
                if handle is not None:
                    if speed_capped:
                        try:
                            _apply_speed_on_handle(
                                handle,
                                None,
                                disc_end_lba_for_speed,
                                log_result=False,
                                timeout_ms=1500,
                            )
                        except Exception:
                            pass
                        speed_capped = False
                    job.active_handle = None
                    try:
                        self._transport.close_drive(handle)
                    except Exception:
                        pass
                    handle = None

                job.output_album_dir = str(final_album_dir.resolve())
                if aborted_keep_done:
                    final_outcome = "aborted_kept"
                elif album_report.status == "degraded" or bool(job.skipped_tracks):
                    final_outcome = "degraded"
                elif album_report.status == "corrected":
                    final_outcome = "corrected"
                else:
                    final_outcome = "perfect"
                job.report_summary = self._build_enriched_report_summary(
                    job,
                    status=album_report.status,
                    outcome=final_outcome,
                    sectors_clean=album_report.sectors_clean,
                    sectors_corrected=album_report.sectors_corrected,
                    sectors_unreadable=album_report.sectors_unreadable,
                    tracks_done=len(album_report.tracks),
                    tracks_total=job.total_tracks,
                    kept_partial_album=aborted_keep_done,
                    sas_available=True,
                )
                self._record_session_history(job.report_summary)
                if aborted_keep_done:
                    job.state = "cancelled"
                    job.error = None
                else:
                    job.state = "completed"
                    job.track_percent = 100.0
                    job.overall_percent = 100.0
                    should_eject_after_close = bool(eject_when_done)

                try:
                    invalidate_album_cache()
                except Exception:
                    pass
                dispatch_temp_updated()
                self._emit_progress(job, force=True)
                self._emit_status(job)

            except CdReadCancelledError:
                job.state = "cancelled"
                job.error_prompt = None
                job.error = "Extraction annulée par l'utilisateur."
                job.output_album_dir = None
                _best_effort_rmtree(staging_root, f"cancel staging {task_id}")
                job.report_summary = self._build_enriched_report_summary(
                    job,
                    status="aborted_deleted",
                    outcome="aborted_deleted",
                    sectors_clean=job.sectors_clean,
                    sectors_corrected=job.sectors_corrected,
                    sectors_unreadable=job.sectors_unreadable,
                    tracks_done=job.completed_tracks_count,
                    tracks_total=job.total_tracks,
                    kept_partial_album=False,
                    sas_available=False,
                    error=job.error,
                )
                self._record_session_history(job.report_summary)
                self._emit_status(job)
            except Exception as exc:
                job.state = "error"
                job.error_prompt = None
                job.error = f"Erreur pendant l'extraction CD : {exc}"
                logger.error(f"CD rip failed on {letter}: {exc}")
                _best_effort_rmtree(staging_root, f"error staging {task_id}")
                self._emit_status(job)
            finally:
                watchdog_stop.set()
                if watchdog_thread is not None and watchdog_thread.is_alive():
                    watchdog_thread.join(timeout=1.0)
                if handle is not None:
                    if speed_capped:
                        try:
                            _apply_speed_on_handle(
                                handle,
                                None,
                                disc_end_lba_for_speed,
                                log_result=False,
                                timeout_ms=1000,
                            )
                        except Exception:
                            pass
                    job.active_handle = None
                    try:
                        self._transport.close_drive(handle)
                    except Exception:
                        pass
                set_download_lock_state(False, source="cd_rip")
                with self._mutex:
                    self._last_jobs[letter] = job.to_status_dict()
                    if self._active_jobs.get(letter) is job:
                        del self._active_jobs[letter]
                lock.release()
                if should_eject_after_close:
                    try:
                        self.eject_drive(letter)
                    except Exception as exc:
                        logger.warning(f"Auto-eject failed on {letter}: {exc}")

        worker_thread = threading.Thread(
            target=_worker,
            name=f"cd-rip-{letter.rstrip(':')}-{task_id}",
            daemon=True,
        )
        job.thread = worker_thread
        worker_thread.start()

        return {
            "success": True,
            "task_id": task_id,
            "drive_letter": letter,
            "status": job.to_status_dict(),
        }

    def _build_enriched_report_summary(
        self,
        job: ActiveRipJob,
        *,
        status: str,
        outcome: str,
        sectors_clean: int,
        sectors_corrected: int,
        sectors_unreadable: int,
        tracks_done: int,
        tracks_total: int,
        kept_partial_album: bool = False,
        sas_available: bool = False,
        finished_at: str | None = None,
        error: str | None = None,
    ) -> dict[str, Any]:
        """Build a backwards-compatible enriched report summary for UI & RAM history."""
        raw_artist = (job.artist or "").strip()
        rep_artist = None if (not raw_artist or raw_artist == "Artiste inconnu") else raw_artist
        rep_album = (job.album or "").strip() if job.has_explicit_album else None
        if rep_album == "":
            rep_album = None
        rep_year = (job.year or "").strip() or None
        out_dir = job.output_album_dir if sas_available and job.output_album_dir else None
        sas_folder_name = Path(out_dir).name if out_dir else None
        eff_total = max(int(tracks_total or 0), int(tracks_done or 0))
        return {
            "rip_id": job.task_id,
            "status": status,
            "outcome": outcome,
            "artist": rep_artist,
            "album": rep_album,
            "year": rep_year,
            "disc_number": int(job.disc_number),
            "disc_total": int(job.total_discs),
            "drive_letter": job.drive_letter,
            "finished_at": finished_at or datetime.now(timezone.utc).isoformat(),
            "tracks_done": int(tracks_done or 0),
            "tracks_total": eff_total,
            "tracks_count": int(tracks_done or 0),
            "sectors_clean": int(sectors_clean or 0),
            "sectors_corrected": int(sectors_corrected or 0),
            "sectors_unreadable": int(sectors_unreadable or 0),
            "audio_format": job.audio_format,
            "rip_mode": job.rip_mode,
            "perfect_count": int(job.perfect_count or 0),
            "warning_tracks": list(job.warning_tracks),
            "skipped_tracks": list(job.skipped_tracks),
            "unrecoverable_tracks": list(job.unrecoverable_tracks),
            "paranoid_recovered_tracks": list(job.paranoid_recovered_tracks),
            "kept_partial_album": bool(kept_partial_album),
            "output_album_dir": out_dir,
            "sas_folder_name": sas_folder_name,
            "sas_available": bool(sas_available and out_dir),
            "error": error,
        }

    def _record_session_history(self, report_summary: dict[str, Any]) -> None:
        """Record a completed or aborted rip report snapshot strictly in RAM (capped at 20)."""
        snapshot = copy.deepcopy(report_summary)
        rip_id = snapshot.get("rip_id")
        with self._mutex:
            if rip_id:
                self._session_history = deque(
                    (item for item in self._session_history if item.get("rip_id") != rip_id),
                    maxlen=SESSION_HISTORY_MAX_ENTRIES,
                )
            self._session_history.appendleft(snapshot)

    def get_session_history(self) -> list[dict[str, Any]]:
        """Return the in-memory session rip history (newest first, max 20 entries)."""
        with self._mutex:
            return [copy.deepcopy(item) for item in self._session_history]

    def clear_session_history(self) -> int:
        """Clear the in-memory session rip history and return the number of cleared entries."""
        with self._mutex:
            cleared = len(self._session_history)
            self._session_history.clear()
            return cleared

    @staticmethod
    def _norm_history_path(raw: str | Path | None) -> str:
        if not raw:
            return ""
        s = str(raw).strip()
        if not s:
            return ""
        return os.path.normcase(os.path.normpath(s)).rstrip("\\/")

    @staticmethod
    def _norm_history_text(raw: str | None) -> str:
        return " ".join(str(raw or "").strip().lower().split())

    def prune_session_history(
        self,
        *,
        album_dir: str | Path | None = None,
        artist: str | None = None,
        album: str | None = None,
        disc_number: int | None = None,
    ) -> int:
        """Remove RAM session history entries matching a successfully exported Sas album.

        Priority 1: normalized source path (exact or descendant, so a merged multi-CD
        boxset is pruned in one shot even if the album tag was renamed in the Sas).
        Priority 2: fallback on normalized (artist, album) for entries without a path
        (optionally narrowed by disc_number for single-disc exports).
        """
        norm_target_dir = self._norm_history_path(album_dir)
        norm_artist = self._norm_history_text(artist)
        norm_album = self._norm_history_text(album)
        if not norm_target_dir and not (norm_artist and norm_album):
            return 0

        def _matches(item: dict[str, Any]) -> bool:
            entry_dir = self._norm_history_path(item.get("output_album_dir"))
            if norm_target_dir and entry_dir:
                if entry_dir == norm_target_dir:
                    return True
                if entry_dir.startswith(norm_target_dir + os.sep):
                    return True
                return False
            if not entry_dir and norm_artist and norm_album:
                e_art = self._norm_history_text(item.get("artist"))
                e_alb = self._norm_history_text(item.get("album"))
                if e_art == norm_artist and e_alb == norm_album:
                    if disc_number is not None:
                        try:
                            return int(item.get("disc_number") or 0) == int(disc_number)
                        except (TypeError, ValueError):
                            return False
                    return True
            return False

        with self._mutex:
            before = len(self._session_history)
            if before == 0:
                return 0
            kept = deque(
                (item for item in self._session_history if not _matches(item)),
                maxlen=SESSION_HISTORY_MAX_ENTRIES,
            )
            removed = before - len(kept)
            if removed > 0:
                self._session_history = kept
            return removed

    def get_status(self, drive_letter: str | None = None) -> dict[str, Any]:
        """Return current active or last known rip status along with RAM session history."""
        with self._mutex:
            history = [copy.deepcopy(item) for item in self._session_history]
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                active = self._active_jobs.get(letter)
                if active is not None:
                    return {
                        "active": True,
                        "job": active.to_status_dict(),
                        "session_history": history,
                    }
                return {
                    "active": False,
                    "job": self._last_jobs.get(letter),
                    "session_history": history,
                }

            active_list = [job.to_status_dict() for job in self._active_jobs.values()]
            return {
                "active": len(active_list) > 0,
                "jobs": active_list,
                "last_jobs": dict(self._last_jobs),
                "session_history": history,
            }

    def submit_decision(
        self,
        action: str,
        drive_letter: str | None = None,
        prompt_id: str | None = None,
        use_paranoid: bool = False,
    ) -> dict[str, Any]:
        """Deliver a user recovery decision to a paused CD rip job."""
        is_stop_priority = action in _STOP_PRIORITY_ACTIONS
        with self._mutex:
            job: ActiveRipJob | None = None
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                job = self._active_jobs.get(letter)
            else:
                paused = [
                    j
                    for j in self._active_jobs.values()
                    if j.state in ("paused_on_error", "waiting_for_disc")
                ]
                if len(paused) == 1:
                    job = paused[0]
                elif len(paused) > 1:
                    raise ValueError(
                        "Plusieurs extractions en pause : précisez drive_letter."
                    )

            if job is None or job.state not in ("paused_on_error", "waiting_for_disc") or job.error_prompt is None:
                raise CdDriveError("Aucune extraction CD en attente de décision.")

            if not is_stop_priority:
                if job.decision_in_progress:
                    raise CdDriveError(
                        "Une décision est déjà en cours de traitement. Patientez ou choisissez une option d'arrêt."
                    )
                expected_pid = job.error_prompt.get("prompt_id")
                if prompt_id and expected_pid and str(prompt_id) != str(expected_pid):
                    raise ValueError("Décision obsolète : prompt_id ne correspond plus.")

                allowed = job.error_prompt.get("available_actions") or []
                if action not in allowed:
                    raise ValueError(
                        f"Action '{action}' non autorisée dans l'état '{job.state}' (autorisées : {allowed})."
                    )

            job.decision_in_progress = True
            job.decision_in_progress_action = action
            job.pending_decision = {
                "action": action,
                "use_paranoid": bool(use_paranoid),
            }
            if is_stop_priority:
                job.attempt_abort_event.set()
            job.decision_event.set()
            return {
                "success": True,
                "drive_letter": job.drive_letter,
                "action": action,
                "use_paranoid": bool(use_paranoid),
                "job": job.to_status_dict(),
            }

    def cancel(self, drive_letter: str | None = None, wait_timeout: float = 0.0) -> dict[str, Any]:
        """Request immediate non-blocking cancellation of active rip job(s)."""
        threads_to_wait: list[threading.Thread] = []
        procs_to_stop: list[subprocess.Popen[bytes]] = []
        handles_to_cancel: list[Any] = []
        cancelled_drives: list[str] = []
        with self._mutex:
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                job = self._active_jobs.get(letter)
                if job is not None:
                    job.cancel_event.set()
                    job.attempt_abort_event.set()
                    job.decision_event.set()
                    cancelled_drives.append(letter)
                    if job.active_handle is not None:
                        handles_to_cancel.append(job.active_handle)
                    if job.active_proc is not None:
                        procs_to_stop.append(job.active_proc)
                    if job.thread is not None:
                        threads_to_wait.append(job.thread)
            else:
                for letter, job in self._active_jobs.items():
                    job.cancel_event.set()
                    job.attempt_abort_event.set()
                    job.decision_event.set()
                    cancelled_drives.append(letter)
                    if job.active_handle is not None:
                        handles_to_cancel.append(job.active_handle)
                    if job.active_proc is not None:
                        procs_to_stop.append(job.active_proc)
                    if job.thread is not None:
                        threads_to_wait.append(job.thread)

        # Abort any pending drive IOCTLs immediately outside the mutex
        cancel_io_fn = getattr(self._transport, "cancel_pending_io", None)
        if callable(cancel_io_fn):
            for h in handles_to_cancel:
                try:
                    cancel_io_fn(h)
                except Exception:
                    pass

        # Terminate active ffmpeg processes immediately outside any lock
        for proc in procs_to_stop:
            try:
                if proc.stdin is not None:
                    proc.stdin.close()
            except OSError:
                pass
            try:
                proc.terminate()
            except OSError:
                pass

        if wait_timeout > 0.0:
            deadline = time.monotonic() + wait_timeout
            for thr in threads_to_wait:
                remaining = max(0.05, deadline - time.monotonic())
                thr.join(timeout=remaining)

        return {"success": True, "cancelled": cancelled_drives}

    def stop(self, timeout: float = 1.5) -> None:
        """Stop all active CD rip jobs and previews cleanly during application shutdown."""
        self.cancel_preview(drive_letter=None, wait_timeout=min(1.0, timeout))
        self.cancel(drive_letter=None, wait_timeout=timeout)
        set_download_lock_state(False, source="cd_rip")


cd_ripper_manager = CdRipperManager()
