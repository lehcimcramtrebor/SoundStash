"""Targeted unittest suite for Windows optical eject, decision state machine, and stop_and_delete.

Strictly hardware-free: uses mock transports and tempfile.TemporaryDirectory() only.
"""

from __future__ import annotations

import logging
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.cd_ripper_pkg.discid_toc import LEADOUT_TRACK_NUMBER, lba_to_msf
from backend.cd_ripper_pkg.extractor import FRAMES_PER_SECTOR_STEREO, SECTOR_PCM_BYTES
from backend.cd_ripper_pkg.service import CdRipperManager
from backend.cd_ripper_pkg.win32_ioctl import (
    ERROR_INVALID_HANDLE,
    ERROR_NO_MEDIA_IN_DRIVE,
    ERROR_SEM_TIMEOUT,
    CdDriveError,
    CdMediaNotReadyError,
    CdReadTimeoutError,
    DriveInfo,
    RawToc,
    RawTocTrack,
    eject_optical_drive_windows,
)
from backend.config import config


def _make_sine_sectors(count: int, freq: float = 440.0) -> list[bytes]:
    total_frames = count * FRAMES_PER_SECTOR_STEREO
    t = np.arange(total_frames, dtype=np.float64) / 44100.0
    left = np.rint(10000.0 * np.sin(2.0 * np.pi * freq * t)).astype(np.int16)
    right = np.rint(10000.0 * np.cos(2.0 * np.pi * freq * t)).astype(np.int16)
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


class InstrumentedFakeTransport:
    """Mock optical transport recording handle lifecycle and supporting failure injection."""

    def __init__(
        self,
        sectors_per_track: list[int],
        fail_lbas: set[int] | None = None,
        eject_error: Exception | None = None,
        eject_delay_sec: float = 0.0,
    ) -> None:
        self._toc = _make_toc_for_tracks(sectors_per_track)
        self._sectors = _make_sine_sectors(sum(sectors_per_track))
        self.fail_lbas: set[int] = set(fail_lbas or ())
        self.eject_error = eject_error
        self.eject_delay_sec = eject_delay_sec
        self.has_media = True
        self.events: list[str] = []
        self._next_handle = 100
        self.open_handles: set[int] = set()
        self.read_handles: list[int] = []
        self.reopen_calls: int = 0
        self.inject_invalid_handle_once: bool = False
        self.fail_open: bool = False
        self.lock = threading.Lock()

    def list_drives(self) -> list[DriveInfo]:
        return [DriveInfo(letter="Z:", device_path="\\\\.\\Z:", root_path="Z:\\")]

    def open_drive(self, drive_letter: str) -> int:
        if self.fail_open:
            raise CdDriveError("Simulated open_drive failure (winerror=21)", winerror=21)
        with self.lock:
            h = self._next_handle
            self._next_handle += 1
            self.open_handles.add(h)
            self.events.append(f"open:{h}")
            return h

    def reopen(self, drive_letter: str, handle: Any = None) -> int:
        with self.lock:
            self.reopen_calls += 1
        if handle is not None:
            self.close_drive(handle)
        return self.open_drive(drive_letter)

    def close_drive(self, handle: Any) -> None:
        with self.lock:
            self.open_handles.discard(int(handle))
            self.events.append(f"close:{int(handle)}")

    def check_media(self, handle: Any) -> bool:
        if not self.has_media:
            return False
        return True

    def eject(self, handle: Any) -> None:
        if self.eject_delay_sec > 0:
            time.sleep(self.eject_delay_sec)
        with self.lock:
            self.events.append(f"eject:{int(handle)}:open_count={len(self.open_handles)}")
        if self.eject_error is not None:
            raise self.eject_error

    def set_drive_speed(self, handle: Any, speed_x: int | None = None, timeout_ms: int = 3000) -> bool:
        return True

    def read_toc(self, handle: Any) -> RawToc:
        if not self.has_media:
            raise CdMediaNotReadyError("No media", winerror=ERROR_NO_MEDIA_IN_DRIVE)
        return self._toc

    def read_full_toc(self, handle: Any) -> Any:
        raise CdDriveError("Not implemented in mock")

    def read_cdtext(self, handle: Any) -> bytes:
        return b""

    def read_raw_sectors(
        self,
        handle: Any,
        lba: int,
        count: int,
        mode: int = 2,
        timeout_ms: int = 10000,
        cancel_event: threading.Event | None = None,
    ) -> bytes:
        with self.lock:
            int_h = int(handle) if handle is not None else -1
            if int_h not in self.open_handles:
                raise CdDriveError(
                    "DeviceIoControl failed for IOCTL 0x0002403E (winerror=6)",
                    winerror=ERROR_INVALID_HANDLE,
                )
            if self.inject_invalid_handle_once:
                self.inject_invalid_handle_once = False
                raise CdDriveError(
                    "DeviceIoControl failed for IOCTL 0x0002403E (winerror=6)",
                    winerror=ERROR_INVALID_HANDLE,
                )
            self.read_handles.append(int_h)
        if not self.has_media:
            raise CdMediaNotReadyError("No media in drive", winerror=ERROR_NO_MEDIA_IN_DRIVE)
        for cur in range(lba, lba + count):
            if cur in self.fail_lbas:
                raise CdDriveError(f"Simulated unreadable sector at LBA {cur}", winerror=ERROR_SEM_TIMEOUT)
        return b"".join(self._sectors[lba : lba + count])


def _wait_until(predicate: Any, timeout: float = 10.0, step: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(step)
    return False


class TestEjectHelperWindows(unittest.TestCase):
    """Unit tests for eject_optical_drive_windows with mocks only (no real hardware)."""

    def test_eject_primary_ioctl_normalizes_drive_letters_and_closes_handle(self) -> None:
        transport = InstrumentedFakeTransport([20])
        for raw_letter in ("z", "Z:", "Z:\\"):
            transport.events.clear()
            res = eject_optical_drive_windows(raw_letter, transport=transport, timeout_sec=2.0)
            self.assertTrue(res["success"])
            self.assertEqual(res["drive_letter"], "Z:")
            self.assertEqual(res["method"], "ioctl")
            self.assertEqual(len(transport.open_handles), 0)
            self.assertEqual([e.split(":")[0] for e in transport.events], ["open", "eject", "close"])

    def test_eject_fallback_chain_and_warning_on_total_failure(self) -> None:
        transport = InstrumentedFakeTransport(
            [20],
            eject_error=CdDriveError("IOCTL failed (winerror=121)", winerror=ERROR_SEM_TIMEOUT),
        )
        mci_called: list[str] = []
        ps_called: list[str] = []

        def _mci_fail(letter: str, timeout: float) -> None:
            mci_called.append(letter)
            raise CdDriveError("MCI failed")

        def _ps_timeout(letter: str, timeout: float) -> None:
            ps_called.append(letter)
            raise CdReadTimeoutError("PowerShell eject timed out", winerror=ERROR_SEM_TIMEOUT)

        with self.assertLogs("soundstash.cd_ripper_pkg.win32_ioctl", level=logging.WARNING) as cm:
            with self.assertRaises(CdDriveError) as ctx:
                eject_optical_drive_windows(
                    "z\\",
                    transport=transport,
                    timeout_sec=1.0,
                    mci_fallback=_mci_fail,
                    powershell_fallback=_ps_timeout,
                )
        self.assertEqual(ctx.exception.winerror, ERROR_SEM_TIMEOUT)
        self.assertEqual(mci_called, ["Z:"])
        self.assertEqual(ps_called, ["Z:"])
        self.assertEqual(len(transport.open_handles), 0)
        self.assertTrue(any("All optical eject methods failed" in line for line in cm.output))

    def test_eject_fallback_to_mci_succeeds_when_ioctl_fails(self) -> None:
        transport = InstrumentedFakeTransport(
            [20],
            eject_error=CdDriveError("IOCTL failed", winerror=ERROR_SEM_TIMEOUT),
        )
        res = eject_optical_drive_windows(
            "Z:",
            transport=transport,
            timeout_sec=1.0,
            mci_fallback=lambda letter, t: None,
        )
        self.assertTrue(res["success"])
        self.assertEqual(res["method"], "mci")


class TestCdRipperPauseEjectAndStopDelete(unittest.TestCase):
    """Integration tests for state machine, eject release order, manual eject, and stop_and_delete."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.temp_dir = Path(self._tmp.name) / "temp_downloads"
        self.temp_dir.mkdir(parents=True, exist_ok=True)
        self.music_dir = Path(self._tmp.name) / "music_library"
        self.music_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_manager(self, transport: InstrumentedFakeTransport) -> CdRipperManager:
        mgr = CdRipperManager(transport=transport, temp_dir=self.temp_dir)
        mgr.reinsert_timeout_sec = 0.2
        mgr.reinsert_poll_sec = 0.05
        mgr.eject_timeout_sec = 1.0
        return mgr

    def test_eject_for_clean_releases_rip_handle_before_eject_and_enters_waiting_for_disc(self) -> None:
        # Track 1 (20 sectors) succeeds; Track 2 (20 sectors) fails on 5 sectors -> paused_on_error
        transport = InstrumentedFakeTransport([20, 20], fail_lbas={20, 21, 22, 23, 24})
        mgr = self._make_manager(transport)

        mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            album="Test Eject Album",
            artist="Test Artist",
            fetch_cover=False,
        )
        try:
            self.assertTrue(
                _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error"),
                "Job should enter paused_on_error",
            )
            st = mgr.get_status("Z:")["job"]
            self.assertEqual(st["completed_tracks_count"], 1)
            self.assertIn("stop_and_delete", st["error_prompt"]["available_actions"])

            resp = mgr.submit_decision("eject_for_clean", drive_letter="Z:", prompt_id=st["error_prompt"]["prompt_id"])
            self.assertTrue(resp["success"])

            self.assertTrue(
                _wait_until(
                    lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "waiting_for_disc"
                    and (mgr.get_status("Z:").get("job") or {}).get("decision_in_progress") is False
                ),
                "Job should transition to waiting_for_disc with decision_in_progress=False",
            )
            st2 = mgr.get_status("Z:")["job"]
            self.assertEqual(st2["error_prompt"]["eject_status"], "ejected")
            self.assertIsNone(st2["error_prompt"]["decision_error"])

            # Verify rip handle (100) was closed BEFORE eject handle (101) was opened & ejected
            self.assertIn("close:100", transport.events)
            close_idx = transport.events.index("close:100")
            eject_idx = next(i for i, e in enumerate(transport.events) if e.startswith("eject:101:"))
            self.assertLess(close_idx, eject_idx)
            # Only the single eject handle was open during eject
            self.assertEqual(transport.events[eject_idx], "eject:101:open_count=1")
            self.assertEqual(len(transport.open_handles), 0)
        finally:
            mgr.cancel("Z:", wait_timeout=3.0)

    def test_eject_failure_and_manual_eject_allow_skip_abort_keep_and_stop_delete(self) -> None:
        # Scenario A: eject fails -> manual eject (has_media=False) -> skip_track works immediately
        for action_to_test in ("skip_track", "abort_keep_done", "stop_and_delete"):
            with self.subTest(action=action_to_test):
                transport = InstrumentedFakeTransport(
                    [20, 20],
                    fail_lbas={20, 21, 22, 23, 24},
                    eject_error=CdDriveError("Device timeout (winerror=121)", winerror=ERROR_SEM_TIMEOUT),
                )
                mgr = self._make_manager(transport)
                mgr._eject_mci_fallback = lambda l, t: (_ for _ in ()).throw(CdDriveError("MCI error"))
                mgr._eject_powershell_fallback = lambda l, t: (_ for _ in ()).throw(
                    CdReadTimeoutError("PS timeout", winerror=ERROR_SEM_TIMEOUT)
                )

                mgr.start_rip(
                    drive_letter="Z:",
                    audio_format="wav",
                    rip_mode="standard",
                    album=f"Manual Eject {action_to_test}",
                    artist="Test Artist",
                    fetch_cover=False,
                )
                try:
                    self.assertTrue(
                        _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error")
                    )
                    st = mgr.get_status("Z:")["job"]
                    with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING) as cm:
                        mgr.submit_decision("eject_for_clean", drive_letter="Z:", prompt_id=st["error_prompt"]["prompt_id"])
                        self.assertTrue(
                            _wait_until(
                                lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "waiting_for_disc"
                                and (mgr.get_status("Z:").get("job") or {}).get("decision_in_progress") is False
                            )
                        )
                    self.assertTrue(any("Software eject unavailable" in line for line in cm.output))
                    st2 = mgr.get_status("Z:")["job"]
                    self.assertEqual(st2["error_prompt"]["eject_status"], "failed")
                    self.assertTrue(st2["error_prompt"]["decision_error"])

                    # Simulate manual physical eject
                    transport.has_media = False

                    # Now trigger the target action immediately
                    res = mgr.submit_decision(
                        action_to_test,
                        drive_letter="Z:",
                        prompt_id=st2["error_prompt"]["prompt_id"],
                    )
                    self.assertTrue(res["success"])

                    self.assertTrue(
                        _wait_until(lambda: not mgr.get_status("Z:")["active"]),
                        f"Job should finish cleanly after {action_to_test}",
                    )
                    final_job = mgr.get_status("Z:")["job"]
                    self.assertEqual(len(transport.open_handles), 0)

                    if action_to_test == "skip_track":
                        self.assertEqual(final_job["state"], "completed")
                        self.assertEqual(len(final_job["skipped_tracks"]), 1)
                        self.assertTrue(Path(final_job["output_album_dir"]).is_dir())
                    elif action_to_test == "abort_keep_done":
                        self.assertEqual(final_job["state"], "cancelled")
                        self.assertTrue(Path(final_job["output_album_dir"]).is_dir())
                    elif action_to_test == "stop_and_delete":
                        self.assertEqual(final_job["state"], "cancelled")
                        self.assertIsNone(final_job["output_album_dir"])
                        self.assertTrue(final_job["delete_result"]["deleted"])
                        self.assertEqual(final_job["delete_result"]["remaining_count"], 0)
                        downloading = self.temp_dir / ".downloading"
                        remaining_cdrip = list(downloading.glob("cdrip_*")) if downloading.exists() else []
                        self.assertEqual(remaining_cdrip, [])
                finally:
                    mgr.cancel("Z:", wait_timeout=3.0)

    def test_stop_and_delete_path_guardrails_refuse_unsafe_targets(self) -> None:
        transport = InstrumentedFakeTransport([20])
        mgr = self._make_manager(transport)

        # 1. Temp root itself
        with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
            res = mgr._safe_delete_staging_dir(self.temp_dir, staging_owned=True)
        self.assertFalse(res["deleted"])
        self.assertTrue(res["refused"])
        self.assertTrue(self.temp_dir.exists())

        # 2. .downloading root itself
        downloading = self.temp_dir / ".downloading"
        downloading.mkdir(parents=True, exist_ok=True)
        with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
            res = mgr._safe_delete_staging_dir(downloading, staging_owned=True)
        self.assertFalse(res["deleted"])
        self.assertTrue(res["refused"])
        self.assertTrue(downloading.exists())

        # 3. _external folder
        ext_dir = downloading / "_external"
        ext_dir.mkdir(parents=True, exist_ok=True)
        (ext_dir / "keep.txt").write_text("safe", encoding="utf-8")
        with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
            res = mgr._safe_delete_staging_dir(ext_dir, staging_owned=True)
        self.assertFalse(res["deleted"])
        self.assertTrue(res["refused"])
        self.assertTrue((ext_dir / "keep.txt").exists())

        # 4. Music library folder
        lib_alb = self.music_dir / "Artist - Album"
        lib_alb.mkdir(parents=True, exist_ok=True)
        (lib_alb / "01 Track.flac").write_bytes(b"audio")
        with mock.patch.object(config, "library_dir", str(self.music_dir)):
            with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
                res = mgr._safe_delete_staging_dir(lib_alb, staging_owned=True)
        self.assertFalse(res["deleted"])
        self.assertTrue(res["refused"])
        self.assertTrue((lib_alb / "01 Track.flac").exists())

        # 5. Unowned pre-existing directory inside .downloading
        unowned = downloading / "cdrip_preexisting"
        unowned.mkdir(parents=True, exist_ok=True)
        (unowned / "keep.wav").write_bytes(b"keep")
        with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
            res = mgr._safe_delete_staging_dir(unowned, staging_owned=False)
        self.assertFalse(res["deleted"])
        self.assertTrue(res["refused"])
        self.assertTrue((unowned / "keep.wav").exists())

        # 6. Escaping symlink inside staging directory
        owned_sym = downloading / "cdrip_symlink_test"
        owned_sym.mkdir(parents=True, exist_ok=True)
        outside_file = self.music_dir / "precious.flac"
        outside_file.write_bytes(b"precious")
        link_path = owned_sym / "escape_link.flac"
        try:
            os.symlink(str(outside_file), str(link_path))
            symlink_created = True
        except OSError:
            symlink_created = False

        if symlink_created:
            with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
                res = mgr._safe_delete_staging_dir(owned_sym, staging_owned=True)
            self.assertFalse(res["deleted"])
            self.assertTrue(res["refused"])
            self.assertTrue(outside_file.exists())
        else:
            # Fallback if Windows lacks symlink privilege: mock is_symlink to verify guardrail logic
            dummy_file = owned_sym / "escape_link.flac"
            dummy_file.write_bytes(b"x")
            orig_is_symlink = Path.is_symlink
            orig_resolve = Path.resolve

            def _fake_is_symlink(p: Path) -> bool:
                if p.name == "escape_link.flac":
                    return True
                return orig_is_symlink(p)

            def _fake_resolve(p: Path, strict: bool = False) -> Path:
                if p.name == "escape_link.flac":
                    return outside_file.resolve()
                return orig_resolve(p, strict=strict)

            with mock.patch.object(Path, "is_symlink", _fake_is_symlink), mock.patch.object(
                Path, "resolve", _fake_resolve
            ):
                with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING):
                    res = mgr._safe_delete_staging_dir(owned_sym, staging_owned=True)
            self.assertFalse(res["deleted"])
            self.assertTrue(res["refused"])
            self.assertTrue(outside_file.exists())

    def test_stop_and_delete_locked_file_reports_warning_and_remaining_files(self) -> None:
        transport = InstrumentedFakeTransport([20])
        mgr = self._make_manager(transport)
        target = self.temp_dir / ".downloading" / "cdrip_locked01"
        target.mkdir(parents=True, exist_ok=True)
        locked_file = target / "01 Locked.wav"
        locked_file.write_bytes(b"data")
        unlocked_file = target / "02 Unlocked.wav"
        unlocked_file.write_bytes(b"data")

        orig_unlink = Path.unlink

        def _fail_locked_unlink(p: Path, *args: Any, **kwargs: Any) -> None:
            if p.name == "01 Locked.wav":
                err = PermissionError(13, "Sharing violation")
                err.winerror = 32
                raise err
            return orig_unlink(p, *args, **kwargs)

        with mock.patch("backend.cd_ripper_pkg.service._FS_RETRY_DELAYS", (0.01,)), mock.patch(
            "backend.cd_ripper_pkg.service.shutil.rmtree",
            side_effect=PermissionError("Locked"),
        ), mock.patch.object(Path, "unlink", _fail_locked_unlink):
            with self.assertLogs("soundstash.cd_ripper_pkg.service", level=logging.WARNING) as cm:
                res = mgr._safe_delete_staging_dir(target, staging_owned=True)

        self.assertFalse(res["deleted"])
        self.assertFalse(res["refused"])
        self.assertEqual(res["remaining_count"], 1)
        self.assertIn("01 Locked.wav", res["remaining_files"])
        self.assertTrue(any("Safe staging deletion incomplete" in line for line in cm.output))

    def test_concurrent_double_click_rejected_without_lock_and_stop_preempts(self) -> None:
        transport = InstrumentedFakeTransport(
            [20, 20],
            fail_lbas={20, 21, 22, 23, 24},
            eject_delay_sec=0.35,
        )
        mgr = self._make_manager(transport)
        mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            album="Concurrent Click Album",
            artist="Test Artist",
            fetch_cover=False,
        )
        try:
            self.assertTrue(
                _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error")
            )
            st = mgr.get_status("Z:")["job"]
            pid = st["error_prompt"]["prompt_id"]

            # First click: eject_for_clean (takes ~0.35s)
            res1 = mgr.submit_decision("eject_for_clean", drive_letter="Z:", prompt_id=pid)
            self.assertTrue(res1["success"])

            # Concurrent second non-stop click while eject is in progress -> rejected cleanly
            with self.assertRaises(CdDriveError):
                mgr.submit_decision("skip_track", drive_letter="Z:", prompt_id=pid)

            # Priority stop_and_delete preempts even while eject is still running!
            res_stop = mgr.submit_decision("stop_and_delete", drive_letter="Z:")
            self.assertTrue(res_stop["success"])

            self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))
            final_job = mgr.get_status("Z:")["job"]
            self.assertEqual(final_job["state"], "cancelled")
            self.assertTrue(final_job["delete_result"]["deleted"])
        finally:
            mgr.cancel("Z:", wait_timeout=3.0)

    def test_resume_after_eject_reopens_fresh_handle_and_completes(self) -> None:
        """Pause -> eject_for_clean -> reinsert -> resume uses a fresh open handle, never the closed one."""
        transport = InstrumentedFakeTransport([20, 20], fail_lbas={20, 21, 22, 23, 24})
        mgr = self._make_manager(transport)
        mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            album="Resume After Eject Album",
            artist="Test Artist",
            fetch_cover=False,
        )
        try:
            self.assertTrue(
                _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error")
            )
            st = mgr.get_status("Z:")["job"]
            pid = st["error_prompt"]["prompt_id"]
            initial_handle = transport.read_handles[0]

            # Eject for clean -> handle closed and job enters waiting_for_disc
            res_ej = mgr.submit_decision("eject_for_clean", drive_letter="Z:", prompt_id=pid)
            self.assertTrue(res_ej["success"])
            self.assertTrue(
                _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "waiting_for_disc")
            )
            self.assertNotIn(initial_handle, transport.open_handles)

            # Simulate disc cleaned and reinserted
            transport.fail_lbas.clear()
            st2 = mgr.get_status("Z:")["job"]
            pid2 = st2["error_prompt"]["prompt_id"]
            reads_before_resume = len(transport.read_handles)

            res_go = mgr.submit_decision("resume_after_clean", drive_letter="Z:", prompt_id=pid2)
            self.assertTrue(res_go["success"])

            self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))
            final_job = mgr.get_status("Z:")["job"]
            self.assertEqual(final_job["state"], "completed")
            self.assertGreaterEqual(transport.reopen_calls, 1)
            post_resume_handles = transport.read_handles[reads_before_resume:]
            self.assertTrue(post_resume_handles)
            self.assertTrue(all(h != initial_handle for h in post_resume_handles))
        finally:
            mgr.cancel("Z:", wait_timeout=3.0)

    def test_invalid_handle_winerror6_reopens_once_and_recovers(self) -> None:
        """1st IOCTL_CDROM_RAW_READ fails with winerror=6 -> single reopen + retry succeeds."""
        transport = InstrumentedFakeTransport([20])
        transport.inject_invalid_handle_once = True
        mgr = self._make_manager(transport)
        mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            album="WinError6 Recovery Album",
            artist="Test Artist",
            fetch_cover=False,
        )
        try:
            self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))
            final_job = mgr.get_status("Z:")["job"]
            self.assertEqual(final_job["state"], "completed")
            self.assertEqual(transport.reopen_calls, 1)
            self.assertTrue(transport.read_handles)
        finally:
            mgr.cancel("Z:", wait_timeout=3.0)

    def test_invalid_handle_reopen_failure_returns_to_waiting_for_disc(self) -> None:
        """If reopen fails after winerror=6, job stays in waiting_for_disc without crashing."""
        transport = InstrumentedFakeTransport([20])
        transport.inject_invalid_handle_once = True
        orig_reopen = transport.reopen

        def _failing_reopen(drive_letter: str, handle: Any = None) -> int:
            transport.reopen_calls += 1
            raise CdDriveError("Drive not ready during reopen (winerror=21)", winerror=21)

        transport.reopen = _failing_reopen  # type: ignore[method-assign]
        mgr = self._make_manager(transport)
        mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            album="WinError6 Pause Album",
            artist="Test Artist",
            fetch_cover=False,
        )
        try:
            self.assertTrue(
                _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "waiting_for_disc")
            )
            st = mgr.get_status("Z:")["job"]
            self.assertEqual(st["state"], "waiting_for_disc")
            self.assertIsNotNone(st["error_prompt"])
            self.assertEqual(transport.reopen_calls, 1)

            # Restore reopen and cleanly cancel
            transport.reopen = orig_reopen  # type: ignore[method-assign]
            mgr.cancel("Z:", wait_timeout=3.0)
        finally:
            mgr.cancel("Z:", wait_timeout=3.0)


if __name__ == "__main__":
    unittest.main()
