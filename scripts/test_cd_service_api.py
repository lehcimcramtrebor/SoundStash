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
    CdDriveError,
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
        self._orig_watchdog_timeout = cd_ripper_manager.watchdog_timeout_sec
        self._orig_watchdog_poll = cd_ripper_manager.watchdog_poll_sec
        self._orig_reinsert_timeout = cd_ripper_manager.reinsert_timeout_sec
        self._orig_reinsert_poll = cd_ripper_manager.reinsert_poll_sec
        self._created_dirs: list[Path] = []
        self.client = TestClient(app)

    def tearDown(self) -> None:
        cd_ripper_manager.cancel(wait_timeout=3.0)
        cd_ripper_manager.set_transport(self._orig_transport)
        cd_ripper_manager._custom_temp_dir = self._orig_custom_temp
        cd_ripper_manager.watchdog_timeout_sec = self._orig_watchdog_timeout
        cd_ripper_manager.watchdog_poll_sec = self._orig_watchdog_poll
        cd_ripper_manager.reinsert_timeout_sec = self._orig_reinsert_timeout
        cd_ripper_manager.reinsert_poll_sec = self._orig_reinsert_poll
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

    def _wait_for_rip_state(
        self,
        expected_states: set[str],
        drive_letter: str = "Z:",
        timeout: float = 15.0,
        min_prompt_id_diff: str | None = None,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            resp = self.client.get("/api/cd/rip/status", params={"drive_letter": drive_letter})
            data = resp.json()
            job = data.get("job")
            if job and job.get("state") in expected_states:
                pid = (job.get("error_prompt") or {}).get("prompt_id")
                if min_prompt_id_diff is None or pid != min_prompt_id_diff:
                    return job
            time.sleep(0.05)
        raise TimeoutError(f"CD rip did not reach {expected_states} within {timeout}s")

    def test_paused_on_error_retry_paranoid_restores_mode_and_speed(self) -> None:
        class RecoverableInParanoidTransport(FakeCdDriveTransport):
            def __init__(self) -> None:
                super().__init__([32, 32])
                self.current_speed: int | None = None
                self.bad_lbas_when_fast = {2, 3, 4, 5, 6, 7}

            def set_drive_speed(self, handle: Any, speed_x: int | None = None, timeout_ms: int = 3000) -> bool:
                self.current_speed = speed_x
                return super().set_drive_speed(handle, speed_x, timeout_ms)

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                # Fails on Track 1 while running at 8x; succeeds once retry_paranoid drops speed to 4x
                if self.current_speed != 4:
                    for off in range(count):
                        if (lba + off) in self.bad_lbas_when_fast:
                            raise CdDriveError(f"CRC at LBA {lba + off}", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake = RecoverableInParanoidTransport()
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "read_speed": 8,
                    "artist": "Recovery Artist",
                    "album": "Paranoid Retry Album",
                    "tracks": [
                        {"number": 1, "title": "Scratched One"},
                        {"number": 2, "title": "Clean Two"},
                    ],
                },
            )
            self.assertEqual(r_start.status_code, 200)

            paused = self._wait_for_rip_state({"paused_on_error"})
            prompt = paused["error_prompt"]
            self.assertIsNotNone(prompt)
            self.assertEqual(prompt["step"], "choose_action")
            self.assertEqual(prompt["reason"], "scratched_sectors")
            self.assertEqual(prompt["track_number"], 1)
            self.assertIn("retry_paranoid", prompt["available_actions"])

            r_dec = self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": prompt["prompt_id"],
                    "action": "retry_paranoid",
                },
            )
            self.assertEqual(r_dec.status_code, 200)

            done = _wait_for_rip_done(self.client, "Z:", timeout=20.0)
            self.assertEqual(done["state"], "completed", msg=done)
            # Speed transitions: 8x start -> 4x paranoid track 1 -> 8x restored track 2 -> None cleanup
            self.assertEqual(fake.speed_calls, [8, 4, 8, None])
            self.assertEqual(done["perfect_count"], 1)
            self.assertEqual(len(done["paranoid_recovered_tracks"]), 1)
            self.assertEqual(done["paranoid_recovered_tracks"][0]["track_number"], 1)
            self.assertEqual(done["warning_tracks"], [])
            self.assertEqual(done["skipped_tracks"], [])

    def test_eject_for_clean_wrong_disc_then_right_disc_resumes(self) -> None:
        class CleanableDiscTransport(FakeCdDriveTransport):
            def __init__(self) -> None:
                super().__init__([32, 32])
                self.orig_toc = self._toc
                self.wrong_toc = _make_toc_for_tracks([50, 50, 50])
                self.disc_state = "dirty"  # dirty | empty | wrong | clean
                self.open_handles: set[int] = set()
                self._next_handle = 1

            def open_drive(self, drive_letter: str) -> Any:
                h = self._next_handle
                self._next_handle += 1
                self.open_handles.add(h)
                return h

            def close_drive(self, handle: Any) -> None:
                self.open_handles.discard(int(handle))

            def check_media(self, handle: Any) -> bool:
                return self.disc_state != "empty"

            def read_toc(self, handle: Any) -> RawToc:
                return self.wrong_toc if self.disc_state == "wrong" else self.orig_toc

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                if self.disc_state == "dirty":
                    for off in range(count):
                        if (lba + off) in {2, 3, 4, 5, 6, 7}:
                            raise CdDriveError(f"Dirty disc CRC at {lba + off}", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            cd_ripper_manager.watchdog_timeout_sec = 0.25
            cd_ripper_manager.watchdog_poll_sec = 0.05
            cd_ripper_manager.reinsert_timeout_sec = 0.12
            cd_ripper_manager.reinsert_poll_sec = 0.03

            fake = CleanableDiscTransport()
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "read_speed": 8,
                    "artist": "Clean Test",
                    "album": "Eject Clean Flow",
                    "tracks": [
                        {"number": 1, "title": "Dirty Track"},
                        {"number": 2, "title": "Second Track"},
                    ],
                },
            )
            self.assertEqual(r_start.status_code, 200)

            paused = self._wait_for_rip_state({"paused_on_error"})
            pid1 = paused["error_prompt"]["prompt_id"]

            # 1. Eject for clean -> handle must be closed, tray ejected, state waiting_for_disc
            r_ej = self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pid1, "action": "eject_for_clean"},
            )
            self.assertEqual(r_ej.status_code, 200)

            waiting = self._wait_for_rip_state({"waiting_for_disc"}, min_prompt_id_diff=pid1)
            self.assertTrue(fake.ejected)
            self.assertEqual(len(fake.open_handles), 0)
            self.assertEqual(waiting["error_prompt"]["step"], "awaiting_reinsert")

            # Verify watchdog stays paused during waiting_for_disc (> watchdog_timeout_sec)
            time.sleep(0.35)
            still_waiting = self.client.get("/api/cd/rip/status", params={"drive_letter": "Z:"}).json()["job"]
            self.assertEqual(still_waiting["state"], "waiting_for_disc")
            pid2 = still_waiting["error_prompt"]["prompt_id"]

            # 2. Empty drive -> stays in waiting_for_disc with reinsert_error
            fake.disc_state = "empty"
            self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pid2, "action": "resume_after_clean"},
            )
            waiting_empty = self._wait_for_rip_state({"waiting_for_disc"}, min_prompt_id_diff=pid2)
            self.assertTrue(waiting_empty["error_prompt"]["reinsert_error"])
            pid3 = waiting_empty["error_prompt"]["prompt_id"]

            # 3. Wrong CD inserted -> stays in waiting_for_disc with reinsert_error
            fake.disc_state = "wrong"
            self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pid3, "action": "resume_after_clean"},
            )
            waiting_wrong = self._wait_for_rip_state({"waiting_for_disc"}, min_prompt_id_diff=pid3)
            self.assertIn("ne correspond pas", waiting_wrong["error_prompt"]["reinsert_error"])
            self.assertEqual(len(fake.open_handles), 0)
            pid4 = waiting_wrong["error_prompt"]["prompt_id"]

            # 4. Right cleaned CD inserted -> resumes in paranoid 4x and completes album cleanly
            fake.disc_state = "clean"
            self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": pid4,
                    "action": "resume_after_clean",
                    "use_paranoid": True,
                },
            )
            done = _wait_for_rip_done(self.client, "Z:", timeout=20.0)
            self.assertEqual(done["state"], "completed", msg=done)
            self.assertEqual(len(fake.open_handles), 0)
            self.assertEqual(len(done["paranoid_recovered_tracks"]), 1)
            self.assertEqual(done["perfect_count"], 1)
            self.assertEqual(fake.speed_calls, [8, 4, 8, None])

    def test_force_mask_skip_track_and_abort_keep_done(self) -> None:
        class TargetedBadLbaTransport(FakeCdDriveTransport):
            def __init__(self, tracks_len: list[int], bad_lbas: set[int]) -> None:
                super().__init__(tracks_len)
                self.bad_lbas = bad_lbas
                self.open_handles: set[int] = set()
                self._h_seq = 1

            def open_drive(self, drive_letter: str) -> Any:
                h = self._h_seq
                self._h_seq += 1
                self.open_handles.add(h)
                return h

            def close_drive(self, handle: Any) -> None:
                self.open_handles.discard(int(handle))

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                for off in range(count):
                    if (lba + off) in self.bad_lbas:
                        raise CdDriveError(f"Bad sector {lba + off}", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        # A. force_mask completes track and records it in warning_tracks
        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake_a = TargetedBadLbaTransport([32], {2, 3, 4, 5, 6, 7})
            cd_ripper_manager.set_transport(fake_a)
            self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Mask Artist",
                    "album": "Force Mask Album",
                    "tracks": [{"number": 1, "title": "Masked Track"}],
                },
            )
            paused = self._wait_for_rip_state({"paused_on_error"})
            self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": paused["error_prompt"]["prompt_id"],
                    "action": "force_mask",
                },
            )
            done_a = _wait_for_rip_done(self.client, "Z:", timeout=15.0)
            self.assertEqual(done_a["state"], "completed")
            self.assertEqual(len(done_a["warning_tracks"]), 1)
            self.assertEqual(done_a["warning_tracks"][0]["sectors_unreadable"], 6)
            self.assertEqual(len(fake_a.open_handles), 0)

        # B. skip_track removes partial and rips remaining track
        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake_b = TargetedBadLbaTransport([32, 32], {2, 3, 4, 5, 6, 7})
            cd_ripper_manager.set_transport(fake_b)
            self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Skip Artist",
                    "album": "Skip Track Album",
                    "tracks": [
                        {"number": 1, "title": "Skip Me"},
                        {"number": 2, "title": "Keep Me"},
                    ],
                },
            )
            paused = self._wait_for_rip_state({"paused_on_error"})
            self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": paused["error_prompt"]["prompt_id"],
                    "action": "skip_track",
                },
            )
            done_b = _wait_for_rip_done(self.client, "Z:", timeout=15.0)
            self.assertEqual(done_b["state"], "completed")
            self.assertEqual(done_b["perfect_count"], 1)
            self.assertEqual(len(done_b["skipped_tracks"]), 1)
            self.assertEqual(done_b["skipped_tracks"][0]["track_number"], 1)
            out_files = sorted(p.name for p in Path(done_b["output_album_dir"]).glob("*.wav"))
            self.assertEqual(out_files, ["02 Keep Me.wav"])

        # C. abort_keep_done keeps Track 1 in Sas, deletes Track 2 partial, frees drive handle
        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake_c = TargetedBadLbaTransport([32, 32], {34, 35, 36, 37, 38, 39})
            cd_ripper_manager.set_transport(fake_c)
            self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Abort Artist",
                    "album": "Abort Keep Album",
                    "tracks": [
                        {"number": 1, "title": "Finished Track"},
                        {"number": 2, "title": "Broken Track"},
                    ],
                },
            )
            paused = self._wait_for_rip_state({"paused_on_error"})
            self.assertEqual(paused["error_prompt"]["track_number"], 2)
            self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": paused["error_prompt"]["prompt_id"],
                    "action": "abort_keep_done",
                },
            )
            done_c = _wait_for_rip_done(self.client, "Z:", timeout=15.0)
            self.assertEqual(done_c["state"], "cancelled")
            self.assertEqual(done_c["perfect_count"], 1)
            self.assertIsNotNone(done_c["output_album_dir"])
            kept_files = sorted(p.name for p in Path(done_c["output_album_dir"]).glob("*.wav"))
            self.assertEqual(kept_files, ["01 Finished Track.wav"])
            self.assertEqual(len(fake_c.open_handles), 0)

    def test_watchdog_anti_freeze_triggers_drive_stalled_pause(self) -> None:
        class StallingDriveTransport(FakeCdDriveTransport):
            def __init__(self) -> None:
                super().__init__([32])
                self.cancel_io_called = False
                self.open_handles: set[int] = set()

            def open_drive(self, drive_letter: str) -> Any:
                self.open_handles.add(7)
                return 7

            def close_drive(self, handle: Any) -> None:
                self.open_handles.discard(int(handle))

            def cancel_pending_io(self, handle: Any) -> None:
                self.cancel_io_called = True

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                # Simulate a stalled optical drive until watchdog cancels pending I/O
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    if cancel_event is not None and cancel_event.is_set():
                        raise CdReadCancelledError("Aborted by watchdog")
                    time.sleep(0.02)
                raise TimeoutError("Stall was never interrupted by watchdog")

        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            cd_ripper_manager.watchdog_timeout_sec = 0.25
            cd_ripper_manager.watchdog_poll_sec = 0.05
            fake = StallingDriveTransport()
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Watchdog Artist",
                    "album": "Stall Test Album",
                    "tracks": [{"number": 1, "title": "Stalling Track"}],
                },
            )
            self.assertEqual(r_start.status_code, 200)

            paused = self._wait_for_rip_state({"paused_on_error"}, timeout=5.0)
            self.assertTrue(fake.cancel_io_called)
            self.assertEqual(paused["error_prompt"]["reason"], "drive_stalled")
            self.assertEqual(paused["error_prompt"]["step"], "choose_action")

            # Cleanly abort via decision endpoint and verify drive handle released
            r_dec = self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": paused["error_prompt"]["prompt_id"],
                    "action": "abort_keep_done",
                },
            )
            self.assertEqual(r_dec.status_code, 200)
            done = _wait_for_rip_done(self.client, "Z:", timeout=10.0)
            self.assertEqual(done["state"], "cancelled")
            self.assertEqual(len(fake.open_handles), 0)

    def test_library_duplicate_check_normalization_and_multidisc(self) -> None:
        from unittest.mock import patch
        from backend.cd_ripper_pkg.service import check_library_duplicates
        from backend.library_indexer import IndexedAlbum, IndexedTrack, normalize_text

        class FakeIndexer:
            def __init__(self, albums: list[IndexedAlbum]) -> None:
                self._albums = albums

            def ensure_tracks_indexed(self) -> None:
                return None

            def get_all_albums(self) -> list[IndexedAlbum]:
                return list(self._albums)

        existing = IndexedAlbum(
            path="C:/Music/Celine Dion/D'eux",
            folder_name="D'eux",
            artist="Céline Dion",
            album="D'eux",
            track_count=2,
            norm_artist=normalize_text("Céline Dion"),
            norm_album=normalize_text("D'eux"),
            source="library",
            is_flac=False,
            tracks=[
                IndexedTrack(
                    title="Pour que tu m'aimes encore",
                    filename="01 Pour que tu m'aimes encore.mp3",
                    rel_path="CD 1/01 Pour que tu m'aimes encore.mp3",
                    bitrate_kbps=320,
                    track_number=1,
                    disc_number=1,
                    disc_total=2,
                ),
                IndexedTrack(
                    title="Le ballet",
                    filename="02 Le ballet.mp3",
                    rel_path="CD 1/02 Le ballet.mp3",
                    bitrate_kbps=320,
                    track_number=2,
                    disc_number=1,
                    disc_total=2,
                ),
            ],
        )
        fake_idx = FakeIndexer([existing])

        # 1. Normalization: case, accents, punctuation, extra spaces, different format (MP3 vs FLAC)
        res_d1 = check_library_duplicates(
            artist="  celine   dion ",
            album="D'EUX!",
            disc_number=1,
            indexer=fake_idx,
        )
        self.assertTrue(res_d1["exists"])
        self.assertTrue(res_d1["same_disc_exists"])
        self.assertEqual(res_d1["recommended_action"], "replace_album")
        self.assertEqual(res_d1["existing_disc_numbers"], [1])
        self.assertEqual(len(res_d1["matches"]), 1)
        self.assertEqual(res_d1["matches"][0]["track_count"], 2)
        self.assertIn("MP3 320 kbps", res_d1["matches"][0]["formats"])

        # 2. Multi-disc: Disc 1 present, user prepares Disc 2 -> same_disc_exists=False, recommended=merge
        res_d2 = check_library_duplicates(
            artist="Celine Dion",
            album="D'eux",
            disc_number=2,
            indexer=fake_idx,
        )
        self.assertTrue(res_d2["exists"])
        self.assertFalse(res_d2["same_disc_exists"])
        self.assertEqual(res_d2["recommended_action"], "merge")
        self.assertEqual(res_d2["matches"][0]["disc_numbers"], [1])

        # 2b. Multi-disc safety: Discs 1 & 2 already present + checking Disc 1 -> recommended_action == 'replace_disc'
        existing_multi = IndexedAlbum(
            path="C:/Music/Pink Floyd/The Wall",
            folder_name="The Wall",
            artist="Pink Floyd",
            album="The Wall",
            track_count=2,
            norm_artist=normalize_text("Pink Floyd"),
            norm_album=normalize_text("The Wall"),
            source="library",
            is_flac=False,
            tracks=[
                IndexedTrack(
                    title="In The Flesh?",
                    filename="01 In The Flesh.mp3",
                    rel_path="CD 1/01 In The Flesh.mp3",
                    bitrate_kbps=320,
                    track_number=1,
                    disc_number=1,
                    disc_total=2,
                ),
                IndexedTrack(
                    title="Hey You",
                    filename="01 Hey You.mp3",
                    rel_path="CD 2/01 Hey You.mp3",
                    bitrate_kbps=320,
                    track_number=1,
                    disc_number=2,
                    disc_total=2,
                ),
            ],
        )
        fake_multi_idx = FakeIndexer([existing_multi])
        res_multi_d1 = check_library_duplicates(
            artist="Pink Floyd",
            album="The Wall",
            disc_number=1,
            indexer=fake_multi_idx,
        )
        self.assertTrue(res_multi_d1["exists"])
        self.assertTrue(res_multi_d1["same_disc_exists"])
        self.assertEqual(res_multi_d1["existing_disc_numbers"], [1, 2])
        self.assertEqual(res_multi_d1["recommended_action"], "replace_disc")

        # 3. Endpoint POST /api/cd/rip/check-library works end-to-end
        with patch("backend.cd_ripper_pkg.service.library_indexer", fake_idx):
            resp = self.client.post(
                "/api/cd/rip/check-library",
                json={"artist": "CELINE DION", "album": "d'eux", "disc_number": 2},
            )
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertTrue(body["exists"])
            self.assertFalse(body["same_disc_exists"])
            self.assertEqual(body["recommended_action"], "merge")

            resp_none = self.client.post(
                "/api/cd/rip/check-library",
                json={"artist": "Unknown Artist XYZ", "album": "No Such Album", "disc_number": 1},
            )
            self.assertEqual(resp_none.status_code, 200)
            self.assertFalse(resp_none.json()["exists"])

    def test_sas_integration_replace_album_replace_disc_merge_and_cancel_safety(self) -> None:
        from unittest.mock import patch
        from backend.cd_ripper_pkg.service import build_wav_header
        from backend.config import config as app_config
        from backend.tagger_pkg.export import export_album

        dummy_audio = build_wav_header(44100 * 4) + (b"\x11\x22\x33\x44" * 44100)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib_dir = root / "library"
            temp_dir = root / "temp_sas"
            lib_dir.mkdir(parents=True)
            temp_dir.mkdir(parents=True)

            orig_lib_dir = app_config.library_dir
            orig_exp_dir = app_config.export_dir
            orig_tmp_dir = app_config.temp_download_dir
            orig_smart = app_config.smart_export
            try:
                app_config.library_dir = str(lib_dir)
                app_config.export_dir = str(lib_dir)
                app_config.temp_download_dir = str(temp_dir)
                app_config.smart_export = False
                cd_ripper_manager._custom_temp_dir = temp_dir

                # --- Case A: replace_album (same destination folder, MP3 -> FLAC) ---
                lib_album_a = lib_dir / "Daft Punk" / "Discovery"
                lib_album_a.mkdir(parents=True)
                old_mp3_1 = lib_album_a / "01 One More Time.mp3"
                old_mp3_2 = lib_album_a / "02 Aerodynamic.mp3"
                old_mp3_1.write_bytes(b"ID3" + b"\x00" * 512)
                old_mp3_2.write_bytes(b"ID3" + b"\x00" * 512)

                sas_album_a = temp_dir / "Daft Punk - Discovery"
                sas_album_a.mkdir(parents=True)
                (sas_album_a / "01 One More Time.flac").write_bytes(b"fLaC" + b"\x01" * 1024)
                (sas_album_a / "02 Aerodynamic.flac").write_bytes(b"fLaC" + b"\x02" * 1024)
                (sas_album_a / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Daft Punk",
                            "album_artist": "Daft Punk",
                            "album": "Discovery",
                            "disc_number": 1,
                            "conflict_strategy": "replace_album",
                            "replace_target": {
                                "artist": "Daft Punk",
                                "album": "Discovery",
                                "disc_number": 1,
                                "album_dirs": [str(lib_album_a)],
                            },
                        }
                    ),
                    encoding="utf-8",
                )

                with patch("backend.tagger_pkg.export.library_indexer.add_or_update_album"), \
                     patch("backend.tagger_pkg.export.library_indexer.remove_album_by_path"):
                    res_a = export_album(
                        album_dir=sas_album_a,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Daft Punk",
                        custom_album="Discovery",
                        skip_uniformize=True,
                    )
                self.assertTrue(res_a["success"], msg=res_a)
                self.assertEqual(res_a["conflict_strategy"], "replace_album")
                self.assertFalse(old_mp3_1.exists())
                self.assertFalse(old_mp3_2.exists())
                self.assertTrue((lib_album_a / "01 One More Time.flac").is_file())
                self.assertTrue((lib_album_a / "02 Aerodynamic.flac").is_file())

                # --- Case B: replace_disc (only CD 1 replaced, CD 2 remains 100% intact) ---
                lib_album_b = lib_dir / "Pink Floyd" / "The Wall"
                (lib_album_b / "CD 1").mkdir(parents=True)
                (lib_album_b / "CD 2").mkdir(parents=True)
                old_cd1 = lib_album_b / "CD 1" / "01 In The Flesh.mp3"
                old_cd2 = lib_album_b / "CD 2" / "01 Hey You.mp3"
                old_cd1.write_bytes(b"ID3" + b"\x00" * 512)
                old_cd2.write_bytes(b"ID3" + b"\x00" * 512)

                sas_album_b = temp_dir / "Pink Floyd - The Wall"
                (sas_album_b / "CD 1").mkdir(parents=True)
                (sas_album_b / "CD 1" / "01 In The Flesh.flac").write_bytes(b"fLaC" + b"\x03" * 1024)
                (sas_album_b / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Pink Floyd",
                            "album_artist": "Pink Floyd",
                            "album": "The Wall",
                            "disc_number": 1,
                            "total_discs": 2,
                            "conflict_strategy": "replace_disc",
                            "replace_target": {
                                "artist": "Pink Floyd",
                                "album": "The Wall",
                                "disc_number": 1,
                                "album_dirs": [str(lib_album_b)],
                            },
                        }
                    ),
                    encoding="utf-8",
                )

                with patch("backend.tagger_pkg.export.library_indexer.add_or_update_album"), \
                     patch("backend.tagger_pkg.export.library_indexer.remove_album_by_path"):
                    res_b = export_album(
                        album_dir=sas_album_b,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Pink Floyd",
                        custom_album="The Wall",
                        skip_uniformize=True,
                    )
                self.assertTrue(res_b["success"], msg=res_b)
                self.assertEqual(res_b["conflict_strategy"], "replace_disc")
                self.assertFalse(old_cd1.exists())
                self.assertTrue((lib_album_b / "CD 1" / "01 In The Flesh.flac").is_file())
                self.assertTrue(old_cd2.is_file(), msg="CD 2 must remain intact during replace_disc(1)")

                # --- Case C: merge (no deletion of existing tracks) + sas-strategy toggle endpoint ---
                lib_album_c = lib_dir / "Air" / "Moon Safari"
                lib_album_c.mkdir(parents=True)
                old_c = lib_album_c / "01 La Femme d'Argent.mp3"
                old_c.write_bytes(b"ID3" + b"\x00" * 512)

                sas_album_c = temp_dir / "Air - Moon Safari"
                sas_album_c.mkdir(parents=True)
                (sas_album_c / "02 Sexy Boy.wav").write_bytes(dummy_audio)
                (sas_album_c / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Air",
                            "album": "Moon Safari",
                            "conflict_strategy": "replace_album",
                            "replace_target": {"album_dirs": [str(lib_album_c)]},
                        }
                    ),
                    encoding="utf-8",
                )

                # User toggles strategy back to 'merge' in the Sas before integrating
                r_tog = self.client.post(
                    "/api/cd/rip/sas-strategy",
                    json={"album_dir": str(sas_album_c), "conflict_strategy": "merge"},
                )
                self.assertEqual(r_tog.status_code, 200)
                self.assertEqual(r_tog.json()["conflict_strategy"], "merge")

                with patch("backend.tagger_pkg.export.library_indexer.add_or_update_album"), \
                     patch("backend.tagger_pkg.export.library_indexer.remove_album_by_path"):
                    res_c = export_album(
                        album_dir=sas_album_c,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Air",
                        custom_album="Moon Safari",
                        skip_uniformize=True,
                    )
                self.assertTrue(res_c["success"], msg=res_c)
                self.assertEqual(res_c["conflict_strategy"], "merge")
                self.assertTrue(old_c.is_file(), msg="Merge strategy must never delete existing tracks")
                self.assertTrue((lib_album_c / "02 Sexy Boy.wav").is_file())

                # --- Case D: Safety — cancelled rip with replace_album NEVER deletes existing library album ---
                lib_album_d = lib_dir / "Safe Artist" / "Safe Album"
                lib_album_d.mkdir(parents=True)
                protected_old = lib_album_d / "01 Original.mp3"
                protected_old.write_bytes(b"ID3" + b"\x99" * 512)

                slow_fake = FakeCdDriveTransport([200], delay_per_call_sec=0.08)
                cd_ripper_manager.set_transport(slow_fake)
                r_start = self.client.post(
                    "/api/cd/rip/start",
                    json={
                        "drive_letter": "Z:",
                        "audio_format": "wav",
                        "rip_mode": "standard",
                        "artist": "Safe Artist",
                        "album": "Safe Album",
                        "conflict_strategy": "replace_album",
                        "replace_target": {
                            "artist": "Safe Artist",
                            "album": "Safe Album",
                            "disc_number": 1,
                            "album_dirs": [str(lib_album_d)],
                        },
                    },
                )
                self.assertEqual(r_start.status_code, 200)
                time.sleep(0.1)
                self.client.post("/api/cd/rip/cancel", params={"drive_letter": "Z:"})
                done_d = _wait_for_rip_done(self.client, "Z:", timeout=10.0)
                self.assertEqual(done_d["state"], "cancelled")
                self.assertTrue(
                    protected_old.is_file(),
                    msg="Cancelled rip must NEVER delete the existing library album",
                )
            finally:
                app_config.library_dir = orig_lib_dir
                app_config.export_dir = orig_exp_dir
                app_config.temp_download_dir = orig_tmp_dir
                app_config.smart_export = orig_smart

    def test_sas_replace_same_format_same_folder_no_duplicate_suffix(self) -> None:
        from unittest.mock import patch
        from backend.config import config as app_config
        from backend.tagger_pkg.export import export_album

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib_dir = root / "library"
            temp_dir = root / "temp_sas"
            lib_dir.mkdir(parents=True)
            temp_dir.mkdir(parents=True)

            orig_lib_dir = app_config.library_dir
            orig_exp_dir = app_config.export_dir
            orig_tmp_dir = app_config.temp_download_dir
            orig_smart = app_config.smart_export
            try:
                app_config.library_dir = str(lib_dir)
                app_config.export_dir = str(lib_dir)
                app_config.temp_download_dir = str(temp_dir)
                app_config.smart_export = False

                # 1. replace_album FLAC -> FLAC in the exact same folder + obsolete extra track
                dest_alb = lib_dir / "Radiohead" / "OK Computer"
                dest_alb.mkdir(parents=True)
                old_payload_1 = b"fLaC_OLD_V1_" + (b"\xAA" * 600)
                old_payload_2 = b"fLaC_OLD_V2_" + (b"\xBB" * 600)
                old_obsolete = dest_alb / "03 - Obsolete Bonus.flac"
                (dest_alb / "01 - Airbag.flac").write_bytes(old_payload_1)
                (dest_alb / "02 - Paranoid Android.flac").write_bytes(old_payload_2)
                old_obsolete.write_bytes(b"fLaC_OBSOLETE_" + (b"\xCC" * 600))

                sas_alb = temp_dir / "Radiohead - OK Computer"
                sas_alb.mkdir(parents=True)
                new_payload_1 = b"fLaC_NEW_V1_" + (b"\x11" * 900)
                new_payload_2 = b"fLaC_NEW_V2_" + (b"\x22" * 950)
                (sas_alb / "01 - Airbag.flac").write_bytes(new_payload_1)
                (sas_alb / "02 - Paranoid Android.flac").write_bytes(new_payload_2)
                (sas_alb / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Radiohead",
                            "album_artist": "Radiohead",
                            "album": "OK Computer",
                            "disc_number": 1,
                            "conflict_strategy": "replace_album",
                            "replace_target": {
                                "artist": "Radiohead",
                                "album": "OK Computer",
                                "disc_number": 1,
                                "album_dirs": [str(dest_alb)],
                            },
                        }
                    ),
                    encoding="utf-8",
                )

                with patch("backend.tagger_pkg.export.library_indexer.add_or_update_album"), \
                     patch("backend.tagger_pkg.export.library_indexer.remove_album_by_path"):
                    res = export_album(
                        album_dir=sas_alb,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Radiohead",
                        custom_album="OK Computer",
                        skip_uniformize=True,
                    )

                self.assertTrue(res["success"], msg=res)
                final_flacs = sorted(p.name for p in dest_alb.glob("*.flac"))
                self.assertEqual(final_flacs, ["01 - Airbag.flac", "02 - Paranoid Android.flac"])
                self.assertFalse(any("(1)" in name for name in final_flacs))
                self.assertFalse(old_obsolete.exists())
                self.assertEqual((dest_alb / "01 - Airbag.flac").read_bytes(), new_payload_1)
                self.assertEqual((dest_alb / "02 - Paranoid Android.flac").read_bytes(), new_payload_2)

                # 2. replace_disc FLAC -> FLAC on CD 1 only; CD 2 untouched, obsolete CD 1 track removed
                dest_multi = lib_dir / "Smashing Pumpkins" / "Mellon Collie"
                (dest_multi / "CD 1").mkdir(parents=True)
                (dest_multi / "CD 2").mkdir(parents=True)
                (dest_multi / "CD 1" / "01 - Dawn.flac").write_bytes(b"fLaC_OLD_CD1_" + (b"\xAA" * 500))
                old_cd1_extra = dest_multi / "CD 1" / "02 - Obsolete.flac"
                old_cd1_extra.write_bytes(b"fLaC_OLD_EXTRA_" + (b"\xBB" * 500))
                cd2_keep_bytes = b"fLaC_KEEP_CD2_" + (b"\x77" * 700)
                (dest_multi / "CD 2" / "01 - Dusk.flac").write_bytes(cd2_keep_bytes)

                sas_multi = temp_dir / "Smashing Pumpkins - Mellon Collie"
                (sas_multi / "CD 1").mkdir(parents=True)
                new_cd1_bytes = b"fLaC_NEW_CD1_" + (b"\x33" * 850)
                (sas_multi / "CD 1" / "01 - Dawn.flac").write_bytes(new_cd1_bytes)
                (sas_multi / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Smashing Pumpkins",
                            "album_artist": "Smashing Pumpkins",
                            "album": "Mellon Collie",
                            "disc_number": 1,
                            "total_discs": 2,
                            "conflict_strategy": "replace_disc",
                            "replace_target": {
                                "artist": "Smashing Pumpkins",
                                "album": "Mellon Collie",
                                "disc_number": 1,
                                "album_dirs": [str(dest_multi)],
                            },
                        }
                    ),
                    encoding="utf-8",
                )

                with patch("backend.tagger_pkg.export.library_indexer.add_or_update_album"), \
                     patch("backend.tagger_pkg.export.library_indexer.remove_album_by_path"):
                    res_m = export_album(
                        album_dir=sas_multi,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Smashing Pumpkins",
                        custom_album="Mellon Collie",
                        skip_uniformize=True,
                    )

                self.assertTrue(res_m["success"], msg=res_m)
                cd1_files = sorted(p.name for p in (dest_multi / "CD 1").glob("*.flac"))
                self.assertEqual(cd1_files, ["01 - Dawn.flac"])
                self.assertFalse(old_cd1_extra.exists())
                self.assertEqual((dest_multi / "CD 1" / "01 - Dawn.flac").read_bytes(), new_cd1_bytes)
                self.assertEqual((dest_multi / "CD 2" / "01 - Dusk.flac").read_bytes(), cd2_keep_bytes)
            finally:
                app_config.library_dir = orig_lib_dir
                app_config.export_dir = orig_exp_dir
                app_config.temp_download_dir = orig_tmp_dir
                app_config.smart_export = orig_smart

    def test_sas_replace_album_different_old_folder_cleans_and_updates_indexer(self) -> None:
        from unittest.mock import patch
        from backend.cd_ripper_pkg.service import build_wav_header
        from backend.config import config as app_config
        from backend.library_indexer import LibraryIndexer
        from backend.tagger_pkg.export import export_album

        wav_payload = build_wav_header(44100 * 4) + (b"\x21\x43\x65\x87" * 44100)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib_dir = root / "library"
            temp_dir = root / "temp_sas"
            lib_dir.mkdir(parents=True)
            temp_dir.mkdir(parents=True)

            # Old MP3 album in differently-named folder + sibling album of the same artist
            artist_dir = lib_dir / "Muse"
            old_mp3_dir = artist_dir / "2009 - The Resistance [MP3 320]"
            sibling_dir = artist_dir / "Origin of Symmetry"
            old_mp3_dir.mkdir(parents=True)
            sibling_dir.mkdir(parents=True)

            (old_mp3_dir / "01 Uprising.mp3").write_bytes(b"ID3" + b"\x00" * 1024)
            (old_mp3_dir / "02 Resistance.mp3").write_bytes(b"ID3" + b"\x00" * 1024)
            (old_mp3_dir / "cover.jpg").write_bytes(b"\xFF\xD8\xFF\xE0" + b"\x00" * 128)
            sibling_track = sibling_dir / "01 New Born.wav"
            sibling_track.write_bytes(wav_payload)

            real_indexer = LibraryIndexer(cache_file=root / "cache.json", db_path=root / "lib.db")
            orig_lib_dir = app_config.library_dir
            orig_exp_dir = app_config.export_dir
            orig_tmp_dir = app_config.temp_download_dir
            orig_smart = app_config.smart_export
            try:
                app_config.library_dir = str(lib_dir)
                app_config.export_dir = str(lib_dir)
                app_config.temp_download_dir = str(temp_dir)
                app_config.smart_export = True

                real_indexer.scan(force=True, custom_dir=str(lib_dir), save_cache=True)
                initial_paths = {Path(a.path).resolve() for a in real_indexer.get_all_albums()}
                self.assertIn(old_mp3_dir.resolve(), initial_paths)
                self.assertIn(sibling_dir.resolve(), initial_paths)

                # New FLAC lot staged in Sas targeting Muse / The Resistance
                sas_new = temp_dir / "Muse - The Resistance"
                sas_new.mkdir(parents=True)
                new_flac_1 = b"fLaC_NEW_UPRISING_" + (b"\x55" * 1024)
                new_flac_2 = b"fLaC_NEW_RESISTANCE_" + (b"\x66" * 1024)
                (sas_new / "01 Uprising.flac").write_bytes(new_flac_1)
                (sas_new / "02 Resistance.flac").write_bytes(new_flac_2)
                (sas_new / ".album_meta.json").write_text(
                    json.dumps(
                        {
                            "source": "cd_rip",
                            "artist": "Muse",
                            "album_artist": "Muse",
                            "album": "The Resistance",
                            "disc_number": 1,
                            "conflict_strategy": "replace_album",
                            "replace_target": {
                                "artist": "Muse",
                                "album": "The Resistance",
                                "disc_number": 1,
                                "album_dirs": [str(old_mp3_dir)],
                            },
                        }
                    ),
                    encoding="utf-8",
                )

                with patch("backend.tagger_pkg.export.library_indexer", real_indexer), \
                     patch("backend.cd_ripper_pkg.service.library_indexer", real_indexer):
                    res = export_album(
                        album_dir=sas_new,
                        target_base_dir=lib_dir,
                        delete_temp=True,
                        custom_artist="Muse",
                        custom_album="The Resistance",
                        skip_uniformize=True,
                    )

                self.assertTrue(res["success"], msg=res)
                new_dest_dir = artist_dir / "The Resistance"
                self.assertFalse(old_mp3_dir.exists(), msg="Emptied old MP3 folder must be removed from disk")
                self.assertTrue(artist_dir.is_dir(), msg="Artist folder must remain intact")
                self.assertTrue(sibling_track.is_file(), msg="Sibling album must remain 100% intact")
                self.assertEqual((new_dest_dir / "01 Uprising.flac").read_bytes(), new_flac_1)
                self.assertEqual((new_dest_dir / "02 Resistance.flac").read_bytes(), new_flac_2)

                # Verify real LibraryIndexer no longer exposes old MP3 entry, only new FLAC + sibling
                indexed_albums = real_indexer.get_all_albums()
                indexed_paths = {Path(a.path).resolve() for a in indexed_albums}
                self.assertNotIn(old_mp3_dir.resolve(), indexed_paths)
                self.assertIn(new_dest_dir.resolve(), indexed_paths)
                self.assertIn(sibling_dir.resolve(), indexed_paths)
                new_entry = next(a for a in indexed_albums if Path(a.path).resolve() == new_dest_dir.resolve())
                self.assertTrue(new_entry.is_flac)
            finally:
                real_indexer.close_db()
                app_config.library_dir = orig_lib_dir
                app_config.export_dir = orig_exp_dir
                app_config.temp_download_dir = orig_tmp_dir
                app_config.smart_export = orig_smart

    def test_watchdog_remains_active_in_force_mask_and_escalates_to_unrecoverable(self) -> None:
        class UnrecoverableTrackTransport(FakeCdDriveTransport):
            def __init__(self) -> None:
                super().__init__([32, 32])
                self.stall_on_track1 = False
                self.cancel_io_called = False
                self.bad_lbas = {2, 3, 4, 5, 6, 7}

            def cancel_pending_io(self, handle: Any) -> None:
                self.cancel_io_called = True

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                # Track 1 spans LBAs 0..31; once in force_mask, simulate optical drive freeze
                if self.stall_on_track1 and lba < 32:
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline:
                        if cancel_event is not None and cancel_event.is_set():
                            raise CdReadCancelledError("Aborted by watchdog during force_mask")
                        time.sleep(0.02)
                    raise TimeoutError("Watchdog did not interrupt stall during force_mask")
                for off in range(count):
                    if (lba + off) in self.bad_lbas:
                        raise CdDriveError(f"Unrecoverable scratch at LBA {lba + off}", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            cd_ripper_manager.watchdog_timeout_sec = 0.25
            cd_ripper_manager.watchdog_poll_sec = 0.05
            fake = UnrecoverableTrackTransport()
            cd_ripper_manager.set_transport(fake)

            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "read_speed": 8,
                    "artist": "Unrecoverable Artist",
                    "album": "Scratch Escalation Album",
                    "tracks": [
                        {"number": 1, "title": "Ruined Track"},
                        {"number": 2, "title": "Clean Track"},
                    ],
                },
            )
            self.assertEqual(r_start.status_code, 200)

            # Step 1: initial pause in Standard -> retry_paranoid is available, not unrecoverable
            p1 = self._wait_for_rip_state({"paused_on_error"}, timeout=8.0)
            pr1 = p1["error_prompt"]
            self.assertFalse(pr1["unrecoverable"])
            self.assertEqual(pr1["attempted_actions"], [])
            self.assertIn("retry_paranoid", pr1["available_actions"])

            self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pr1["prompt_id"], "action": "retry_paranoid"},
            )

            # Step 2: Paranoid fails too -> retry_paranoid/retry_track are NOT offered in a loop
            p2 = self._wait_for_rip_state({"paused_on_error"}, timeout=8.0, min_prompt_id_diff=pr1["prompt_id"])
            pr2 = p2["error_prompt"]
            self.assertFalse(pr2["unrecoverable"])
            self.assertEqual(pr2["attempted_actions"], ["retry_paranoid"])
            self.assertNotIn("retry_paranoid", pr2["available_actions"])
            self.assertNotIn("retry_track", pr2["available_actions"])
            self.assertIn("force_mask", pr2["available_actions"])

            # Step 3: User chooses force_mask, then drive freezes -> watchdog must stay active & pause!
            fake.stall_on_track1 = True
            self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pr2["prompt_id"], "action": "force_mask"},
            )

            p3 = self._wait_for_rip_state({"paused_on_error"}, timeout=8.0, min_prompt_id_diff=pr2["prompt_id"])
            pr3 = p3["error_prompt"]
            self.assertTrue(fake.cancel_io_called, msg="Watchdog must cancel pending I/O during force_mask")
            self.assertTrue(pr3["unrecoverable"])
            self.assertEqual(pr3["reason"], "unrecoverable_track")
            self.assertEqual(pr3["attempted_actions"], ["retry_paranoid", "force_mask"])
            self.assertIn("irrécupérable", pr3["message"])
            self.assertNotIn("retry_paranoid", pr3["available_actions"])
            self.assertNotIn("retry_track", pr3["available_actions"])
            self.assertNotIn("force_mask", pr3["available_actions"])
            self.assertIn("skip_track", pr3["available_actions"])
            self.assertIn("abort_keep_done", pr3["available_actions"])

            # Attempting an exhausted action must be rejected cleanly with HTTP 400
            r_bad = self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pr3["prompt_id"], "action": "force_mask"},
            )
            self.assertEqual(r_bad.status_code, 400)

            # Step 4: Skip unrecoverable track -> Track 2 completes cleanly
            r_skip = self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pr3["prompt_id"], "action": "skip_track"},
            )
            self.assertEqual(r_skip.status_code, 200)

            done = _wait_for_rip_done(self.client, "Z:", timeout=15.0)
            self.assertEqual(done["state"], "completed", msg=done)
            self.assertEqual(done["perfect_count"], 1)
            self.assertEqual(len(done["skipped_tracks"]), 1)
            self.assertTrue(done["skipped_tracks"][0]["unrecoverable"])
            self.assertEqual(done["skipped_tracks"][0]["reason"], "unrecoverable_track")
            self.assertEqual(len(done["unrecoverable_tracks"]), 1)
            self.assertEqual(done["unrecoverable_tracks"][0]["track_number"], 1)

    def test_drive_presence_endpoint_busy_guard_and_has_disc_transitions(self) -> None:
        class PresenceTrackingTransport(FakeCdDriveTransport):
            def __init__(self) -> None:
                super().__init__([32], delay_per_call_sec=0.05)
                self.media_loaded = True
                self.open_count = 0
                self.check_media_count = 0
                self.fail_lbas: set[int] = set()

            def open_drive(self, drive_letter: str) -> Any:
                self.open_count += 1
                return 100 + self.open_count

            def check_media(self, handle: Any) -> bool:
                self.check_media_count += 1
                return self.media_loaded

            def read_raw_sectors(
                self,
                handle: Any,
                lba: int,
                count: int,
                mode: int = TRACK_MODE_CDDA,
                timeout_ms: int = 10000,
                cancel_event: threading.Event | None = None,
            ) -> bytes:
                for off in range(count):
                    if (lba + off) in self.fail_lbas:
                        raise CdDriveError(f"Bad sector {lba + off}", winerror=23)
                return super().read_raw_sectors(handle, lba, count, mode, timeout_ms, cancel_event)

        with tempfile.TemporaryDirectory() as tmp:
            cd_ripper_manager._custom_temp_dir = Path(tmp)
            fake = PresenceTrackingTransport()
            cd_ripper_manager.set_transport(fake)

            # 1. Idle: disc present -> absent -> present
            r1 = self.client.get("/api/cd/rip/drive-presence", params={"drive": "Z:"})
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r1.json(), {"drive": "Z:", "has_disc": True, "busy": False})

            fake.media_loaded = False
            r2 = self.client.get("/api/cd/rip/drive-presence", params={"drive": "Z:"})
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.json(), {"drive": "Z:", "has_disc": False, "busy": False})

            fake.media_loaded = True
            r3 = self.client.get("/api/cd/rip/drive-presence", params={"drive": "Z:"})
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(r3.json(), {"drive": "Z:", "has_disc": True, "busy": False})

            # 2. During active ripping: busy=True without calling open_drive or check_media
            fake.fail_lbas = {2, 3, 4, 5, 6, 7}
            r_start = self.client.post(
                "/api/cd/rip/start",
                json={
                    "drive_letter": "Z:",
                    "audio_format": "wav",
                    "rip_mode": "standard",
                    "artist": "Presence Artist",
                    "album": "Busy Guard Album",
                    "tracks": [{"number": 1, "title": "Busy Track"}],
                },
            )
            self.assertEqual(r_start.status_code, 200)
            self._wait_for_rip_state({"ripping", "paused_on_error"}, timeout=5.0)
            opens_before = fake.open_count
            checks_before = fake.check_media_count

            r_busy_rip = self.client.get("/api/cd/rip/drive-presence", params={"drive": "Z:"})
            self.assertEqual(r_busy_rip.status_code, 200)
            self.assertEqual(r_busy_rip.json(), {"drive": "Z:", "has_disc": False, "busy": True})
            self.assertEqual(fake.open_count, opens_before)
            self.assertEqual(fake.check_media_count, checks_before)

            # 3. During waiting_for_disc: busy=True without touching the drive handle
            paused = self._wait_for_rip_state({"paused_on_error"}, timeout=8.0)
            pid = paused["error_prompt"]["prompt_id"]
            self.client.post(
                "/api/cd-rip/decision",
                json={"drive_letter": "Z:", "prompt_id": pid, "action": "eject_for_clean"},
            )
            waiting = self._wait_for_rip_state({"waiting_for_disc"}, timeout=8.0, min_prompt_id_diff=pid)
            opens_wait = fake.open_count
            checks_wait = fake.check_media_count

            r_busy_wait = self.client.get("/api/cd/rip/drive-presence", params={"drive": "Z:"})
            self.assertEqual(r_busy_wait.status_code, 200)
            self.assertEqual(r_busy_wait.json(), {"drive": "Z:", "has_disc": False, "busy": True})
            self.assertEqual(fake.open_count, opens_wait)
            self.assertEqual(fake.check_media_count, checks_wait)

            # Cleanly abort
            self.client.post(
                "/api/cd-rip/decision",
                json={
                    "drive_letter": "Z:",
                    "prompt_id": waiting["error_prompt"]["prompt_id"],
                    "action": "abort_keep_done",
                },
            )
            _wait_for_rip_done(self.client, "Z:", timeout=10.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
