"""Unit and integration tests for SoundStash CD Ripper Lot 2.

Covers:
- FakeCdDriveTransport generating deterministic 44.1 kHz stereo sine-wave PCM.
- Real FFmpeg encoding + FFprobe verification for all 6 audio formats.
- Paranoid mode: noisy sector 100% recovery, C2 flag repair, +6 sample jitter
  realignment via numpy, unreadable sector anti-click masking, mid-rip disc
  removal (ERROR_NOT_READY) without leftover partial file, and cancellation.
- Fast metadata and duration extraction via library_indexer.extract_audio_tags_fast
  on generated WAV and ALAC M4A files.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

import numpy as np

# Ensure repository root is importable when executed as a script
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.cd_ripper_pkg.extractor import (
    AUDIO_FORMATS,
    DECLICK_RAMP_FRAMES,
    FRAMES_PER_SECTOR_STEREO,
    SECTOR_C2_BYTES,
    SECTOR_PCM_BYTES,
    CdSectorExtractor,
    align_sector_jitter,
    build_album_rip_report,
    build_anticlick_silence,
    write_rip_report,
)
from backend.cd_ripper_pkg.win32_ioctl import (
    CDROM_MAX_SPEED_KBPS,
    CDROM_SET_SPEED,
    ERROR_NOT_READY,
    IOCTL_CDROM_SET_SPEED,
    TRACK_MODE_CDDA,
    TRACK_MODE_RAW_WITH_C2,
    CdDriveError,
    CdDriveTransport,
    CdMediaNotReadyError,
    CdReadCancelledError,
    CdReadTimeoutError,
    DriveInfo,
    FullToc,
    RawToc,
    speed_x_to_kbps,
)
from backend.library_indexer import extract_audio_tags_fast

FFMPEG_BIN = REPO_ROOT / "bin" / "ffmpeg.exe"
FFPROBE_BIN = REPO_ROOT / "bin" / "ffprobe.exe"


def generate_sine_pcm_sectors(num_sectors: int, freq_hz: float = 440.0) -> list[bytes]:
    """Generate deterministic 44.1 kHz 16-bit stereo sine-wave PCM sectors."""
    total_frames = num_sectors * FRAMES_PER_SECTOR_STEREO
    t = np.arange(total_frames, dtype=np.float64) / 44100.0
    left = np.rint(16000.0 * np.sin(2.0 * np.pi * freq_hz * t)).astype(np.int16)
    right = np.rint(16000.0 * np.cos(2.0 * np.pi * freq_hz * t)).astype(np.int16)
    stereo = np.stack([left, right], axis=1)
    raw = stereo.tobytes()
    return [
        raw[i * SECTOR_PCM_BYTES : (i + 1) * SECTOR_PCM_BYTES]
        for i in range(num_sectors)
    ]


def shift_sector_pcm(pcm: bytes, shift_frames: int) -> bytes:
    """Shift a 2352-byte stereo PCM sector by ``shift_frames`` (4-byte stereo units)."""
    arr = np.frombuffer(pcm, dtype=np.int16).reshape(FRAMES_PER_SECTOR_STEREO, 2)
    out = np.zeros_like(arr)
    if shift_frames > 0:
        out[shift_frames:] = arr[:-shift_frames]
    elif shift_frames < 0:
        s = -shift_frames
        out[:-s] = arr[s:]
    else:
        out[:] = arr
    return out.tobytes()


class FakeCdDriveTransport:
    """Injectable fake CdDriveTransport with configurable fault injection."""

    def __init__(
        self,
        sectors: list[bytes],
        supports_c2: bool = False,
        noisy_reads: dict[int, set[int]] | None = None,
        c2_flag_reads: dict[int, set[int]] | None = None,
        jitter_reads: dict[int, dict[int, int]] | None = None,
        unreadable_sectors: set[int] | None = None,
        eject_at_lba: int | None = None,
    ) -> None:
        self.sectors = sectors
        self.supports_c2 = supports_c2
        self.noisy_reads = noisy_reads or {}
        self.c2_flag_reads = c2_flag_reads or {}
        self.jitter_reads = jitter_reads or {}
        self.unreadable_sectors = unreadable_sectors or set()
        self.eject_at_lba = eject_at_lba
        self.read_counts: dict[int, int] = {}

    def list_drives(self) -> list[DriveInfo]:
        return [DriveInfo(letter="Z:", device_path="\\\\.\\Z:", root_path="Z:\\")]

    def open_drive(self, drive_letter: str) -> Any:
        return 1

    def close_drive(self, handle: Any) -> None:
        return None

    def check_media(self, handle: Any) -> bool:
        return True

    def eject(self, handle: Any) -> None:
        return None

    def read_toc(self, handle: Any) -> RawToc:
        return RawToc(first_track=1, last_track=1, tracks=())

    def read_full_toc(self, handle: Any) -> FullToc:
        return FullToc(first_session=1, last_session=1, entries=())

    def read_cdtext(self, handle: Any) -> bytes:
        return b""

    def set_drive_speed(
        self,
        handle: Any,
        speed_x: int | None = None,
        timeout_ms: int = 3000,
    ) -> bool:
        return True

    def read_raw_sectors(
        self,
        handle: Any,
        lba: int,
        count: int,
        mode: int = TRACK_MODE_CDDA,
        timeout_ms: int = 10000,
        cancel_event: threading.Event | None = None,
    ) -> bytes:
        if cancel_event is not None and cancel_event.is_set():
            raise CdReadCancelledError("Cancelled in FakeCdDriveTransport")

        if mode == TRACK_MODE_RAW_WITH_C2 and not self.supports_c2:
            raise CdDriveError("C2 error pointers not supported by fake drive", winerror=1)

        out = bytearray()
        for offset in range(count):
            cur_lba = lba + offset
            if self.eject_at_lba is not None and cur_lba >= self.eject_at_lba:
                raise CdMediaNotReadyError(
                    "Simulated disc removal during extraction",
                    winerror=ERROR_NOT_READY,
                )

            # Distant cache-flush reads outside the synthetic track return zeroed sector
            if cur_lba < 0 or cur_lba >= len(self.sectors):
                pcm = bytes(SECTOR_PCM_BYTES)
                c2 = bytes(SECTOR_C2_BYTES)
                out.extend(pcm)
                if mode == TRACK_MODE_RAW_WITH_C2:
                    out.extend(c2)
                continue

            read_idx = self.read_counts.get(cur_lba, 0) + 1
            self.read_counts[cur_lba] = read_idx

            pcm = self.sectors[cur_lba]
            c2 = bytearray(SECTOR_C2_BYTES)

            if cur_lba in self.unreadable_sectors:
                # Return unique deterministic noise on every read so >= 3/5 vote fails
                rng = np.random.default_rng(seed=cur_lba * 1000 + read_idx)
                pcm = rng.integers(-32000, 32000, size=SECTOR_PCM_BYTES // 2, dtype=np.int16).tobytes()
                c2[0] = 0xFF
            else:
                if read_idx in self.noisy_reads.get(cur_lba, set()):
                    arr = np.frombuffer(pcm, dtype=np.int16).copy()
                    arr[::10] ^= 0x5555
                    pcm = arr.tobytes()

                if read_idx in self.jitter_reads.get(cur_lba, {}):
                    shift = self.jitter_reads[cur_lba][read_idx]
                    pcm = shift_sector_pcm(pcm, shift)

                if read_idx in self.c2_flag_reads.get(cur_lba, set()):
                    arr = np.frombuffer(pcm, dtype=np.int16).copy()
                    arr[100:120] = 0
                    pcm = arr.tobytes()
                    c2[12] = 0x08

            out.extend(pcm)
            if mode == TRACK_MODE_RAW_WITH_C2:
                out.extend(c2)

        return bytes(out)


def ffprobe_audio(filepath: Path) -> dict[str, Any]:
    """Run bin/ffprobe.exe and return parsed JSON stream/format metadata."""
    cmd = [
        str(FFPROBE_BIN),
        "-v",
        "error",
        "-show_entries",
        "format=duration,format_name:stream=codec_name,sample_rate,channels",
        "-of",
        "json",
        str(filepath),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=15)
    return json.loads(res.stdout)


def read_wav_pcm_data(filepath: Path) -> bytes:
    """Read raw PCM bytes from the 'data' chunk of a RIFF/WAVE file."""
    with open(filepath, "rb") as fh:
        raw = fh.read()
    idx = raw.find(b"data")
    if idx == -1:
        raise AssertionError(f"No data chunk in {filepath}")
    size = int.from_bytes(raw[idx + 4 : idx + 8], "little")
    return raw[idx + 8 : idx + 8 + size]


class TestCdExtractorAndFfmpeg(unittest.TestCase):
    """Integration and unit tests for CdSectorExtractor and RIFF/WAVE indexing."""

    @classmethod
    def setUpClass(cls) -> None:
        if not FFMPEG_BIN.is_file() or not FFPROBE_BIN.is_file():
            raise unittest.SkipTest("bin/ffmpeg.exe or bin/ffprobe.exe missing")
        # 150 sectors = 2.00 seconds of 44.1 kHz stereo sine wave
        cls.sine_sectors = generate_sine_pcm_sectors(150, freq_hz=440.0)
        cls.sample_metadata = {
            "title": "Test Sine Wave",
            "artist": "SoundStash Test Artist",
            "album": "Ripper Validation Suite",
            "album_artist": "SoundStash Test Artist",
            "date": "2026",
            "genre": "Electronic",
            "track": "1/1",
        }

    def test_fake_transport_protocol_conformance(self) -> None:
        transport = FakeCdDriveTransport(self.sine_sectors)
        self.assertIsInstance(transport, CdDriveTransport)

    def test_all_six_formats_ffmpeg_and_ffprobe(self) -> None:
        expected_codecs = {
            "aac_256": ("aac", ".m4a"),
            "flac": ("flac", ".flac"),
            "alac": ("alac", ".m4a"),
            "mp3_320": ("mp3", ".mp3"),
            "opus_192": ("opus", ".opus"),
            "wav": ("pcm_s16le", ".wav"),
        }
        self.assertEqual(set(AUDIO_FORMATS.keys()), set(expected_codecs.keys()))

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            for fmt_id, (expected_codec, expected_ext) in expected_codecs.items():
                with self.subTest(audio_format=fmt_id):
                    spec = AUDIO_FORMATS[fmt_id]
                    self.assertEqual(spec.extension, expected_ext)

                    transport = FakeCdDriveTransport(self.sine_sectors)
                    extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)
                    out_file = tmp_dir / f"track01_{fmt_id}{spec.extension}"

                    report = extractor.extract_track(
                        handle=1,
                        track_number=1,
                        start_lba=0,
                        end_lba=len(self.sine_sectors),
                        output_path=out_file,
                        audio_format=fmt_id,
                        rip_mode="standard",
                        metadata=self.sample_metadata,
                    )

                    self.assertTrue(out_file.is_file())
                    self.assertGreater(out_file.stat().st_size, 1000)
                    self.assertEqual(report.status, "perfect")
                    self.assertEqual(report.sectors_total, 150)
                    self.assertEqual(report.sectors_clean, 150)
                    self.assertEqual(report.sectors_corrected, 0)
                    self.assertEqual(report.sectors_unreadable, 0)
                    self.assertEqual(report.audio_format, fmt_id)
                    self.assertEqual(report.rip_mode, "standard")

                    probe = ffprobe_audio(out_file)
                    streams = probe.get("streams", [])
                    self.assertGreaterEqual(len(streams), 1)
                    self.assertEqual(streams[0]["codec_name"], expected_codec)
                    self.assertEqual(int(streams[0]["channels"]), 2)
                    dur = float(probe["format"]["duration"])
                    self.assertAlmostEqual(dur, 2.0, delta=0.15)

    def test_paranoid_noisy_sector_recovered_100_percent(self) -> None:
        # Sector 10 is corrupted on read #1; reads #2..#5 are clean
        transport = FakeCdDriveTransport(
            self.sine_sectors[:40],
            supports_c2=False,
            noisy_reads={10: {1}},
        )
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "noisy_recovered.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=40,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="paranoid",
            )

            self.assertFalse(report.c2_supported)
            self.assertEqual(report.status, "corrected")
            self.assertEqual(report.sectors_total, 40)
            self.assertEqual(report.sectors_corrected, 1)
            self.assertEqual(report.sectors_clean, 39)
            self.assertEqual(report.sectors_unreadable, 0)

            extracted_pcm = read_wav_pcm_data(out_wav)
            expected_pcm = b"".join(self.sine_sectors[:40])
            self.assertEqual(extracted_pcm, expected_pcm)

    def test_paranoid_c2_flag_repaired(self) -> None:
        # C2 supported; probe reads sector 0 (read #1), then pass 1 reads sector 5 (read #1)
        # with a non-zero C2 flag and corrupted samples; subsequent reads are clean.
        transport = FakeCdDriveTransport(
            self.sine_sectors[:32],
            supports_c2=True,
            c2_flag_reads={5: {1}},
        )
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "c2_repaired.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=32,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="paranoid",
            )

            self.assertTrue(report.c2_supported)
            self.assertEqual(report.status, "corrected")
            self.assertEqual(report.sectors_corrected, 1)
            self.assertEqual(report.sectors_unreadable, 0)

            extracted_pcm = read_wav_pcm_data(out_wav)
            expected_pcm = b"".join(self.sine_sectors[:32])
            self.assertEqual(extracted_pcm, expected_pcm)

    def test_paranoid_jitter_plus_6_samples_realigned_via_numpy(self) -> None:
        ref = self.sine_sectors[12]
        shifted = shift_sector_pcm(ref, +6)
        aligned, detected_shift = align_sector_jitter(ref, shifted)
        self.assertEqual(detected_shift, 6)
        self.assertEqual(aligned, ref)

        # Full paranoid extraction where sector 12 has +6 stereo sample jitter on read #1
        transport = FakeCdDriveTransport(
            self.sine_sectors[:40],
            supports_c2=False,
            jitter_reads={12: {1: 6}},
        )
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "jitter_fixed.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=40,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="paranoid",
            )

            self.assertEqual(report.status, "corrected")
            self.assertEqual(report.sectors_corrected, 1)
            self.assertEqual(report.sectors_unreadable, 0)
            extracted_pcm = read_wav_pcm_data(out_wav)
            self.assertEqual(extracted_pcm, b"".join(self.sine_sectors[:40]))

    def test_paranoid_unreadable_sector_masked_with_anticlick_silence(self) -> None:
        transport = FakeCdDriveTransport(
            self.sine_sectors[:40],
            supports_c2=True,
            unreadable_sectors={15},
        )
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "degraded.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=40,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="paranoid",
            )

            self.assertEqual(report.status, "degraded")
            self.assertEqual(report.sectors_unreadable, 1)
            self.assertEqual(report.sectors_clean, 39)

            extracted_pcm = read_wav_pcm_data(out_wav)
            masked_sector = extracted_pcm[15 * SECTOR_PCM_BYTES : 16 * SECTOR_PCM_BYTES]
            expected_silence = build_anticlick_silence(self.sine_sectors[14])
            self.assertEqual(masked_sector, expected_silence)

            # Verify tail after 16-sample anti-click ramp is strictly silent
            arr = np.frombuffer(masked_sector, dtype=np.int16).reshape(FRAMES_PER_SECTOR_STEREO, 2)
            self.assertTrue(np.all(arr[DECLICK_RAMP_FRAMES:] == 0))

    def test_mid_rip_disc_removal_cleans_up_partial_file(self) -> None:
        transport = FakeCdDriveTransport(
            self.sine_sectors[:60],
            eject_at_lba=25,
        )
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_file = Path(tmp) / "interrupted.m4a"
            with self.assertRaises(CdMediaNotReadyError):
                extractor.extract_track(
                    handle=1,
                    track_number=1,
                    start_lba=0,
                    end_lba=60,
                    output_path=out_file,
                    audio_format="aac_256",
                    rip_mode="standard",
                )
            self.assertFalse(out_file.exists())

    def test_cancel_event_cleans_up_partial_file(self) -> None:
        transport = FakeCdDriveTransport(self.sine_sectors[:60])
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)
        cancel_ev = threading.Event()

        def _cancel_on_first_block(done: int, total: int) -> None:
            if done >= 20:
                cancel_ev.set()

        with tempfile.TemporaryDirectory() as tmp:
            out_file = Path(tmp) / "cancelled.flac"
            with self.assertRaises(CdReadCancelledError):
                extractor.extract_track(
                    handle=1,
                    track_number=1,
                    start_lba=0,
                    end_lba=60,
                    output_path=out_file,
                    audio_format="flac",
                    rip_mode="standard",
                    cancel_event=cancel_ev,
                    progress_cb=_cancel_on_first_block,
                )
            self.assertFalse(out_file.exists())

    def test_extract_audio_tags_fast_on_wav_and_alac_m4a(self) -> None:
        transport = FakeCdDriveTransport(self.sine_sectors)
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            wav_file = tmp_dir / "01_test.wav"
            alac_file = tmp_dir / "01_test_alac.m4a"

            r1 = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=len(self.sine_sectors),
                output_path=wav_file,
                audio_format="wav",
                rip_mode="standard",
                metadata=self.sample_metadata,
            )
            r2 = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=len(self.sine_sectors),
                output_path=alac_file,
                audio_format="alac",
                rip_mode="standard",
                metadata=self.sample_metadata,
            )

            wav_tags = extract_audio_tags_fast(wav_file)
            self.assertEqual(wav_tags["duration_sec"], 2)
            self.assertEqual(wav_tags["duration"], "0:02")
            self.assertEqual(wav_tags["title"], "Test Sine Wave")
            self.assertEqual(wav_tags["artist"], "SoundStash Test Artist")
            self.assertEqual(wav_tags["album"], "Ripper Validation Suite")
            self.assertEqual(wav_tags["year"], "2026")
            self.assertEqual(wav_tags["genre"], "Electronic")

            alac_tags = extract_audio_tags_fast(alac_file)
            self.assertEqual(alac_tags["duration_sec"], 2)
            self.assertEqual(alac_tags["duration"], "0:02")
            self.assertEqual(alac_tags["title"], "Test Sine Wave")
            self.assertEqual(alac_tags["artist"], "SoundStash Test Artist")
            self.assertEqual(alac_tags["album"], "Ripper Validation Suite")
            self.assertEqual(alac_tags["year"], "2026")
            self.assertEqual(alac_tags["genre"], "Electronic")

            # Verify album report aggregation and JSON persistence
            album_report = build_album_rip_report(
                [r1, r2],
                discid="49HHV7Eb8UKF3aQiNmu1GR8vKTY-",
                audio_format="alac",
                rip_mode="standard",
            )
            report_path = write_rip_report(album_report, tmp_dir / ".cd_rip_report.json")
            with open(report_path, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            self.assertEqual(loaded["status"], "perfect")
            self.assertEqual(loaded["sectors_total"], 300)
            self.assertEqual(len(loaded["tracks"]), 2)

    def test_adaptive_block_downshift_on_restrictive_usb_bridge(self) -> None:
        class RestrictiveUsbTransport(FakeCdDriveTransport):
            def __init__(self, sectors: list[bytes]) -> None:
                super().__init__(sectors)
                self.seen_counts: list[int] = []

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                self.seen_counts.append(count)
                if count > 8:
                    raise CdDriveError("Simulated USB bridge CRC on >8 sectors", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        transport = RestrictiveUsbTransport(self.sine_sectors[:64])
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN)

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "usb_downshift.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=1,
                start_lba=0,
                end_lba=64,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="standard",
            )
            self.assertEqual(report.sectors_total, 64)
            self.assertEqual(report.sectors_unreadable, 0)
            # After 2 failures at 16 sectors, extractor must downshift to 8 sectors
            self.assertIn(8, transport.seen_counts)
            self.assertEqual(transport.seen_counts.count(16), 2)

    def test_cdrom_set_speed_struct_and_kbps_math(self) -> None:
        import ctypes

        self.assertEqual(ctypes.sizeof(CDROM_SET_SPEED), 12)
        self.assertEqual(IOCTL_CDROM_SET_SPEED, 0x00024060)
        self.assertEqual(speed_x_to_kbps(None), CDROM_MAX_SPEED_KBPS)
        self.assertEqual(speed_x_to_kbps(0), CDROM_MAX_SPEED_KBPS)
        self.assertEqual(speed_x_to_kbps(8), 1411)
        self.assertEqual(speed_x_to_kbps(4), 706)
        self.assertEqual(speed_x_to_kbps(16), 2822)

    def test_read_timeouts_continue_with_live_progress_and_unreadable_masking(self) -> None:
        class FlakyTimeoutTransport(FakeCdDriveTransport):
            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                # Sectors 18 and 19 always time out (simulating outer-rim scratches)
                if lba <= 19 and (lba + count) > 18:
                    raise CdReadTimeoutError(f"Simulated USB timeout at LBA {lba}")
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        transport = FlakyTimeoutTransport(self.sine_sectors[:32])
        extractor = CdSectorExtractor(transport, ffmpeg_path=FFMPEG_BIN, read_timeout_ms=1000)
        progress_events: list[tuple[int, int, int, int, int]] = []

        def _cb(done: int, total: int, clean: int, corr: int, unr: int) -> None:
            progress_events.append((done, total, clean, corr, unr))

        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "scratched_end.wav"
            report = extractor.extract_track(
                handle=1,
                track_number=14,
                start_lba=0,
                end_lba=32,
                output_path=out_wav,
                audio_format="wav",
                rip_mode="standard",
                progress_cb=_cb,
            )
            self.assertEqual(report.status, "degraded")
            self.assertEqual(report.sectors_unreadable, 2)
            self.assertEqual(report.sectors_total, 32)
            self.assertGreater(len(progress_events), 2)
            self.assertTrue(any(ev[2] > 0 for ev in progress_events))
            self.assertEqual(progress_events[-1][4], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
