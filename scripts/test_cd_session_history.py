"""Targeted tests for enriched CD rip reports and in-memory session history.

Strictly uses mocked optical drives and isolated temporary directories.
Verifies:
- Enriched report_summary fields (artist, album, year, disc_number, disc_total,
  drive_letter, finished_at, tracks_done, tracks_total, outcome, rip_id, sas_available).
- Clean fallback when artist/album metadata are absent.
- Anti-chronological ordering (newest first) and strict 20-entry cap.
- Inclusion of aborted_kept and aborted_deleted outcomes.
- Clearing via POST /api/cd-rip/session-history/clear and exposure in GET /api/cd/rip/status
  and GET /api/cd-rip/session-history.
- Zero disk persistence for session history (no history file created on disk).
"""

from __future__ import annotations

import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.app import app
from backend.cd_ripper_pkg.discid_toc import LEADOUT_TRACK_NUMBER, lba_to_msf
from backend.cd_ripper_pkg.extractor import SECTOR_PCM_BYTES
from backend.cd_ripper_pkg.service import (
    SESSION_HISTORY_MAX_ENTRIES,
    ActiveRipJob,
    CdRipperManager,
    cd_ripper_manager,
)
from backend.cd_ripper_pkg.win32_ioctl import (
    TRACK_MODE_CDDA,
    CdReadCancelledError,
    DriveInfo,
    FullToc,
    RawToc,
    RawTocTrack,
)


def _make_toc(sectors_per_track: list[int]) -> RawToc:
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


class _MockTransport:
    def __init__(
        self,
        sectors_per_track: list[int],
        *,
        fail_lba_from: int | None = None,
        delay_sec: float = 0.0,
    ) -> None:
        self._toc = _make_toc(sectors_per_track)
        self._total = sum(sectors_per_track)
        self._fail_lba_from = fail_lba_from
        self._delay_sec = delay_sec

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

    def set_drive_speed(self, handle: Any, speed_x: int | None = None, timeout_ms: int = 3000) -> bool:
        return True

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
            raise CdReadCancelledError("Cancelled in mock transport")
        if self._delay_sec > 0:
            time.sleep(self._delay_sec)
            if cancel_event is not None and cancel_event.is_set():
                raise CdReadCancelledError("Cancelled during delay")
        if self._fail_lba_from is not None and lba >= self._fail_lba_from:
            raise OSError("Simulated unreadable scratched sector")
        return bytes(count * SECTOR_PCM_BYTES)


def _wait_until(pred: Any, timeout: float = 15.0, interval: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(interval)
    return False


class TestCdSessionHistory(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="ss_cd_hist_"))
        self._orig_transport = cd_ripper_manager.transport
        self._orig_temp_dir = cd_ripper_manager._custom_temp_dir
        cd_ripper_manager.clear_session_history()

    def tearDown(self) -> None:
        cd_ripper_manager.set_transport(self._orig_transport)
        cd_ripper_manager._custom_temp_dir = self._orig_temp_dir
        cd_ripper_manager.clear_session_history()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_enriched_report_fields_and_fallback_metadata(self) -> None:
        mgr = CdRipperManager(transport=_MockTransport([12, 12]), temp_dir=self._tmp)

        # 1. Full metadata multi-disc rip
        res1 = mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            artist="Daft Punk",
            album="Discovery",
            year="2001",
            disc_number=1,
            total_discs=2,
            fetch_cover=False,
        )
        self.assertTrue(res1["success"])
        self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))

        st1 = mgr.get_status("Z:")
        job1 = st1["job"]
        rep1 = job1["report_summary"]
        self.assertEqual(rep1["rip_id"], res1["task_id"])
        self.assertEqual(rep1["artist"], "Daft Punk")
        self.assertEqual(rep1["album"], "Discovery")
        self.assertEqual(rep1["year"], "2001")
        self.assertEqual(rep1["disc_number"], 1)
        self.assertEqual(rep1["disc_total"], 2)
        self.assertEqual(rep1["drive_letter"], "Z:")
        self.assertEqual(rep1["tracks_done"], 2)
        self.assertEqual(rep1["tracks_total"], 2)
        self.assertEqual(rep1["outcome"], "perfect")
        self.assertTrue(rep1["sas_available"])
        self.assertTrue(bool(rep1["finished_at"]))
        self.assertTrue(bool(rep1["sas_folder_name"]))

        # 2. Rip without artist/album/year metadata -> clean fallback (None)
        res2 = mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            artist=None,
            album=None,
            year=None,
            disc_number=1,
            total_discs=1,
            fetch_cover=False,
        )
        self.assertTrue(res2["success"])
        self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))

        st2 = mgr.get_status("Z:")
        rep2 = st2["job"]["report_summary"]
        self.assertIsNone(rep2["artist"])
        self.assertIsNone(rep2["album"])
        self.assertIsNone(rep2["year"])
        self.assertEqual(rep2["drive_letter"], "Z:")
        self.assertEqual(rep2["tracks_done"], 2)
        self.assertEqual(rep2["tracks_total"], 2)
        self.assertEqual(rep2["outcome"], "perfect")

        # Anti-chronological order in session_history
        hist = st2["session_history"]
        self.assertEqual(len(hist), 2)
        self.assertEqual(hist[0]["rip_id"], res2["task_id"])
        self.assertEqual(hist[1]["rip_id"], res1["task_id"])

        # Zero session-history file created on disk
        history_files = [
            p for p in self._tmp.rglob("*")
            if "history" in p.name.lower() or "session" in p.name.lower()
        ]
        self.assertEqual(history_files, [])

    def test_aborted_kept_and_aborted_deleted_recorded_in_ram_history(self) -> None:
        # Track 1 succeeds (12 sectors), track 2 fails immediately -> triggers error pause
        mgr = CdRipperManager(
            transport=_MockTransport([12, 20], fail_lba_from=12),
            temp_dir=self._tmp,
        )

        # Case A: abort_keep_done -> aborted_kept
        res_keep = mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            artist="Pink Floyd",
            album="Wish You Were Here",
            fetch_cover=False,
        )
        self.assertTrue(
            _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error")
        )
        prompt_a = mgr.get_status("Z:")["job"]["error_prompt"]
        mgr.submit_decision(
            action="abort_keep_done",
            drive_letter="Z:",
            prompt_id=prompt_a["prompt_id"],
        )
        self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))

        # Case B: stop_and_delete -> aborted_deleted
        res_del = mgr.start_rip(
            drive_letter="Z:",
            audio_format="wav",
            rip_mode="standard",
            artist="Massive Attack",
            album="Mezzanine",
            fetch_cover=False,
        )
        self.assertTrue(
            _wait_until(lambda: (mgr.get_status("Z:").get("job") or {}).get("state") == "paused_on_error")
        )
        prompt_b = mgr.get_status("Z:")["job"]["error_prompt"]
        mgr.submit_decision(
            action="stop_and_delete",
            drive_letter="Z:",
            prompt_id=prompt_b["prompt_id"],
        )
        self.assertTrue(_wait_until(lambda: not mgr.get_status("Z:")["active"]))

        hist = mgr.get_session_history()
        self.assertEqual(len(hist), 2)

        # Newest first: aborted_deleted then aborted_kept
        e_del = hist[0]
        self.assertEqual(e_del["rip_id"], res_del["task_id"])
        self.assertEqual(e_del["outcome"], "aborted_deleted")
        self.assertFalse(e_del["sas_available"])
        self.assertIsNone(e_del["output_album_dir"])
        self.assertEqual(e_del["tracks_done"], 1)
        self.assertEqual(e_del["tracks_total"], 2)

        e_keep = hist[1]
        self.assertEqual(e_keep["rip_id"], res_keep["task_id"])
        self.assertEqual(e_keep["outcome"], "aborted_kept")
        self.assertTrue(e_keep["sas_available"])
        self.assertIsNotNone(e_keep["output_album_dir"])
        self.assertEqual(e_keep["tracks_done"], 1)
        self.assertEqual(e_keep["tracks_total"], 2)

    def test_cap_20_entries_antichronological_and_api_clear(self) -> None:
        cd_ripper_manager.set_transport(_MockTransport([8]))
        cd_ripper_manager._custom_temp_dir = self._tmp

        for idx in range(1, 26):
            job = ActiveRipJob(
                task_id=f"rip_{idx:03d}",
                drive_letter="Z:",
                album=f"Album {idx}",
                artist=f"Artist {idx}",
                year="2020",
                has_explicit_album=True,
                audio_format="wav",
                rip_mode="standard",
                disc_number=1,
                total_discs=1,
                total_tracks=10,
                output_album_dir=str(self._tmp / f"Album {idx}"),
            )
            summary = cd_ripper_manager._build_enriched_report_summary(
                job,
                status="perfect",
                outcome="perfect",
                sectors_clean=1000,
                sectors_corrected=0,
                sectors_unreadable=0,
                tracks_done=10,
                tracks_total=10,
                sas_available=True,
            )
            cd_ripper_manager._record_session_history(summary)

        client = TestClient(app)

        # GET /api/cd-rip/session-history
        resp_hist = client.get("/api/cd-rip/session-history")
        self.assertEqual(resp_hist.status_code, 200)
        body_hist = resp_hist.json()
        self.assertEqual(body_hist["count"], SESSION_HISTORY_MAX_ENTRIES)
        self.assertEqual(len(body_hist["entries"]), 20)
        self.assertEqual(body_hist["entries"][0]["rip_id"], "rip_025")
        self.assertEqual(body_hist["entries"][-1]["rip_id"], "rip_006")

        # GET /api/cd/rip/status includes session_history
        resp_st = client.get("/api/cd/rip/status")
        self.assertEqual(resp_st.status_code, 200)
        self.assertEqual(len(resp_st.json()["session_history"]), 20)

        # POST /api/cd-rip/session-history/clear empties RAM history
        resp_clr = client.post("/api/cd-rip/session-history/clear")
        self.assertEqual(resp_clr.status_code, 200)
        self.assertTrue(resp_clr.json()["success"])
        self.assertEqual(resp_clr.json()["cleared"], 20)
        self.assertEqual(resp_clr.json()["count"], 0)

        resp_after = client.get("/api/cd-rip/session-history")
        self.assertEqual(resp_after.status_code, 200)
        self.assertEqual(resp_after.json()["count"], 0)
        self.assertEqual(resp_after.json()["entries"], [])

        # Confirm zero files were written to temp dir for session history
        self.assertEqual(list(self._tmp.rglob("*")), [])

    def test_prune_session_history_on_export(self) -> None:
        from unittest.mock import patch
        from backend.config import config

        mono_dir = self._tmp / "Daft Punk - Homework"
        box_dir = self._tmp / "Pink Floyd - The Wall"
        renamed_dir = self._tmp / "Muse - Origin"
        other_dir = self._tmp / "Air - Moon Safari"
        for d in (mono_dir, box_dir, renamed_dir, other_dir):
            d.mkdir(parents=True, exist_ok=True)

        entries = [
            {"rip_id": "mono_1", "artist": "Daft Punk", "album": "Homework", "disc_number": 1, "output_album_dir": str(mono_dir)},
            {"rip_id": "box_1", "artist": "Pink Floyd", "album": "The Wall", "disc_number": 1, "output_album_dir": str(box_dir)},
            {"rip_id": "box_2", "artist": "Pink Floyd", "album": "The Wall", "disc_number": 2, "output_album_dir": str(box_dir / "CD 2")},
            {"rip_id": "box_3", "artist": "Pink Floyd", "album": "The Wall", "disc_number": 3, "output_album_dir": str(box_dir)},
            {"rip_id": "ren_1", "artist": "Muse", "album": "Origin", "disc_number": 1, "output_album_dir": str(renamed_dir)},
            {"rip_id": "other_1", "artist": "Air", "album": "Moon Safari", "disc_number": 1, "output_album_dir": str(other_dir)},
            {"rip_id": "nopath_1", "artist": "NoPath", "album": "Live", "disc_number": 1, "output_album_dir": None},
            {"rip_id": "nopath_2", "artist": "NoPath", "album": "Live", "disc_number": 2, "output_album_dir": None},
        ]
        for e in entries:
            cd_ripper_manager._record_session_history(e)

        # 1. Export mono -> 1 entree retiree
        removed = cd_ripper_manager.prune_session_history(album_dir=str(mono_dir) + "\\")
        self.assertEqual(removed, 1)
        self.assertNotIn("mono_1", [x["rip_id"] for x in cd_ripper_manager.get_session_history()])

        # 2. Export coffret 3 CD fusionne -> les 3 entrees retirees d'un coup
        removed_box = cd_ripper_manager.prune_session_history(album_dir=str(box_dir))
        self.assertEqual(removed_box, 3)
        remaining_ids = [x["rip_id"] for x in cd_ripper_manager.get_session_history()]
        for rid in ("box_1", "box_2", "box_3"):
            self.assertNotIn(rid, remaining_ids)

        # 3. Album renomme dans le Sas mais meme chemin source -> retire
        removed_ren = cd_ripper_manager.prune_session_history(
            album_dir=str(renamed_dir),
            artist="Muse",
            album="Origin of Symmetry (Remaster)",
        )
        self.assertEqual(removed_ren, 1)
        self.assertNotIn("ren_1", [x["rip_id"] for x in cd_ripper_manager.get_session_history()])

        # 4. Repli (artist, album, disc_number) sur entree sans chemin -> ne retire que CD 1
        removed_np = cd_ripper_manager.prune_session_history(
            album_dir=None, artist="nopath", album="live", disc_number=1
        )
        self.assertEqual(removed_np, 1)
        remaining_ids = [x["rip_id"] for x in cd_ripper_manager.get_session_history()]
        self.assertNotIn("nopath_1", remaining_ids)
        self.assertIn("nopath_2", remaining_ids)

        # 5. Export en echec ou FILE_COLLISION via /api/album/export -> rien retire, autre album conserve
        client = TestClient(app)
        orig_temp = config.temp_download_dir
        try:
            config.temp_download_dir = str(self._tmp)
            with patch(
                "backend.routers.workshop_albums_router.export_album",
                return_value={"success": False, "error_code": "FILE_COLLISION", "copy_errors": 0},
            ):
                resp = client.post("/api/album/export", json={"album_dir": str(other_dir), "delete_temp": True})
            self.assertEqual(resp.status_code, 200)
            self.assertFalse(resp.json()["success"])
            self.assertIn("other_1", [x["rip_id"] for x in cd_ripper_manager.get_session_history()])

            with patch(
                "backend.routers.workshop_albums_router.export_album",
                return_value={"success": True, "copy_errors": 0, "artist": "Air", "album": "Moon Safari"},
            ):
                resp_ok = client.post("/api/album/export", json={"album_dir": str(other_dir), "delete_temp": True})
            self.assertEqual(resp_ok.status_code, 200)
            self.assertTrue(resp_ok.json()["success"])
            remaining_final = [x["rip_id"] for x in cd_ripper_manager.get_session_history()]
            self.assertNotIn("other_1", remaining_final)
            self.assertIn("nopath_2", remaining_final)
        finally:
            config.temp_download_dir = orig_temp


if __name__ == "__main__":
    unittest.main()
