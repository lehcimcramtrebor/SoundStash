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
import json
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from backend.config import KID3_CLI_PATH, TEMP_DOWNLOAD_DIR, config
from backend.downloader import set_download_lock_state
from backend.library_indexer import clean_genre_str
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
    AlbumRipReport,
    CdSectorExtractor,
    RipMode,
    TrackRipReport,
    build_album_rip_report,
    write_rip_report,
)
from .metadata_mb import fetch_cd_cover_artwork, lookup_discid_musicbrainz
from .win32_ioctl import (
    SECTOR_SIZE_CDDA,
    TRACK_MODE_CDDA,
    CdDriveError,
    CdDriveTransport,
    CdReadCancelledError,
    DriveInfo,
    Win32CdDriveTransport,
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
PROGRESS_THROTTLE_SECONDS = 0.25
PREVIEW_BLOCK_SECTORS = 16
PREVIEW_MIN_DURATION_SEC = 5
PREVIEW_MAX_DURATION_SEC = 90
PREVIEW_DEFAULT_DURATION_SEC = 45
_RETRYABLE_WINERRORS = (5, 32, 145)
_FS_RETRY_DELAYS = (0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50)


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
    cancel_event: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None
    active_proc: subprocess.Popen[bytes] | None = None
    state: str = "starting"  # starting | ripping | tagging | promoting | completed | cancelled | error
    current_track: int = 0
    current_track_title: str = ""
    track_percent: float = 0.0
    overall_percent: float = 0.0
    sectors_clean: int = 0
    sectors_corrected: int = 0
    sectors_unreadable: int = 0
    read_speed: int | None = None
    error: str | None = None
    output_album_dir: str | None = None
    report_summary: dict[str, Any] | None = None
    started_at: float = field(default_factory=time.time)

    def to_status_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "drive_letter": self.drive_letter,
            "state": self.state,
            "album": self.album,
            "artist": self.artist,
            "audio_format": self.audio_format,
            "rip_mode": self.rip_mode,
            "read_speed": self.read_speed,
            "disc_number": self.disc_number,
            "total_discs": self.total_discs,
            "current_track": self.current_track,
            "total_tracks": self.total_tracks,
            "current_track_title": self.current_track_title,
            "track_percent": round(self.track_percent, 1),
            "overall_percent": round(self.overall_percent, 1),
            "sectors_clean": self.sectors_clean,
            "sectors_corrected": self.sectors_corrected,
            "sectors_unreadable": self.sectors_unreadable,
            "error": self.error,
            "output_album_dir": self.output_album_dir,
            "report_summary": self.report_summary,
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
        self._last_progress_emit: dict[str, float] = {}
        self._preview_mutex = threading.Lock()
        self._active_previews: dict[str, CdTrackPreviewSession] = {}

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
            return any(
                job.state in ("starting", "ripping", "tagging", "promoting")
                for job in self._active_jobs.values()
            )

    def list_drives(self) -> list[dict[str, Any]]:
        """Enumerate detected optical drives and report basic status."""
        drives: list[DriveInfo] = self._transport.list_drives()
        result: list[dict[str, Any]] = []
        for drv in drives:
            has_media = False
            busy = False
            with self._mutex:
                job = self._active_jobs.get(drv.letter)
                busy = bool(job and job.state in ("starting", "ripping", "tagging", "promoting"))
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
            raise CdDriveError("Impossible de pre-ecouter pendant une extraction CD active.")

        clamped_dur = max(PREVIEW_MIN_DURATION_SEC, min(PREVIEW_MAX_DURATION_SEC, int(duration_sec)))
        self.cancel_preview(letter, wait_timeout=2.0)

        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            raise CdDriveError(f"Drive {letter} is busy with an active operation")

        handle = None
        try:
            handle = self._transport.open_drive(letter)
            if not self._transport.check_media(handle):
                raise CdDriveError(f"Aucun CD insere dans le lecteur {letter}")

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

    def eject_drive(self, drive_letter: str) -> dict[str, Any]:
        """Eject the requested optical drive if not currently ripping."""
        letter, _, _ = normalize_drive_letter(drive_letter)
        self.cancel_preview(letter, wait_timeout=2.0)
        lock = self._get_drive_lock(letter)
        if not lock.acquire(blocking=False):
            raise CdDriveError(f"Drive {letter} is busy with an active operation")
        handle = None
        try:
            handle = self._transport.open_drive(letter)
            self._transport.eject(handle)
            return {"success": True, "drive_letter": letter}
        finally:
            if handle is not None:
                try:
                    self._transport.close_drive(handle)
                except Exception:
                    pass
            lock.release()

    def _inspect_drive_sync(self, drive_letter: str) -> dict[str, Any]:
        letter, device_path, _ = normalize_drive_letter(drive_letter)
        self.cancel_preview(letter, wait_timeout=2.0)
        handle = self._transport.open_drive(letter)
        try:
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
            try:
                self._transport.close_drive(handle)
            except Exception:
                pass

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
    ) -> dict[str, Any]:
        """Start an asynchronous CD rip job in a dedicated worker thread."""
        if audio_format not in AUDIO_FORMATS:
            raise ValueError(f"Unsupported audio_format: {audio_format!r}")
        if rip_mode not in ("standard", "paranoid"):
            raise ValueError(f"Unsupported rip_mode: {rip_mode!r}")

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
        raw_album = (album or "").strip() or f"CD Audio ({letter.rstrip(':')})"
        eff_disc_num = max(1, int(disc_number))
        eff_total_discs = max(eff_disc_num, int(total_discs))
        job = ActiveRipJob(
            task_id=task_id,
            drive_letter=letter,
            album=raw_album,
            artist=raw_artist,
            audio_format=audio_format,
            rip_mode=rip_mode,
            disc_number=eff_disc_num,
            total_discs=eff_total_discs,
            total_tracks=0,
            read_speed=norm_speed,
        )

        with self._mutex:
            self._active_jobs[letter] = job

        def _worker() -> None:
            staging_root = self._get_temp_dir() / ".downloading" / f"cdrip_{task_id}"
            handle = None
            speed_capped = False
            should_eject_after_close = False
            self._purge_orphan_staging_dirs()
            set_download_lock_state(True, f"Rip CD : {raw_artist} - {raw_album}", source="cd_rip")
            try:
                self._emit_status(job)
                handle = self._transport.open_drive(letter)
                if not self._transport.check_media(handle):
                    raise CdDriveError(f"No audio disc present in drive {letter}")

                # Apply requested drive speed (best-effort; 0xFFFF max by default)
                set_speed_fn = getattr(self._transport, "set_drive_speed", None)
                if callable(set_speed_fn):
                    set_speed_fn(handle, norm_speed)
                    speed_capped = norm_speed is not None and norm_speed > 0

                raw_toc = self._transport.read_toc(handle)
                full_toc = None
                try:
                    full_toc = self._transport.read_full_toc(handle)
                except Exception:
                    full_toc = None

                analysis = analyze_toc(raw_toc, full_toc=full_toc)
                if not analysis.audio_tracks:
                    raise CdDriveError("Disc contains no audio tracks")

                selected_set = set(selected_tracks) if selected_tracks else None
                audio_tracks = [
                    t
                    for t in analysis.audio_tracks
                    if selected_set is None or t.number in selected_set
                ]
                if not audio_tracks:
                    raise CdDriveError("No audio tracks selected for extraction")

                overrides_by_num: dict[int, dict[str, Any]] = {}
                if tracks_override:
                    for ov in tracks_override:
                        try:
                            overrides_by_num[int(ov["number"])] = ov
                        except (KeyError, TypeError, ValueError):
                            continue

                job.total_tracks = len(audio_tracks)
                job.state = "ripping"
                self._emit_status(job)

                folder_label = sanitize_windows_component(
                    f"{raw_artist} - {raw_album}",
                    fallback=f"CD_{task_id}",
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

                    def _on_progress(
                        done_sec: int,
                        track_sec: int,
                        t_clean: int = 0,
                        t_corr: int = 0,
                        t_unr: int = 0,
                    ) -> None:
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

                    report = extractor.extract_track(
                        handle=handle,
                        track_number=trk.number,
                        start_lba=trk.start_lba,
                        end_lba=trk.end_lba,
                        output_path=out_path,
                        audio_format=audio_format,
                        rip_mode=rip_mode,
                        metadata=meta_for_ffmpeg,
                        cancel_event=job.cancel_event,
                        progress_cb=_on_progress,
                        disc_end_lba=analysis.leadout_lba,
                        proc_hook=_set_active_proc,
                    )
                    track_reports.append(report)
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

                if job.cancel_event.is_set():
                    raise CdReadCancelledError("CD rip cancelled before tagging")

                job.state = "tagging"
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
                        set_speed_fn = getattr(self._transport, "set_drive_speed", None)
                        if callable(set_speed_fn):
                            try:
                                set_speed_fn(handle, None)
                            except Exception:
                                pass
                        speed_capped = False
                    try:
                        self._transport.close_drive(handle)
                    except Exception:
                        pass
                    handle = None

                job.output_album_dir = str(final_album_dir.resolve())
                job.report_summary = {
                    "status": album_report.status,
                    "sectors_clean": album_report.sectors_clean,
                    "sectors_corrected": album_report.sectors_corrected,
                    "sectors_unreadable": album_report.sectors_unreadable,
                    "audio_format": album_report.audio_format,
                    "rip_mode": album_report.rip_mode,
                    "tracks_count": len(album_report.tracks),
                }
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
                job.error = "Rip annule par l'utilisateur"
                _best_effort_rmtree(staging_root, f"cancel staging {task_id}")
                self._emit_status(job)
            except Exception as exc:
                job.state = "error"
                job.error = str(exc)
                logger.error(f"CD rip failed on {letter}: {exc}")
                _best_effort_rmtree(staging_root, f"error staging {task_id}")
                self._emit_status(job)
            finally:
                if handle is not None:
                    if speed_capped:
                        set_speed_fn = getattr(self._transport, "set_drive_speed", None)
                        if callable(set_speed_fn):
                            try:
                                set_speed_fn(handle, None)
                            except Exception:
                                pass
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

    def get_status(self, drive_letter: str | None = None) -> dict[str, Any]:
        """Return current active or last known rip status."""
        with self._mutex:
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                active = self._active_jobs.get(letter)
                if active is not None:
                    return {"active": True, "job": active.to_status_dict()}
                return {"active": False, "job": self._last_jobs.get(letter)}

            active_list = [job.to_status_dict() for job in self._active_jobs.values()]
            return {
                "active": len(active_list) > 0,
                "jobs": active_list,
                "last_jobs": dict(self._last_jobs),
            }

    def cancel(self, drive_letter: str | None = None, wait_timeout: float = 0.0) -> dict[str, Any]:
        """Request immediate non-blocking cancellation of active rip job(s)."""
        threads_to_wait: list[threading.Thread] = []
        procs_to_stop: list[subprocess.Popen[bytes]] = []
        cancelled_drives: list[str] = []
        with self._mutex:
            if drive_letter:
                letter, _, _ = normalize_drive_letter(drive_letter)
                job = self._active_jobs.get(letter)
                if job is not None:
                    job.cancel_event.set()
                    cancelled_drives.append(letter)
                    if job.active_proc is not None:
                        procs_to_stop.append(job.active_proc)
                    if job.thread is not None:
                        threads_to_wait.append(job.thread)
            else:
                for letter, job in self._active_jobs.items():
                    job.cancel_event.set()
                    cancelled_drives.append(letter)
                    if job.active_proc is not None:
                        procs_to_stop.append(job.active_proc)
                    if job.thread is not None:
                        threads_to_wait.append(job.thread)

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
