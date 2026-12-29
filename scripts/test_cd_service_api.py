"""End-to-end service & API tests for SoundStash CD Ripper Lot 3.

Verifies:
- Complete loopback API workflow with FakeCdDriveTransport:
  drives -> inspect -> rip/start -> temp_downloads promotion -> GET /api/albums
  with is_cd_rip=True & cd_rip_report -> GET /api/cd/rip/report (and 403 confinement).
- Multi-CD layout (CD 1/ + CD 2/) and preservation of disc number N/M + per-disc
  track numbering through uniformize_album().
- Mid-rip cancellation via POST /api/cd/rip/cancel with 0 residual staging files.
- Multi-source NSIS lock persistence when download + cd_rip overlap.
- Read-only verification that remote_app returns 404 on /api/cd/drives.
- Windows path sanitization (illegal chars, DOS reserved names, <= 240 chars)
  and MusicBrainz offline resilience.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

import httpx
import numpy as np
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.app import app
from backend.cd_ripper_pkg.discid_toc import LEADOUT_TRACK_NUMBER, lba_to_msf
from backend.cd_ripper_pkg.extractor import FRAMES_PER_SECTOR_STEREO, SECTOR_PCM_BYTES
from backend.cd_ripper_pkg.metadata_mb import lookup_discid_musicbrainz
from backend.cd_ripper_pkg.service import (
    build_safe_track_path,
    cd_ripper_manager,
    sanitize_windows_component,
)
from backend.cd_ripper_pkg.win32_ioctl import (
    TRACK_MODE_CDDA,
    CdReadCancelledError,
    DriveInfo,
    FullToc,
    RawToc,
    RawTocTrack,
)
from backend.config import TEMP_DOWNLOAD_DIR
from backend.downloader import _get_download_lock_paths, set_download_lock_state
from backend.remote_control import remote_control_service
from backend.tagger_pkg.album_info import get_album_info
from backend.tagger_pkg.uniformize import uniformize_album


def _make_sine_sectors(count: int, freq: float = 440.0) -> list[bytes]:
    total_frames = count * FRAMES_PER_SECTOR_STEREO
    t = np.arange(total_frames, dtype=np.float64) / 44100.0
    left = np.rint(12000.0 * np.sin(2.0 * np.pi * freq * t)).astype(np.int16)
    right = np.rint(12000.0 * np.cos(2.0 * np.pi * freq * t)).astype(np.int16)
    raw = np.stack([left, right], axis=1).tobytes()
    return [raw[i * SECTOR_PCM_BYTES : (i + 1) * SECTOR_PCM_BYTES] for i in range(count)]


def _make_toc_for_tracks(sectors_per_track: list[int]) -> RawToc:
    tracks: list[RawTocTrack] = []
    cur_frame = 150
    for idx, length in enumerate(sectors_per_track, start=1):
        m, s, f = lba_to_msf(cur_frame - 150)
        tracks.append(RawTocTrack(idx, control=0x00, adr=1, minutes=m, seconds=s, frames=f))
        cur_frame += length
    m, s, f = lba_to_msf(cur_frame - 150)
    tracks.append(
        RawTocTrack(LEADOUT_TRACK_NUMBER, control=0x00, adr=1, minutes=m, seconds=s, frames=f)
    )
    return RawToc(first_track=1, last_track=len(sectors_per_track), tracks=tuple(tracks))


class FakeCdDriveTransport:
    """Fake optical transport for API and service integration tests."""

    def __init__(
        self,
        sectors_per_track: list[int],
        delay_per_call_sec: float = 0.0,
    ) -> None:
        self._toc = _make_toc_for_tracks(sectors_per_track)
        total = sum(sectors_per_track)
        self._sectors = _make_sine_sectors(total, freq=440.0)
        self._delay = delay_per_call_sec
        self.ejected = False
        self.speed_calls: list[int | None] = []

    def set_drive_speed(self, handle: Any, speed_x: int | None = None, timeout_ms: int = 3000) -> bool:
        self.speed_calls.append(speed_x)
        return True

    def list_drives(self) -> list[DriveInfo]:
        return [DriveInfo(letter="Z:", device_path="\\\\.\\Z:", root_path="Z:\\")]

    def open_drive(self, drive_letter: str) -> Any:
        return 1

    def close_drive(self, handle: Any) -> None:
        return None

    def check_media(self, handle: Any) -> bool:
        return True

    def eject(self, handle: Any) -> None:
        self.ejected = True

    def read_toc(self, handle: Any) -> RawToc:
        return self._toc

    def read_full_toc(self, handle: Any) -> FullToc:
        return FullToc(first_session=1, last_session=1, entries=())

    def read_cdtext(self, handle: Any) -> bytes:
        return b""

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
        if self._delay > 0:
            time.sleep(self._delay)
            if cancel_event is not None and cancel_event.is_set():
                raise CdReadCancelledError("Cancelled during slow read")
        out = bytearray()
        for off in range(count):
            idx = lba + off
            if 0 <= idx < len(self._sectors):
                out.extend(self._sectors[idx])
            else:
                out.extend(bytes(SECTOR_PCM_BYTES))
        return bytes(out)


def _wait_for_rip_done(client: TestClient, drive_letter: str = "Z:", timeout: float = 25.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        resp = client.get("/api/cd/rip/status", params={"drive_letter": drive_letter})
        data = resp.json()
        if not data.get("active") and data.get("job"):
            return data["job"]
        time.sleep(0.1)
    raise TimeoutError(f"CD rip on {drive_letter} did not finish within {timeout}s")


class TestCdServiceAndApi(unittest.TestCase):
    """Integration tests for Lot 3 CD Ripper service, API, lock, and Multi-CD."""

    def setUp(self) -> None:
        self._orig_transport = cd_ripper_manager.transport
        self._orig_custom_temp = cd_ripper_manager._custom_temp_dir
        self._created_dirs: list[Path] = []
        self.client = TestClient(app)

    def tearDown(self) -> None:
        cd_ripper_manager.cancel(wait_timeout=3.0)
        cd_ripper_manager.set_transport(self._orig_transport)
        cd_ripper_manager._custom_temp_dir = self._orig_custom_temp
        set_download_lock_state(False, force=True)
        for d in self._created_dirs:
            if d.exists():
                shutil.rmtree(d, ignore_errors=True)

    def test_full_inspect_rip_sas_and_report_flow(self) -> None:
        fake = FakeCdDriveTransport([75, 75])
        cd_ripper_manager.set_transport(fake)

        # 1. List drives
        r_drv = self.client.get("/api/cd/drives")
        self.assertEqual(r_drv.status_code, 200)
        drives = r_drv.json()["drives"]
        self.assertEqual(len(drives), 1)
        self.assertEqual(drives[0]["letter"], "Z:")
        self.assertTrue(drives[0]["has_media"])

        # 2. Inspect disc (offline / skip MB network)
        r_ins = self.client.get("/api/cd/inspect", params={"drive_letter": "Z:", "lookup_mb": "false"})
        self.assertEqual(r_ins.status_code, 200)
        ins = r_ins.json()
        self.assertTrue(ins["has_media"])
        self.assertEqual(ins["disc_type"], "audio_cd")
        self.assertEqual(ins["audio_track_count"], 2)
        self.assertIsNotNone(ins["discid"])

        # 3. Start rip into real TEMP_DOWNLOAD_DIR so GET /api/albums sees it
        unique_album = f"UnitTest Rip Album {int(time.time() * 1000)}"
        r_start = self.client.post(
            "/api/cd/rip/start",
            json={
                "drive_letter": "Z:",
                "audio_format": "aac_256",
                "rip_mode": "standard",
                "artist": "Test Artist CD",
                "album": unique_album,
                "year": "2026",
                "genre": "Rock",
                "eject_when_done": True,
                "tracks": [
                    {"number": 1, "title": "First: Track? / CON"},
                    {"number": 2, "title": "Second Track"},
                ],
            },
        )
        self.assertEqual(r_start.status_code, 200)
        self.assertTrue(r_start.json()["success"])

        job = _wait_for_rip_done(self.client, "Z:")
        self.assertEqual(job["state"], "completed", msg=f"Rip failed: {job}")
        self.assertTrue(fake.ejected)

        album_dir = Path(job["output_album_dir"])
        self._created_dirs.append(album_dir)
        self.assertTrue(album_dir.is_dir())
        self.assertTrue((album_dir / ".album_meta.json").is_file())
        self.assertTrue((album_dir / ".cd_rip_report.json").is_file())

        # 4. Verify GET /api/albums exposes is_cd_rip=True and cd_rip_report
        r_albs = self.client.get("/api/albums")
        self.assertEqual(r_albs.status_code, 200)
        payload = r_albs.json()
        albums = payload["temp_albums"] if isinstance(payload, dict) else payload
        matched = [a for a in albums if Path(a["path"]).resolve() == album_dir.resolve()]
        self.assertEqual(len(matched), 1)
        entry = matched[0]
        self.assertTrue(entry["is_cd_rip"])
        self.assertIsNotNone(entry["cd_rip_report"])
        self.assertEqual(entry["cd_rip_report"]["status"], "perfect")
        self.assertEqual(entry["cd_rip_report"]["audio_format"], "aac_256")
        self.assertEqual(entry["cd_rip_report"]["tracks_count"], 2)

        # 5. Verify GET /api/cd/rip/report returns full report and enforces path confinement
        r_rep = self.client.get("/api/cd/rip/report", params={"album_dir": str(album_dir)})
        self.assertEqual(r_rep.status_code, 200)
        self.assertTrue(r_rep.json()["found"])
        self.assertEqual(r_rep.json()["report"]["status"], "perfect")

        r_bad = self.client.get("/api/cd/rip/report", params={"album_dir": "C:\\Windows\\System32"})
        self.assertEqual(r_bad.status_code, 403)

    def test_multi_cd_and_uniformize_preserves_disc_numbers(self) -> None:
        fake = FakeCdDriveTransport([75, 75])
        cd_ripper_manager.set_transport(fake)

        unique_album = f"MultiCD Test {int(time.time() * 1000)}"
        # Rip CD 1/2
        r1 = self.client.post(
            "/api/cd/rip/start",
            json={
                "drive_letter": "Z:",
                "audio_format": "flac",
                "rip_mode": "standard",
                "artist": "Multi Artist",
                "album": unique_album,
                "year": "2025",
                "disc_number": 1,
                "total_discs": 2,
                "tracks": [
                    {"number": 1, "title": "Disc1 Track1"},
                    {"number": 2, "title": "Disc1 Track2"},
                ],
            },
        )
        self.assertEqual(r1.status_code, 200)
        job1 = _wait_for_rip_done(self.client, "Z:")
        self.assertEqual(job1["state"], "completed", msg=f"CD1 failed: {job1}")
        album_dir = Path(job1["output_album_dir"])
        self._created_dirs.append(album_dir)

        # Rip CD 2/2 into the same album folder
        r2 = self.client.post(
            "/api/cd/rip/start",
            json={
                "drive_letter": "Z:",
                "audio_format": "flac",
                "rip_mode": "standard",
                "artist": "Multi Artist",
                "album": unique_album,
                "year": "2025",
                "disc_number": 2,
                "total_discs": 2,
                "tracks": [
                    {"number": 1, "title": "Disc2 Track1"},
                    {"number": 2, "title": "Disc2 Track2"},
                ],
            },
        )
        self.assertEqual(r2.status_code, 200)
        job2 = _wait_for_rip_done(self.client, "Z:")
        self.assertEqual(job2["state"], "completed", msg=f"CD2 failed: {job2}")

        self.assertTrue((album_dir / "CD 1").is_dir())
        self.assertTrue((album_dir / "CD 2").is_dir())

        # Run uniformize_album and verify disc numbers 1/2 & 2/2 are preserved on disk
        uni_res = uniformize_album(
            album_dir,
            custom_year="2025",
            custom_genre="Rock",
            rename_files=False,
        )
        self.assertTrue(uni_res.get("success"), msg=f"uniformize failed: {uni_res}")

        ffprobe_bin = REPO_ROOT / "bin" / "ffprobe.exe"

        def _probe_tags(fp: Path) -> dict[str, str]:
            res = subprocess.run(
                [str(ffprobe_bin), "-v", "error", "-show_entries", "format_tags", "-of", "json", str(fp)],
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            )
            tags = (json.loads(res.stdout).get("format") or {}).get("tags") or {}
            return {k.lower(): str(v) for k, v in tags.items()}

        cd1_files = sorted((album_dir / "CD 1").glob("*.flac"))
        cd2_files = sorted((album_dir / "CD 2").glob("*.flac"))
        self.assertEqual(len(cd1_files), 2)
        self.assertEqual(len(cd2_files), 2)

        for idx, fp in enumerate(cd1_files, start=1):
            tags = _probe_tags(fp)
            disc_val = tags.get("disc", "") or tags.get("discnumber", "")
            disc_tot = tags.get("disctotal", "") or tags.get("totaldiscs", "")
            self.assertTrue(
                disc_val == "1/2" or (disc_val == "1" and disc_tot == "2"),
                msg=f"CD1 disc tags unexpected on {fp.name}: {tags}",
            )
            trk_val = tags.get("track", "") or tags.get("tracknumber", "")
            self.assertIn(f"{idx:02d}", trk_val.zfill(2))

        for idx, fp in enumerate(cd2_files, start=1):
            tags = _probe_tags(fp)
            disc_val = tags.get("disc", "") or tags.get("discnumber", "")
            disc_tot = tags.get("disctotal", "") or tags.get("totaldiscs", "")
            self.assertTrue(
                disc_val == "2/2" or (disc_val == "2" and disc_tot == "2"),
                msg=f"CD2 disc tags unexpected on {fp.name}: {tags}",
            )
            trk_val = tags.get("track", "") or tags.get("tracknumber", "")
            self.assertIn(f"{idx:02d}", trk_val.zfill(2))

    def test_mid_rip_cancellation_leaves_zero_residual_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            cd_ripper_manager._custom_temp_dir = tmp_root
            fake = FakeCdDriveTransport([200, 200], delay_per_call_sec=0.08)
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Cancel Artist",
                    "album": "Cancel Album",
                },
            )
            self.assertEqual(r_start.status_code, 200)
            task_id = r_start.json()["task_id"]

            time.sleep(0.15)
            # Check busy-status reports is_cd_ripping=True while active
            r_busy = self.client.get("/api/system/busy-status")
            self.assertEqual(r_busy.status_code, 200)
            self.assertIn("is_cd_ripping", r_busy.json())

            r_cancel = self.client.post("/api/cd/rip/cancel", params={"drive_letter": "Z:"})
            self.assertEqual(r_cancel.status_code, 200)

            job = _wait_for_rip_done(self.client, "Z:")
            self.assertEqual(job["state"], "cancelled")

            staging_dir = tmp_root / ".downloading" / f"cdrip_{task_id}"
            self.assertFalse(staging_dir.exists())
            promoted = [p for p in tmp_root.iterdir() if p.name != ".downloading"]
            self.assertEqual(promoted, [])

    def test_nsis_lock_maintained_with_concurrent_download_and_cd_rip(self) -> None:
        lock_paths = _get_download_lock_paths()
        self.assertGreaterEqual(len(lock_paths), 1)
        set_download_lock_state(False, force=True)

        set_download_lock_state(True, "DL task", source="download")
        set_download_lock_state(True, "CD rip task", source="cd_rip")
        self.assertTrue(all(p.exists() for p in lock_paths))

        # Stopping download alone must NOT remove lock while cd_rip is still active
        set_download_lock_state(False, source="download")
        self.assertTrue(all(p.exists() for p in lock_paths))

        # Stopping cd_rip removes lock once all sources are inactive
        set_download_lock_state(False, source="cd_rip")
        self.assertTrue(all(not p.exists() for p in lock_paths))

    def test_remote_app_returns_404_on_cd_drives(self) -> None:
        remote_client = TestClient(remote_control_service._app)
        resp = remote_client.get("/api/cd/drives")
        self.assertEqual(resp.status_code, 404)

    def test_windows_path_sanitization_and_length_cap(self) -> None:
        self.assertEqual(sanitize_windows_component("CON"), "_CON")
        self.assertEqual(sanitize_windows_component("aux.txt"), "_aux.txt")
        self.assertEqual(sanitize_windows_component('A<b>C:D"E/F\\G|H?I*J'), "A_b_C_D_E_F_G_H_I_J")

        with tempfile.TemporaryDirectory() as tmp:
            long_title = "Very Long Track Title " * 20
            p = build_safe_track_path(Path(tmp), 1, long_title, ".m4a")
            self.assertLessEqual(len(str(p.resolve())), 240)
            self.assertTrue(p.name.startswith("01 "))
            self.assertTrue(p.name.endswith(".m4a"))

    def test_musicbrainz_offline_fallback(self) -> None:
        def _failing_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("Simulated offline network")

        async def _run() -> dict[str, Any]:
            transport = httpx.MockTransport(_failing_handler)
            async with httpx.AsyncClient(transport=transport) as client:
                return await lookup_discid_musicbrainz(
                    disc_id="49HHV7Eb8UKF3aQiNmu1GR8vKTY-",
                    toc_string="1 6 95462 150 15363 32314 46592 63414 80489",
                    http_client=client,
                )

        res = asyncio.run(_run())
        self.assertFalse(res["found"])
        self.assertTrue(res["offline"])
        self.assertEqual(res["releases"], [])

    def test_multi_artist_genre_live_counters_speed_and_hd_flac(self) -> None:
        from unittest.mock import patch

        fake = FakeCdDriveTransport([75, 75])
        cd_ripper_manager.set_transport(fake)

        ws_progress_events: list[dict[str, Any]] = []
        orig_dispatch = None

        def _capture_ws(payload: dict[str, Any], label: str) -> None:
            if payload.get("type") == "cd_rip_progress":
                ws_progress_events.append(dict(payload))

        unique_album = f"HIStory MultiArtist {int(time.time() * 1000)}"
        with patch("backend.cd_ripper_pkg.service._dispatch_ws_payload", side_effect=_capture_ws):
            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "flac",
                    "rip_mode": "standard",
                    "read_speed": 8,
                    "artist": "Michael Jackson",
                    "album": unique_album,
                    "year": "1995",
                    "genre": "Pop",
                    "tracks": [
                        {"number": 1, "title": "Scream", "artist": "Michael Jackson"},
                        {"number": 2, "title": "Can You Feel It", "artist": "Michael Jackson & The Jacksons"},
                    ],
                },
            )
            self.assertEqual(r_start.status_code, 200)
            job = _wait_for_rip_done(self.client, "Z:")

        self.assertEqual(job["state"], "completed", msg=f"Rip failed: {job}")
        album_dir = Path(job["output_album_dir"])
        self._created_dirs.append(album_dir)

        # Speed cap 8x applied at start and restored to None (max) in finally
        self.assertEqual(fake.speed_calls, [8, None])

        # Live WS progress counters must report sectors_clean > 0 during extraction
        self.assertTrue(
            any(int(ev.get("sectors_clean") or 0) > 0 for ev in ws_progress_events),
            msg=f"No live sectors_clean > 0 in WS events: {ws_progress_events}",
        )

        # Verify .album_meta.json preserves unified album_artist, per-track multi-artist, and genre
        with open(album_dir / ".album_meta.json", "r", encoding="utf-8") as mf:
            meta = json.load(mf)
        self.assertEqual(meta["album_artist"], "Michael Jackson")
        self.assertEqual(meta["genre"], "Pop")
        self.assertEqual(meta["tracks"][1]["artist"], "Michael Jackson & The Jacksons")

        # Verify GET /api/albums exposes is_flac=True for FLAC album
        r_albs = self.client.get("/api/albums")
        self.assertEqual(r_albs.status_code, 200)
        albums = r_albs.json()["temp_albums"]
        matched = [a for a in albums if Path(a["path"]).resolve() == album_dir.resolve()]
        self.assertEqual(len(matched), 1)
        self.assertTrue(matched[0]["is_flac"])

    def test_cancel_during_slow_read_returns_immediately(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake = FakeCdDriveTransport([160], delay_per_call_sec=0.15)
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Slow Artist",
                    "album": "Slow Album",
                },
            )
            self.assertEqual(r_start.status_code, 200)
            time.sleep(0.1)

            t0 = time.monotonic()
            r_cancel = self.client.post("/api/cd/rip/cancel", params={"drive_letter": "Z:"})
            elapsed = time.monotonic() - t0
            self.assertEqual(r_cancel.status_code, 200)
            self.assertLess(elapsed, 0.5)

            job = _wait_for_rip_done(self.client, "Z:", timeout=10.0)
            self.assertEqual(job["state"], "cancelled")

    def test_cd_preview_wav_streaming_and_conflict_during_rip(self) -> None:
        import struct

        fake = FakeCdDriveTransport([40, 40])
        cd_ripper_manager.set_transport(fake)

        r_prev = self.client.get("/api/cd/preview", params={"drive": "Z:", "track": 1, "duration": 5})
        self.assertEqual(r_prev.status_code, 200)
        self.assertIn("audio/wav", r_prev.headers.get("content-type", ""))
        raw = r_prev.content
        self.assertGreaterEqual(len(raw), 44 + 40 * 2352)
        self.assertEqual(raw[:4], b"RIFF")
        self.assertEqual(raw[8:12], b"WAVE")
        self.assertEqual(raw[12:16], b"fmt ")
        audio_fmt, channels, sample_rate, _, _, bits = struct.unpack_from("<HHIIHH", raw, 20)
        self.assertEqual((audio_fmt, channels, sample_rate, bits), (1, 2, 44100, 16))
        self.assertEqual(raw[36:40], b"data")
        data_sz = struct.unpack_from("<I", raw, 40)[0]
        self.assertEqual(data_sz, 40 * 2352)
        self.assertTrue(any(b != 0 for b in raw[44 : 44 + 256]))

        # Conflict 409 when a rip is active
        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            slow_fake = FakeCdDriveTransport([160], delay_per_call_sec=0.12)
            cd_ripper_manager.set_transport(slow_fake)
            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Preview Block",
                    "album": "Active Rip",
                },
            )
            self.assertEqual(r_start.status_code, 200)
            time.sleep(0.08)
            r_conflict = self.client.get("/api/cd/preview", params={"drive": "Z:", "track": 1, "duration": 5})
            self.assertEqual(r_conflict.status_code, 409)
            self.client.post("/api/cd/rip/cancel", params={"drive_letter": "Z:"})
            _wait_for_rip_done(self.client, "Z:", timeout=10.0)

    def test_multidisc_indexing_and_strict_sort_order(self) -> None:
        from backend.cd_ripper_pkg.service import build_wav_header
        from backend.library_indexer import LibraryIndexer

        wav_bytes = build_wav_header(44100 * 4) + (b"\x01\x02\x03\x04" * 44100)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            alb_dir = root / "lib" / "Pink Floyd" / "The Wall"
            (alb_dir / "CD 1").mkdir(parents=True)
            (alb_dir / "CD 2").mkdir(parents=True)
            for rel in (
                "CD 2/02 Run Like Hell.wav",
                "CD 1/03 Another Brick.wav",
                "CD 2/01 Hey You.wav",
                "CD 1/01 In The Flesh.wav",
                "CD 1/02 The Thin Ice.wav",
            ):
                with open(alb_dir / rel, "wb") as fh:
                    fh.write(wav_bytes)

            idx = LibraryIndexer(cache_file=root / "cache.json", db_path=root / "test.db")
            try:
                res = idx.scan(force=True, custom_dir=str(root / "lib"), save_cache=True)
                self.assertEqual(res["status"], "success")
                self.assertEqual(len(idx.albums), 1)
                tracks = idx.albums[0].tracks
                order = [(t.disc_number, t.track_number) for t in tracks]
                self.assertEqual(order, [(1, 1), (1, 2), (1, 3), (2, 1), (2, 2)])
                self.assertTrue(all(t.disc_total == 2 for t in tracks))

                # Reload from SQLite and verify exact sort order & disc_number/disc_total persistence
                db_tracks = idx._db.get_all_tracks()
                db_order = [(t["disc_number"], t["track_number"]) for t in db_tracks]
                self.assertEqual(db_order, [(1, 1), (1, 2), (1, 3), (2, 1), (2, 2)])
                self.assertTrue(all(t["disc_total"] == 2 for t in db_tracks))
            finally:
                idx.close_db()

    def test_multidisc_editor_mono_to_multi_and_back(self) -> None:
        from backend.cd_ripper_pkg.service import build_wav_header
        from backend.tagger_pkg.album_info import get_album_info
        from backend.tagger_pkg.uniformize import uniformize_album

        wav_bytes = build_wav_header(44100 * 4) + (b"\x10\x20\x30\x40" * 44100)
        with tempfile.TemporaryDirectory() as tmp:
            alb_dir = Path(tmp) / "Test Artist - Test Mono Album"
            alb_dir.mkdir(parents=True)
            for fname in ("01 First.wav", "02 Second.wav", "03 Third.wav"):
                with open(alb_dir / fname, "wb") as fh:
                    fh.write(wav_bytes)
            with open(alb_dir / "01 First.lrc", "w", encoding="utf-8") as lf:
                lf.write("[00:01.00]Hello\n")

            # Mono -> Multi (2 discs, track 3 becomes Disc 2 Track 01 without collision)
            res_multi = uniformize_album(
                album_dir=alb_dir,
                custom_album="Test Mono Album",
                custom_artist="Test Artist",
                custom_tracks=[
                    {"filepath": str(alb_dir / "01 First.wav"), "filename": "01 First.wav", "title": "First", "artist": "Test Artist", "track_number": 1, "disc_number": 1},
                    {"filepath": str(alb_dir / "02 Second.wav"), "filename": "02 Second.wav", "title": "Second", "artist": "Test Artist", "track_number": 2, "disc_number": 1},
                    {"filepath": str(alb_dir / "03 Third.wav"), "filename": "03 Third.wav", "title": "Third", "artist": "Test Artist", "track_number": 1, "disc_number": 2},
                ],
                manual_edit=True,
                multi_disc=True,
            )
            self.assertTrue(res_multi["success"], msg=res_multi)
            new_dir = Path(res_multi["album_dir"])
            self.assertTrue((new_dir / "CD 1" / "01 First.wav").is_file())
            self.assertTrue((new_dir / "CD 1" / "01 First.lrc").is_file())
            self.assertTrue((new_dir / "CD 1" / "02 Second.wav").is_file())
            self.assertTrue((new_dir / "CD 2" / "01 Third.wav").is_file())

            info_multi = get_album_info(new_dir)
            self.assertTrue(info_multi["is_multi_disc"])
            self.assertEqual([t["disc_number"] for t in info_multi["tracks"]], [1, 1, 2])

            # Multi -> Mono (tracks + .lrc move back to root, empty CD 1 / CD 2 deleted)
            res_mono = uniformize_album(
                album_dir=new_dir,
                custom_album="Test Mono Album",
                custom_artist="Test Artist",
                custom_tracks=[
                    {"filepath": str(new_dir / "CD 1" / "01 First.wav"), "filename": "01 First.wav", "title": "First", "artist": "Test Artist", "track_number": 1, "disc_number": 1},
                    {"filepath": str(new_dir / "CD 1" / "02 Second.wav"), "filename": "02 Second.wav", "title": "Second", "artist": "Test Artist", "track_number": 2, "disc_number": 1},
                    {"filepath": str(new_dir / "CD 2" / "01 Third.wav"), "filename": "01 Third.wav", "title": "Third", "artist": "Test Artist", "track_number": 3, "disc_number": 1},
                ],
                manual_edit=True,
                multi_disc=False,
            )
            self.assertTrue(res_mono["success"], msg=res_mono)
            mono_dir = Path(res_mono["album_dir"])
            self.assertTrue((mono_dir / "01 First.wav").is_file())
            self.assertTrue((mono_dir / "01 First.lrc").is_file())
            self.assertTrue((mono_dir / "02 Second.wav").is_file())
            self.assertTrue((mono_dir / "03 Third.wav").is_file())
            self.assertFalse((mono_dir / "CD 1").exists())
            self.assertFalse((mono_dir / "CD 2").exists())

    def test_usb_exporter_multidisc_cd_subfolders_and_mono_unchanged(self) -> None:
        from backend.exporter import compute_audio_target_path

        dest = Path("X:/USB")
        item_d1 = {
            "source_path": "C:/Lib/Artist/Double/CD 1/01 Intro.flac",
            "item_type": "track",
            "title": "Intro",
            "artist": "Artist",
            "album": "Double",
            "track_num": 1,
            "disc_number": 1,
            "is_multi_disc": True,
        }
        item_d2 = {
            "source_path": "C:/Lib/Artist/Double/CD 2/01 Intro.flac",
            "item_type": "track",
            "title": "Intro",
            "artist": "Artist",
            "album": "Double",
            "track_num": 1,
            "disc_number": 2,
            "is_multi_disc": True,
        }
        item_mono = {
            "source_path": "C:/Lib/Artist/SingleLP/01 Solo.flac",
            "item_type": "track",
            "title": "Solo",
            "artist": "Artist",
            "album": "SingleLP",
            "track_num": 1,
            "disc_number": 1,
            "is_multi_disc": False,
        }

        f1, s1 = compute_audio_target_path(dest, item_d1, 1, 2, "artist_album_track", False)
        f2, s2 = compute_audio_target_path(dest, item_d2, 2, 2, "artist_album_track", False)
        fm, sm = compute_audio_target_path(dest, item_mono, 1, 2, "artist_album_track", False)
        self.assertEqual(f1.name, "CD 1")
        self.assertEqual(f2.name, "CD 2")
        self.assertEqual(s1, "01 - Intro")
        self.assertEqual(s2, "01 - Intro")
        self.assertNotEqual(f1 / s1, f2 / s2)
        self.assertEqual(fm.name, "SingleLP")
        self.assertNotEqual(fm.name, "CD 1")
        self.assertEqual(sm, "01 - Solo")

        # Flat mode prefixes disc number to prevent collision
        _, flat1 = compute_audio_target_path(dest, item_d1, 1, 2, "flat", False)
        _, flat2 = compute_audio_target_path(dest, item_d2, 2, 2, "flat", False)
        self.assertIn("1-01", flat1)
        self.assertIn("2-01", flat2)
        self.assertNotEqual(flat1, flat2)

    def test_audio_cover_endpoint_climbs_from_cd_subfolder(self) -> None:
        from PIL import Image
        from backend.config import config as app_config

        base_temp = Path(app_config.temp_download_dir)
        alb_dir = base_temp / f"_test_cover_cd_{int(time.time() * 1000)}"
        disc_dir = alb_dir / "CD 1"
        disc_dir.mkdir(parents=True, exist_ok=True)
        self._created_dirs.append(alb_dir)

        img = Image.new("RGB", (64, 64), color=(120, 40, 200))
        img.save(alb_dir / "cover.jpg", format="JPEG")
        dummy_track = disc_dir / "01 Opening.flac"
        with open(dummy_track, "wb") as fh:
            fh.write(b"fLaC" + b"\x00" * 64)

        r_cov = self.client.get("/api/audio/cover", params={"path": str(dummy_track)})
        self.assertEqual(r_cov.status_code, 200)
        self.assertEqual(r_cov.headers.get("content-type"), "image/jpeg")
        self.assertGreater(len(r_cov.content), 100)

    def test_cd2_finalization_under_winerror5_delivers_and_ejects(self) -> None:
        from unittest.mock import patch

        unique_album = f"WinError5 Double {int(time.time() * 1000)}"
        fake1 = FakeCdDriveTransport([40])
        cd_ripper_manager.set_transport(fake1)
        r1 = self.client.post(
            "/api/cd/rip/start",
            json={
                "drive_letter": "Z:",
                "audio_format": "wav",
                "rip_mode": "standard",
                "artist": "Lock Test",
                "album": unique_album,
                "disc_number": 1,
                "total_discs": 2,
                "tracks": [{"number": 1, "title": "Disc1 Track"}],
            },
        )
        self.assertEqual(r1.status_code, 200)
        j1 = _wait_for_rip_done(self.client, "Z:")
        self.assertEqual(j1["state"], "completed")
        alb_dir = Path(j1["output_album_dir"])
        self._created_dirs.append(alb_dir)

        fake2 = FakeCdDriveTransport([40])
        cd_ripper_manager.set_transport(fake2)

        orig_move = shutil.move
        orig_rmtree = shutil.rmtree

        def _locked_move(src: str, dst: str, *args: Any, **kwargs: Any) -> Any:
            if "CD 2" in str(src) or "CD 2" in str(dst):
                err = PermissionError(13, "Access is denied", str(src))
                err.winerror = 5
                raise err
            return orig_move(src, dst, *args, **kwargs)

        def _locked_rmtree(path: Any, *args: Any, **kwargs: Any) -> Any:
            if "cdrip_" in str(path):
                err = PermissionError(13, "Access is denied", str(path))
                err.winerror = 5
                raise err
            return orig_rmtree(path, *args, **kwargs)

        with patch("backend.cd_ripper_pkg.service.shutil.move", side_effect=_locked_move), \
             patch("backend.cd_ripper_pkg.service.shutil.rmtree", side_effect=_locked_rmtree), \
             patch("backend.cd_ripper_pkg.service.time.sleep", return_value=None):
            r2 = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Lock Test",
                    "album": unique_album,
                    "disc_number": 2,
                    "total_discs": 2,
                    "eject_when_done": True,
                    "tracks": [{"number": 1, "title": "Disc2 Track"}],
                },
            )
            self.assertEqual(r2.status_code, 200)
            j2 = _wait_for_rip_done(self.client, "Z:", timeout=20.0)
            # Small yield so post-lock eject runs
            time.sleep(0.15)

        self.assertEqual(j2["state"], "completed", msg=f"CD2 failed under WinError 5: {j2}")
        self.assertEqual(j2["overall_percent"], 100.0)
        self.assertTrue((alb_dir / "CD 2" / "01 Disc2 Track.wav").is_file())
        self.assertTrue(fake2.ejected, msg="Auto-eject was not called after CD2 completion")

        # Cleanup any leftover locked staging folder after patch exits
        dl_root = alb_dir.parent / ".downloading"
        if dl_root.is_dir():
            for d in dl_root.glob("cdrip_*"):
                shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
