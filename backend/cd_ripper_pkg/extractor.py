"""CD audio sector extractor with FFmpeg 6-format encoding and paranoid error recovery.

Relies on an injectable ``CdDriveTransport`` and local ``bin/ffmpeg.exe``.
Supports standard linear extraction and paranoid mode (C2 probe with transparent
CDDA fallback, distant cache flush, numpy-vectorized anti-jitter alignment,
>= 3/5 sample-by-sample majority voting, and anti-click silence ramping).
"""

from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Sequence

import numpy as np

logger = logging.getLogger("soundstash.cd_ripper_pkg.extractor")

from .win32_ioctl import (
    DEFAULT_READ_TIMEOUT_MS,
    ERROR_INVALID_HANDLE,
    ERROR_MEDIA_CHANGED,
    ERROR_NO_MEDIA_IN_DRIVE,
    ERROR_NO_SUCH_DEVICE,
    ERROR_NOT_READY,
    MAX_SECTORS_CDDA,
    MAX_SECTORS_RAW_WITH_C2,
    SECTOR_SIZE_CDDA,
    SECTOR_SIZE_RAW_WITH_C2,
    TRACK_MODE_CDDA,
    TRACK_MODE_RAW_WITH_C2,
    CdDriveError,
    CdDriveTransport,
    CdMediaNotReadyError,
    CdReadCancelledError,
    CdReadTimeoutError,
)

# ---------------------------------------------------------------------------
# Constants & Format Definitions
# ---------------------------------------------------------------------------

ERROR_DEVICE_NOT_CONNECTED = 1167
CRITICAL_MEDIA_WINERRORS = frozenset(
    {
        ERROR_INVALID_HANDLE,
        ERROR_NOT_READY,
        ERROR_NO_SUCH_DEVICE,
        ERROR_MEDIA_CHANGED,
        ERROR_NO_MEDIA_IN_DRIVE,
        ERROR_DEVICE_NOT_CONNECTED,
    }
)

SECTOR_PCM_BYTES = SECTOR_SIZE_CDDA  # 2352 bytes = 588 stereo 16-bit frames
SECTOR_C2_BYTES = SECTOR_SIZE_RAW_WITH_C2 - SECTOR_SIZE_CDDA  # 294 bytes
SAMPLES_PER_SECTOR_MONO = SECTOR_PCM_BYTES // 2  # 1176 int16 samples
FRAMES_PER_SECTOR_STEREO = SECTOR_PCM_BYTES // 4  # 588 stereo frames

STANDARD_BLOCK_SECTORS = 16
STANDARD_UNIT_RETRIES = 2
STANDARD_TIMEOUT_RETRIES = 1
PARANOID_BLOCK_CDDA = 16
PARANOID_BLOCK_C2 = MAX_SECTORS_RAW_WITH_C2  # 16
ADAPTIVE_BLOCK_LADDER = (16, 8, 4, 1)
C2_PROBE_TIMEOUT_MS = 3000
UNIT_RETRY_TIMEOUT_MS = 3500
FFMPEG_STDERR_MAX_BYTES = 16384
CACHE_FLUSH_OFFSET = 1500
PARANOID_VOTE_READS = 5
PARANOID_VOTE_MIN_AGREEMENT = 3
JITTER_MAX_SHIFT_FRAMES = 32
DECLICK_RAMP_FRAMES = 16
FFMPEG_KILL_TIMEOUT_SEC = 0.5

# Interactive error recovery thresholds (per track) & anti-freeze watchdog
ERROR_PAUSE_UNREADABLE_THRESHOLD = 5
ERROR_PAUSE_CONSECUTIVE_TIMEOUTS = 3
WATCHDOG_STALL_TIMEOUT_SEC = 25.0

RipMode = Literal["standard", "paranoid"]
RipStatus = Literal["perfect", "corrected", "degraded"]
PauseErrorReason = Literal[
    "scratched_sectors",
    "read_timeouts",
    "drive_stalled",
    "unrecoverable_track",
]

DEFAULT_AUDIO_FORMAT = "aac_256"


@dataclass(frozen=True)
class TrackErrorPauseInfo:
    """Snapshot emitted when a track crosses error/timeout/stall thresholds."""

    reason: PauseErrorReason
    track_number: int
    sectors_done: int
    sectors_total: int
    sectors_clean: int
    sectors_corrected: int
    sectors_unreadable: int
    consecutive_timeouts: int
    current_lba: int


class CdTrackPauseDecision(Exception):
    """Control-flow exception raised when the user chooses a track-exiting recovery action."""

    def __init__(
        self,
        action: str,
        info: TrackErrorPauseInfo,
        use_paranoid: bool = False,
    ) -> None:
        super().__init__(f"Track {info.track_number} recovery action: {action} ({info.reason})")
        self.action = action
        self.info = info
        self.use_paranoid = bool(use_paranoid)


@dataclass(frozen=True)
class AudioFormatSpec:
    """FFmpeg encoding specification for a supported CD rip output format."""

    format_id: str
    extension: str
    ffmpeg_args: tuple[str, ...]


AUDIO_FORMATS: dict[str, AudioFormatSpec] = {
    "aac_256": AudioFormatSpec(
        format_id="aac_256",
        extension=".m4a",
        ffmpeg_args=("-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"),
    ),
    "flac": AudioFormatSpec(
        format_id="flac",
        extension=".flac",
        ffmpeg_args=("-c:a", "flac", "-compression_level", "8"),
    ),
    "alac": AudioFormatSpec(
        format_id="alac",
        extension=".m4a",
        ffmpeg_args=("-c:a", "alac", "-movflags", "+faststart"),
    ),
    "mp3_320": AudioFormatSpec(
        format_id="mp3_320",
        extension=".mp3",
        ffmpeg_args=("-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"),
    ),
    "opus_192": AudioFormatSpec(
        format_id="opus_192",
        extension=".opus",
        ffmpeg_args=("-c:a", "libopus", "-b:a", "192k"),
    ),
    "wav": AudioFormatSpec(
        format_id="wav",
        extension=".wav",
        ffmpeg_args=("-c:a", "pcm_s16le", "-write_id3v2", "1"),
    ),
}


# ---------------------------------------------------------------------------
# Structured Reports (.cd_rip_report.json-ready)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TrackRipReport:
    """Extraction quality and encoding report for a single audio track."""

    track_number: int
    output_path: str
    status: RipStatus
    sectors_total: int
    sectors_clean: int
    sectors_corrected: int
    sectors_unreadable: int
    c2_supported: bool
    audio_format: str
    rip_mode: str
    elapsed_seconds: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "track_number": self.track_number,
            "output_path": self.output_path,
            "status": self.status,
            "sectors_total": self.sectors_total,
            "sectors_clean": self.sectors_clean,
            "sectors_corrected": self.sectors_corrected,
            "sectors_unreadable": self.sectors_unreadable,
            "c2_supported": self.c2_supported,
            "audio_format": self.audio_format,
            "rip_mode": self.rip_mode,
            "elapsed_seconds": round(self.elapsed_seconds, 3),
        }


@dataclass(frozen=True)
class AlbumRipReport:
    """Aggregated extraction quality report for an entire CD rip."""

    discid: str | None
    audio_format: str
    rip_mode: str
    c2_supported: bool
    status: RipStatus
    sectors_total: int
    sectors_clean: int
    sectors_corrected: int
    sectors_unreadable: int
    tracks: tuple[TrackRipReport, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "discid": self.discid,
            "audio_format": self.audio_format,
            "rip_mode": self.rip_mode,
            "c2_supported": self.c2_supported,
            "status": self.status,
            "sectors_total": self.sectors_total,
            "sectors_clean": self.sectors_clean,
            "sectors_corrected": self.sectors_corrected,
            "sectors_unreadable": self.sectors_unreadable,
            "tracks": [t.to_dict() for t in self.tracks],
        }


def compute_rip_status(sectors_corrected: int, sectors_unreadable: int) -> RipStatus:
    """Classify rip quality as 'perfect', 'corrected', or 'degraded'."""
    if sectors_unreadable > 0:
        return "degraded"
    if sectors_corrected > 0:
        return "corrected"
    return "perfect"


def build_album_rip_report(
    tracks: Sequence[TrackRipReport],
    discid: str | None = None,
    audio_format: str = DEFAULT_AUDIO_FORMAT,
    rip_mode: str = "standard",
) -> AlbumRipReport:
    """Aggregate individual track reports into an album-level report."""
    total = sum(t.sectors_total for t in tracks)
    clean = sum(t.sectors_clean for t in tracks)
    corrected = sum(t.sectors_corrected for t in tracks)
    unreadable = sum(t.sectors_unreadable for t in tracks)
    c2_any = any(t.c2_supported for t in tracks)
    status = compute_rip_status(corrected, unreadable)
    return AlbumRipReport(
        discid=discid,
        audio_format=audio_format,
        rip_mode=rip_mode,
        c2_supported=c2_any,
        status=status,
        sectors_total=total,
        sectors_clean=clean,
        sectors_corrected=corrected,
        sectors_unreadable=unreadable,
        tracks=tuple(tracks),
    )


def write_rip_report(report: AlbumRipReport, output_path: Path | str) -> Path:
    """Persist an AlbumRipReport as UTF-8 JSON (e.g. .cd_rip_report.json)."""
    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, "w", encoding="utf-8") as fh:
        json.dump(report.to_dict(), fh, indent=2, ensure_ascii=False)
    return dest


# ---------------------------------------------------------------------------
# Pure Signal / Error-Correction Helpers (numpy-vectorized)
# ---------------------------------------------------------------------------


def split_raw_c2_buffer(raw_buf: bytes, sector_count: int) -> tuple[list[bytes], list[bool]]:
    """Split a RawWithC2 buffer (2646 B/sector) into per-sector PCM and C2-error flags."""
    expected = sector_count * SECTOR_SIZE_RAW_WITH_C2
    if len(raw_buf) != expected:
        raise ValueError(
            f"Unexpected RawWithC2 buffer size: got {len(raw_buf)}, expected {expected}"
        )
    pcms: list[bytes] = []
    c2_flags: list[bool] = []
    for idx in range(sector_count):
        base = idx * SECTOR_SIZE_RAW_WITH_C2
        pcm = raw_buf[base : base + SECTOR_PCM_BYTES]
        c2 = raw_buf[base + SECTOR_PCM_BYTES : base + SECTOR_SIZE_RAW_WITH_C2]
        pcms.append(pcm)
        c2_flags.append(any(c2))
    return pcms, c2_flags


def split_cdda_buffer(raw_buf: bytes, sector_count: int) -> list[bytes]:
    """Split a CDDA buffer (2352 B/sector) into per-sector PCM chunks."""
    expected = sector_count * SECTOR_PCM_BYTES
    if len(raw_buf) != expected:
        raise ValueError(
            f"Unexpected CDDA buffer size: got {len(raw_buf)}, expected {expected}"
        )
    return [
        raw_buf[idx * SECTOR_PCM_BYTES : (idx + 1) * SECTOR_PCM_BYTES]
        for idx in range(sector_count)
    ]


def align_sector_jitter(
    reference_pcm: bytes,
    candidate_pcm: bytes,
    max_shift_frames: int = JITTER_MAX_SHIFT_FRAMES,
) -> tuple[bytes, int]:
    """Align ``candidate_pcm`` to ``reference_pcm`` in 4-byte stereo frame steps.

    Returns ``(aligned_pcm, detected_shift_frames)`` where a positive shift
    means ``candidate_pcm`` was shifted forward (to the right) relative to
    ``reference_pcm`` and was pulled back left by ``shift`` stereo frames.
    """
    if len(reference_pcm) != SECTOR_PCM_BYTES or len(candidate_pcm) != SECTOR_PCM_BYTES:
        raise ValueError("Both reference and candidate sectors must be 2352 bytes")
    if reference_pcm == candidate_pcm:
        return candidate_pcm, 0

    ref = np.frombuffer(reference_pcm, dtype=np.int16).reshape(FRAMES_PER_SECTOR_STEREO, 2)
    cand = np.frombuffer(candidate_pcm, dtype=np.int16).reshape(FRAMES_PER_SECTOR_STEREO, 2)

    ref_i32 = ref.astype(np.int32)
    cand_i32 = cand.astype(np.int32)

    zero_err = float(np.mean(np.abs(ref_i32 - cand_i32)))
    if zero_err == 0.0:
        return candidate_pcm, 0

    best_shift = 0
    best_err = zero_err

    limit = min(max_shift_frames, FRAMES_PER_SECTOR_STEREO // 4)
    for shift in range(-limit, limit + 1):
        if shift == 0:
            continue
        if shift > 0:
            # Candidate delayed by +shift frames: cand[shift:] matches ref[:-shift]
            diff = np.abs(cand_i32[shift:] - ref_i32[:-shift])
        else:
            # Candidate advanced by shift frames: cand[:shift] matches ref[-shift:]
            s = -shift
            diff = np.abs(cand_i32[:-s] - ref_i32[s:])
        err = float(np.mean(diff))
        if err < best_err:
            best_err = err
            best_shift = shift

    # Only apply shift if it meaningfully improves alignment
    if best_shift == 0 or best_err > zero_err * 0.65:
        return candidate_pcm, 0

    aligned = ref.copy()
    if best_shift > 0:
        aligned[:-best_shift] = cand[best_shift:]
    else:
        s = -best_shift
        aligned[s:] = cand[:-s]

    return aligned.tobytes(), best_shift


def majority_vote_sectors(
    reads: Sequence[bytes],
    min_agreement: int = PARANOID_VOTE_MIN_AGREEMENT,
) -> tuple[bytes | None, bool]:
    """Perform sample-by-sample majority vote (>= min_agreement / N) on aligned reads.

    Returns ``(pcm_bytes, True)`` if every int16 sample reaches ``min_agreement``,
    otherwise ``(None, False)``.
    """
    if len(reads) < min_agreement:
        return None, False

    arr = np.stack(
        [np.frombuffer(r, dtype=np.int16) for r in reads],
        axis=0,
    )  # shape: (K, 1176)

    # Vectorized pairwise equality matrix: (K, K, 1176)
    counts = np.sum(arr[:, None, :] == arr[None, :, :], axis=1)  # (K, 1176)
    best_row = np.argmax(counts, axis=0)  # (1176,)
    col_idx = np.arange(SAMPLES_PER_SECTOR_MONO)
    best_counts = counts[best_row, col_idx]

    if int(np.min(best_counts)) < min_agreement:
        return None, False

    voted = arr[best_row, col_idx]
    return voted.astype(np.int16, copy=False).tobytes(), True


def build_anticlick_silence(prev_sector_pcm: bytes | None) -> bytes:
    """Generate a 2352-byte silence sector with a smooth 16-frame fade-out ramp."""
    out = np.zeros((FRAMES_PER_SECTOR_STEREO, 2), dtype=np.int16)
    if prev_sector_pcm and len(prev_sector_pcm) == SECTOR_PCM_BYTES:
        prev = np.frombuffer(prev_sector_pcm, dtype=np.int16).reshape(
            FRAMES_PER_SECTOR_STEREO, 2
        )
        last_sample = prev[-1].astype(np.float64)
        if last_sample[0] != 0.0 or last_sample[1] != 0.0:
            ramp = np.linspace(1.0, 0.0, DECLICK_RAMP_FRAMES + 2, dtype=np.float64)[1:-1]
            ramped = np.rint(ramp[:, None] * last_sample[None, :]).astype(np.int16)
            out[:DECLICK_RAMP_FRAMES] = ramped
    return out.tobytes()


# ---------------------------------------------------------------------------
# Sector Extractor & FFmpeg Pipe
# ---------------------------------------------------------------------------


def resolve_default_ffmpeg() -> Path:
    """Locate bin/ffmpeg.exe relative to the SoundStash repository root."""
    repo_root = Path(__file__).resolve().parent.parent.parent
    return repo_root / "bin" / "ffmpeg.exe"


def _is_critical_media_error(exc: Exception) -> bool:
    if isinstance(exc, (CdMediaNotReadyError, CdReadCancelledError)):
        return True
    if isinstance(exc, CdDriveError) and exc.winerror in CRITICAL_MEDIA_WINERRORS:
        return True
    winerr = getattr(exc, "winerror", None)
    if winerr in CRITICAL_MEDIA_WINERRORS:
        return True
    return False


class CdSectorExtractor:
    """Extracts PCM audio sectors from a CD drive and encodes via FFmpeg pipe."""

    def __init__(
        self,
        transport: CdDriveTransport,
        ffmpeg_path: Path | str | None = None,
        read_timeout_ms: int = DEFAULT_READ_TIMEOUT_MS,
    ) -> None:
        self._transport = transport
        self._ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path is not None else resolve_default_ffmpeg()
        self._read_timeout_ms = int(read_timeout_ms)

    @staticmethod
    def _write_pcm(
        proc: subprocess.Popen[bytes],
        data: bytes,
        cancel_event: threading.Event | None,
    ) -> None:
        """Write raw PCM bytes to ffmpeg stdin outside drive-read error handling."""
        if cancel_event is not None and cancel_event.is_set():
            raise CdReadCancelledError("Extraction cancelled by user")
        assert proc.stdin is not None
        try:
            proc.stdin.write(data)
        except (BrokenPipeError, OSError, ValueError) as exc:
            if cancel_event is not None and cancel_event.is_set():
                raise CdReadCancelledError("Extraction cancelled by user") from exc
            raise

    @property
    def ffmpeg_path(self) -> Path:
        return self._ffmpeg_path

    def build_ffmpeg_command(
        self,
        output_path: Path | str,
        audio_format: str = DEFAULT_AUDIO_FORMAT,
        metadata: dict[str, str] | None = None,
    ) -> list[str]:
        """Build the exact FFmpeg CLI invocation for the requested format."""
        if audio_format not in AUDIO_FORMATS:
            raise ValueError(
                f"Unsupported audio format {audio_format!r}; "
                f"expected one of {sorted(AUDIO_FORMATS.keys())}"
            )
        spec = AUDIO_FORMATS[audio_format]
        cmd: list[str] = [
            str(self._ffmpeg_path),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-i",
            "pipe:0",
        ]
        if metadata:
            for key, value in metadata.items():
                if value is not None and str(value).strip():
                    cmd.extend(["-metadata", f"{key}={str(value).strip()}"])
        cmd.extend(spec.ffmpeg_args)
        cmd.append(str(output_path))
        return cmd

    def probe_c2_support(
        self,
        handle: Any,
        probe_lba: int,
        cancel_event: threading.Event | None = None,
    ) -> bool:
        """Probe RawWithC2 support on 1 sector with a short 3000 ms timeout."""
        try:
            data = self._transport.read_raw_sectors(
                handle,
                lba=probe_lba,
                count=1,
                mode=TRACK_MODE_RAW_WITH_C2,
                timeout_ms=min(self._read_timeout_ms, C2_PROBE_TIMEOUT_MS),
                cancel_event=cancel_event,
            )
            return len(data) == SECTOR_SIZE_RAW_WITH_C2
        except Exception as exc:
            if _is_critical_media_error(exc):
                raise
            return False

    def _flush_drive_cache(
        self,
        handle: Any,
        current_lba: int,
        disc_end_lba: int,
        cancel_event: threading.Event | None = None,
        timeout_ms: int | None = None,
    ) -> None:
        """Read 1 distant sector (+-1500 sectors) to evict the drive's read-ahead cache."""
        if current_lba + CACHE_FLUSH_OFFSET < disc_end_lba:
            flush_lba = current_lba + CACHE_FLUSH_OFFSET
        elif current_lba >= CACHE_FLUSH_OFFSET:
            flush_lba = current_lba - CACHE_FLUSH_OFFSET
        else:
            flush_lba = current_lba + CACHE_FLUSH_OFFSET

        eff_timeout = self._read_timeout_ms if timeout_ms is None else int(timeout_ms)
        try:
            self._transport.read_raw_sectors(
                handle,
                lba=flush_lba,
                count=1,
                mode=TRACK_MODE_CDDA,
                timeout_ms=eff_timeout,
                cancel_event=cancel_event,
            )
        except Exception as exc:
            if _is_critical_media_error(exc):
                raise

    def _read_single_sector_mode(
        self,
        handle: Any,
        lba: int,
        use_c2: bool,
        cancel_event: threading.Event | None = None,
        timeout_ms: int | None = None,
    ) -> tuple[bytes, bool]:
        """Read 1 sector and return (pcm_2352, has_c2_error)."""
        mode = TRACK_MODE_RAW_WITH_C2 if use_c2 else TRACK_MODE_CDDA
        eff_timeout = self._read_timeout_ms if timeout_ms is None else int(timeout_ms)
        raw = self._transport.read_raw_sectors(
            handle,
            lba=lba,
            count=1,
            mode=mode,
            timeout_ms=eff_timeout,
            cancel_event=cancel_event,
        )
        if use_c2:
            pcms, flags = split_raw_c2_buffer(raw, 1)
            return pcms[0], flags[0]
        pcms = split_cdda_buffer(raw, 1)
        return pcms[0], False

    def _recover_sector_paranoid(
        self,
        handle: Any,
        lba: int,
        disc_end_lba: int,
        use_c2: bool,
        initial_candidates: list[tuple[bytes, bool]],
        prev_sector_pcm: bytes | None,
        cancel_event: threading.Event | None = None,
        track_number: int = 0,
    ) -> tuple[bytes, Literal["corrected", "unreadable"], bool]:
        """Recover a single suspect sector via cache-flushed reads, jitter alignment, and >= 3/5 vote.

        Returns ``(pcm_2352, outcome, had_timeout)``.
        """
        candidates: list[tuple[bytes, bool]] = list(initial_candidates)
        recovery_timeout = min(self._read_timeout_ms, UNIT_RETRY_TIMEOUT_MS)
        had_timeout = False

        while len(candidates) < PARANOID_VOTE_READS:
            if cancel_event is not None and cancel_event.is_set():
                raise CdReadCancelledError("Extraction cancelled during sector recovery")
            valid_so_far = sum(1 for pcm, _ in candidates if len(pcm) == SECTOR_PCM_BYTES)
            remaining_attempts = PARANOID_VOTE_READS - len(candidates)
            if valid_so_far + remaining_attempts < PARANOID_VOTE_MIN_AGREEMENT:
                break
            self._flush_drive_cache(
                handle, lba, disc_end_lba, cancel_event, timeout_ms=recovery_timeout
            )
            try:
                pcm, c2_err = self._read_single_sector_mode(
                    handle, lba, use_c2, cancel_event, timeout_ms=recovery_timeout
                )
                candidates.append((pcm, c2_err))
            except Exception as exc:
                if _is_critical_media_error(exc):
                    raise
                if isinstance(exc, CdReadTimeoutError):
                    had_timeout = True
                logger.warning(
                    f"CD Track {track_number:02d} LBA {lba}: paranoid recovery read failed ({exc})"
                )
                # Non-critical CRC/read/timeout error: count as failed read attempt
                candidates.append((b"", True))

        valid_reads = [(pcm, c2_err) for pcm, c2_err in candidates if len(pcm) == SECTOR_PCM_BYTES]
        if len(valid_reads) < PARANOID_VOTE_MIN_AGREEMENT:
            logger.warning(
                f"CD Track {track_number:02d} LBA {lba}: sector unreadable in paranoid mode, masking with anti-click silence"
            )
            return build_anticlick_silence(prev_sector_pcm), "unreadable", had_timeout

        # Prefer C2-clean reads as alignment reference pool; pick the medoid read
        # (minimum mean L1 distance to peers) so a single jittered read is never
        # chosen as the reference over the clean majority.
        clean_indices = [i for i, (_, c2_err) in enumerate(valid_reads) if not c2_err]
        pool = clean_indices if clean_indices else list(range(len(valid_reads)))
        if len(pool) == 1:
            ref_idx = pool[0]
        else:
            ref_idx = pool[0]
            best_score = float("inf")
            arrs = {
                i: np.frombuffer(valid_reads[i][0], dtype=np.int16).astype(np.int32)
                for i in pool
            }
            for i in pool:
                score = sum(
                    float(np.mean(np.abs(arrs[i] - arrs[j])))
                    for j in pool
                    if j != i
                )
                if score < best_score:
                    best_score = score
                    ref_idx = i

        reference_pcm = valid_reads[ref_idx][0]
        aligned_pcms: list[bytes] = []
        for idx, (pcm, _) in enumerate(valid_reads):
            if idx == ref_idx:
                aligned_pcms.append(pcm)
            else:
                aligned, _ = align_sector_jitter(reference_pcm, pcm)
                aligned_pcms.append(aligned)

        voted_pcm, ok = majority_vote_sectors(
            aligned_pcms, min_agreement=PARANOID_VOTE_MIN_AGREEMENT
        )
        if ok and voted_pcm is not None:
            return voted_pcm, "corrected", had_timeout

        return build_anticlick_silence(prev_sector_pcm), "unreadable", had_timeout

    @staticmethod
    def _start_stderr_drain(proc: subprocess.Popen[bytes]) -> tuple[list[bytes], threading.Thread | None]:
        """Drain ffmpeg stderr in a background daemon thread to prevent pipe deadlocks."""
        chunks: list[bytes] = []
        if proc.stderr is None:
            return chunks, None

        def _drain() -> None:
            total = 0
            assert proc.stderr is not None
            try:
                while True:
                    data = proc.stderr.read(4096)
                    if not data:
                        break
                    if total < FFMPEG_STDERR_MAX_BYTES:
                        chunks.append(data[: FFMPEG_STDERR_MAX_BYTES - total])
                        total += len(data)
            except OSError:
                pass
            finally:
                try:
                    proc.stderr.close()
                except OSError:
                    pass

        thr = threading.Thread(target=_drain, name="ffmpeg-stderr-drain", daemon=True)
        thr.start()
        return chunks, thr

    @staticmethod
    def _abort_ffmpeg(proc: subprocess.Popen[bytes], output_path: Path) -> None:
        """Close ffmpeg pipes, terminate/kill within 500 ms if stuck, and remove incomplete file."""
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
        try:
            proc.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    pass
        if proc.stderr is not None:
            try:
                proc.stderr.close()
            except OSError:
                pass
        try:
            output_path.unlink(missing_ok=True)
        except OSError:
            pass

    def extract_track(
        self,
        handle: Any,
        track_number: int,
        start_lba: int,
        end_lba: int,
        output_path: Path | str,
        audio_format: str = DEFAULT_AUDIO_FORMAT,
        rip_mode: RipMode = "standard",
        metadata: dict[str, str] | None = None,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[..., None] | None = None,
        disc_end_lba: int | None = None,
        proc_hook: Callable[[subprocess.Popen[bytes] | None], None] | None = None,
        unreadable_pause_threshold: int | None = None,
        consecutive_timeout_threshold: int | None = None,
        pause_handler: Callable[[TrackErrorPauseInfo], str] | None = None,
        stall_event: threading.Event | None = None,
        io_abort_event: threading.Event | None = None,
        force_mask: bool = False,
    ) -> TrackRipReport:
        """Extract a single audio track [start_lba, end_lba) and encode it via FFmpeg."""
        if end_lba <= start_lba:
            raise ValueError(f"Invalid track sector range: [{start_lba}, {end_lba})")
        if rip_mode not in ("standard", "paranoid"):
            raise ValueError(f"Unsupported rip_mode: {rip_mode!r}")
        if not self._ffmpeg_path.is_file():
            raise FileNotFoundError(f"FFmpeg binary not found at {self._ffmpeg_path}")

        dest = Path(output_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        total_sectors = end_lba - start_lba
        effective_disc_end = disc_end_lba if disc_end_lba is not None else end_lba
        read_cancel_ev = io_abort_event if io_abort_event is not None else cancel_event

        t0 = time.monotonic()
        c2_supported = False
        if rip_mode == "paranoid":
            try:
                c2_supported = self.probe_c2_support(handle, start_lba, read_cancel_ev)
            except CdReadCancelledError:
                if cancel_event is not None and cancel_event.is_set():
                    raise
                if stall_event is not None and stall_event.is_set() and pause_handler is not None:
                    stall_event.clear()
                    if io_abort_event is not None:
                        io_abort_event.clear()
                    info = TrackErrorPauseInfo(
                        reason="drive_stalled",
                        track_number=track_number,
                        sectors_done=0,
                        sectors_total=total_sectors,
                        sectors_clean=0,
                        sectors_corrected=0,
                        sectors_unreadable=0,
                        consecutive_timeouts=0,
                        current_lba=start_lba,
                    )
                    decision = pause_handler(info)
                    if decision == "force_mask":
                        force_mask = True
                        c2_supported = False
                    else:
                        raise CdTrackPauseDecision(decision, info)
                else:
                    raise

        cmd = self.build_ffmpeg_command(dest, audio_format=audio_format, metadata=metadata)
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            creationflags=creationflags,
        )
        stderr_chunks, stderr_thread = self._start_stderr_drain(proc)
        if proc_hook is not None:
            proc_hook(proc)

        sectors_clean = 0
        sectors_corrected = 0
        sectors_unreadable = 0
        consecutive_track_timeouts = 0
        prev_sector_pcm: bytes | None = None
        completed = False

        def _notify_progress(done_sectors: int) -> None:
            if progress_cb is None:
                return
            try:
                progress_cb(
                    done_sectors,
                    total_sectors,
                    sectors_clean,
                    sectors_corrected,
                    sectors_unreadable,
                )
            except TypeError:
                progress_cb(done_sectors, total_sectors)

        def _maybe_pause_on_threshold(
            reason: PauseErrorReason,
            lba: int,
            done_sectors: int,
            *,
            allow_during_force_mask: bool = False,
        ) -> bool:
            """Invoke pause_handler when threshold/stall is met. Returns True if user chose force_mask."""
            nonlocal force_mask
            if pause_handler is None:
                return False
            if force_mask and not allow_during_force_mask:
                return False
            info = TrackErrorPauseInfo(
                reason=reason,
                track_number=track_number,
                sectors_done=done_sectors,
                sectors_total=total_sectors,
                sectors_clean=sectors_clean,
                sectors_corrected=sectors_corrected,
                sectors_unreadable=sectors_unreadable,
                consecutive_timeouts=consecutive_track_timeouts,
                current_lba=lba,
            )
            decision = pause_handler(info)
            if decision == "force_mask":
                force_mask = True
                if stall_event is not None:
                    stall_event.clear()
                if io_abort_event is not None:
                    io_abort_event.clear()
                return True
            raise CdTrackPauseDecision(decision, info)

        def _check_error_thresholds(lba: int, done_sectors: int) -> None:
            if force_mask or pause_handler is None:
                return
            if (
                consecutive_timeout_threshold is not None
                and consecutive_timeout_threshold > 0
                and consecutive_track_timeouts >= consecutive_timeout_threshold
            ):
                _maybe_pause_on_threshold("read_timeouts", lba, done_sectors)
                return
            if (
                unreadable_pause_threshold is not None
                and unreadable_pause_threshold > 0
                and sectors_unreadable >= unreadable_pause_threshold
            ):
                _maybe_pause_on_threshold("scratched_sectors", lba, done_sectors)

        try:
            assert proc.stdin is not None
            cur_lba = start_lba
            block_size = (
                (PARANOID_BLOCK_C2 if c2_supported else PARANOID_BLOCK_CDDA)
                if rip_mode == "paranoid"
                else STANDARD_BLOCK_SECTORS
            )
            consecutive_block_failures = 0

            def _downshift_block_size(cur: int) -> int:
                for step in ADAPTIVE_BLOCK_LADDER:
                    if step < cur:
                        return step
                return 1

            while cur_lba < end_lba:
                if cancel_event is not None and cancel_event.is_set():
                    raise CdReadCancelledError("Extraction cancelled by user")

                if stall_event is not None and stall_event.is_set():
                    stall_event.clear()
                    if io_abort_event is not None:
                        io_abort_event.clear()
                    if pause_handler is not None:
                        _maybe_pause_on_threshold(
                            "drive_stalled",
                            cur_lba,
                            cur_lba - start_lba,
                            allow_during_force_mask=True,
                        )
                        continue

                count = min(block_size, end_lba - cur_lba)

                try:
                    if rip_mode == "standard":
                        try:
                            raw = self._transport.read_raw_sectors(
                                handle,
                                lba=cur_lba,
                                count=count,
                                mode=TRACK_MODE_CDDA,
                                timeout_ms=self._read_timeout_ms,
                                cancel_event=read_cancel_ev,
                            )
                            expected_len = count * SECTOR_PCM_BYTES
                            if len(raw) != expected_len:
                                raise CdDriveError(
                                    f"Short CDDA read at LBA {cur_lba}: got {len(raw)}, expected {expected_len}"
                                )
                        except Exception as exc:
                            if _is_critical_media_error(exc):
                                raise
                            consecutive_block_failures += 1
                            logger.warning(
                                f"CD Track {track_number:02d} LBA {cur_lba} (+{count}): block read failed ({exc}), switching to unit retry"
                            )
                            if consecutive_block_failures >= 2 and block_size > 1:
                                new_bs = _downshift_block_size(block_size)
                                logger.warning(
                                    f"CD Track {track_number:02d}: downshifting block_size {block_size} -> {new_bs}"
                                )
                                block_size = new_bs
                                consecutive_block_failures = 0
                            # Unit sector fallback with bounded retry cap (fast-fail on repeated timeouts)
                            unit_timeout = min(self._read_timeout_ms, UNIT_RETRY_TIMEOUT_MS)
                            consecutive_unit_timeouts = 0
                            for offset in range(count):
                                s_lba = cur_lba + offset
                                recovered_pcm: bytes | None = None
                                sector_timed_out = False
                                max_attempts = (
                                    STANDARD_TIMEOUT_RETRIES
                                    if consecutive_unit_timeouts >= 1
                                    else STANDARD_UNIT_RETRIES
                                )
                                for attempt_idx in range(max_attempts):
                                    if cancel_event is not None and cancel_event.is_set():
                                        raise CdReadCancelledError("Extraction cancelled by user")
                                    try:
                                        s_raw = self._transport.read_raw_sectors(
                                            handle,
                                            lba=s_lba,
                                            count=1,
                                            mode=TRACK_MODE_CDDA,
                                            timeout_ms=unit_timeout,
                                            cancel_event=read_cancel_ev,
                                        )
                                        if len(s_raw) == SECTOR_PCM_BYTES:
                                            recovered_pcm = s_raw
                                            consecutive_unit_timeouts = 0
                                            consecutive_track_timeouts = 0
                                            break
                                    except Exception as unit_exc:
                                        if _is_critical_media_error(unit_exc):
                                            raise
                                        is_timeout = isinstance(unit_exc, CdReadTimeoutError)
                                        logger.warning(
                                            f"CD Track {track_number:02d} LBA {s_lba}: unit retry {attempt_idx + 1}/{max_attempts} failed ({unit_exc})"
                                        )
                                        if is_timeout:
                                            sector_timed_out = True
                                            consecutive_unit_timeouts += 1
                                            if attempt_idx + 1 >= STANDARD_TIMEOUT_RETRIES:
                                                break
                                if recovered_pcm is not None:
                                    self._write_pcm(proc, recovered_pcm, cancel_event)
                                    prev_sector_pcm = recovered_pcm
                                    sectors_corrected += 1
                                    consecutive_track_timeouts = 0
                                else:
                                    logger.warning(
                                        f"CD Track {track_number:02d} LBA {s_lba}: sector unreadable, masking with anti-click silence"
                                    )
                                    silence = build_anticlick_silence(prev_sector_pcm)
                                    self._write_pcm(proc, silence, cancel_event)
                                    prev_sector_pcm = silence
                                    sectors_unreadable += 1
                                    if sector_timed_out:
                                        consecutive_track_timeouts += 1
                                    else:
                                        consecutive_track_timeouts = 0
                                done_now = (s_lba - start_lba) + 1
                                _notify_progress(done_now)
                                _check_error_thresholds(s_lba, done_now)
                        else:
                            self._write_pcm(proc, raw, cancel_event)
                            prev_sector_pcm = raw[-SECTOR_PCM_BYTES:]
                            sectors_clean += count
                            consecutive_block_failures = 0
                            consecutive_track_timeouts = 0
                    else:
                        # Paranoid mode: double read with distant cache flush
                        mode = TRACK_MODE_RAW_WITH_C2 if c2_supported else TRACK_MODE_CDDA
                        pass1_pcms: list[bytes] | None = None
                        pass1_c2: list[bool] | None = None
                        pass2_pcms: list[bytes] | None = None
                        pass2_c2: list[bool] | None = None

                        try:
                            raw1 = self._transport.read_raw_sectors(
                                handle,
                                lba=cur_lba,
                                count=count,
                                mode=mode,
                                timeout_ms=self._read_timeout_ms,
                                cancel_event=read_cancel_ev,
                            )
                            if c2_supported:
                                pass1_pcms, pass1_c2 = split_raw_c2_buffer(raw1, count)
                            else:
                                pass1_pcms = split_cdda_buffer(raw1, count)
                                pass1_c2 = [False] * count
                        except Exception as exc:
                            if _is_critical_media_error(exc):
                                raise

                        self._flush_drive_cache(handle, cur_lba, effective_disc_end, read_cancel_ev)

                        try:
                            raw2 = self._transport.read_raw_sectors(
                                handle,
                                lba=cur_lba,
                                count=count,
                                mode=mode,
                                timeout_ms=self._read_timeout_ms,
                                cancel_event=read_cancel_ev,
                            )
                            if c2_supported:
                                pass2_pcms, pass2_c2 = split_raw_c2_buffer(raw2, count)
                            else:
                                pass2_pcms = split_cdda_buffer(raw2, count)
                                pass2_c2 = [False] * count
                        except Exception as exc:
                            if _is_critical_media_error(exc):
                                raise

                        # Fast path: both passes succeeded, identical PCM, zero C2 flags
                        if (
                            pass1_pcms is not None
                            and pass2_pcms is not None
                            and pass1_c2 is not None
                            and pass2_c2 is not None
                            and not any(pass1_c2)
                            and not any(pass2_c2)
                            and pass1_pcms == pass2_pcms
                        ):
                            self._write_pcm(proc, b"".join(pass1_pcms), cancel_event)
                            prev_sector_pcm = pass1_pcms[-1]
                            sectors_clean += count
                            consecutive_track_timeouts = 0
                        else:
                            # Sector-by-sector inspection & recovery
                            for offset in range(count):
                                s_lba = cur_lba + offset
                                p1 = pass1_pcms[offset] if pass1_pcms is not None else None
                                c1 = pass1_c2[offset] if pass1_c2 is not None else True
                                p2 = pass2_pcms[offset] if pass2_pcms is not None else None
                                c2 = pass2_c2[offset] if pass2_c2 is not None else True

                                if p1 is not None and p2 is not None and not c1 and not c2 and p1 == p2:
                                    self._write_pcm(proc, p1, cancel_event)
                                    prev_sector_pcm = p1
                                    sectors_clean += 1
                                    consecutive_track_timeouts = 0
                                    continue

                                initial: list[tuple[bytes, bool]] = []
                                if p1 is not None:
                                    initial.append((p1, c1))
                                if p2 is not None:
                                    initial.append((p2, c2))

                                sec_pcm, outcome, had_timeout = self._recover_sector_paranoid(
                                    handle=handle,
                                    lba=s_lba,
                                    disc_end_lba=effective_disc_end,
                                    use_c2=c2_supported,
                                    initial_candidates=initial,
                                    prev_sector_pcm=prev_sector_pcm,
                                    cancel_event=read_cancel_ev,
                                    track_number=track_number,
                                )
                                self._write_pcm(proc, sec_pcm, cancel_event)
                                prev_sector_pcm = sec_pcm
                                if outcome == "corrected":
                                    sectors_corrected += 1
                                    consecutive_track_timeouts = 0
                                else:
                                    sectors_unreadable += 1
                                    if had_timeout:
                                        consecutive_track_timeouts += 1
                                    else:
                                        consecutive_track_timeouts = 0
                                done_now = (s_lba - start_lba) + 1
                                _notify_progress(done_now)
                                _check_error_thresholds(s_lba, done_now)
                except CdReadCancelledError:
                    if cancel_event is not None and cancel_event.is_set():
                        raise
                    if stall_event is not None and stall_event.is_set():
                        stall_event.clear()
                        if io_abort_event is not None:
                            io_abort_event.clear()
                        if pause_handler is not None:
                            _maybe_pause_on_threshold(
                                "drive_stalled",
                                cur_lba,
                                cur_lba - start_lba,
                                allow_during_force_mask=True,
                            )
                            continue
                        # Standalone extractor without pause_handler: mask stalled block cleanly
                        for offset in range(count):
                            silence = build_anticlick_silence(prev_sector_pcm)
                            self._write_pcm(proc, silence, cancel_event)
                            prev_sector_pcm = silence
                            sectors_unreadable += 1
                        cur_lba += count
                        _notify_progress(cur_lba - start_lba)
                        continue
                    raise

                cur_lba += count
                _notify_progress(cur_lba - start_lba)

            proc.stdin.close()
            rc = proc.wait(timeout=30.0)
            if stderr_thread is not None:
                stderr_thread.join(timeout=1.0)
            stderr_bytes = b"".join(stderr_chunks)
            if rc != 0:
                stderr_msg = stderr_bytes.decode("utf-8", errors="replace").strip()
                raise RuntimeError(
                    f"FFmpeg exited with code {rc} for {dest.name}: {stderr_msg}"
                )
            completed = True
        finally:
            if proc_hook is not None:
                proc_hook(None)
            if not completed:
                self._abort_ffmpeg(proc, dest)

        elapsed = time.monotonic() - t0
        status = compute_rip_status(sectors_corrected, sectors_unreadable)
        return TrackRipReport(
            track_number=track_number,
            output_path=str(dest),
            status=status,
            sectors_total=total_sectors,
            sectors_clean=sectors_clean,
            sectors_corrected=sectors_corrected,
            sectors_unreadable=sectors_unreadable,
            c2_supported=c2_supported,
            audio_format=audio_format,
            rip_mode=rip_mode,
            elapsed_seconds=elapsed,
        )
