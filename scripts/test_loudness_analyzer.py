"""
Suite de tests unitaires isolés pour l'analyseur ReplayGain / LUFS v8.0
(`backend/loudness_analyzer.py` + helpers SQLite `backend/db.py`).

100 % isolé dans tempfile.TemporaryDirectory, `ffmpeg` mocké, zéro appel réseau,
zéro pollution des données utilisateur.
"""

import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import loudness_analyzer as la_mod
from backend.db import (
    SoundStashDB,
    get_loudness_stats,
    get_track_loudness,
    get_tracks_missing_loudness,
    normalize_db_path,
    update_track_loudness,
)


SAMPLE_LOUDNORM_STDERR = """
[Parsed_loudnorm_0 @ 000001] 
{
    "input_i" : "-18.40",
    "input_tp" : "-2.50",
    "input_lra" : "6.80",
    "input_thresh" : "-28.90",
    "output_i" : "-14.00",
    "output_tp" : "-1.50",
    "output_lra" : "6.40",
    "output_thresh" : "-24.50",
    "normalization_type" : "dynamic",
    "target_offset" : "0.00"
}
"""

SAMPLE_HOT_PEAK_STDERR = """
[Parsed_loudnorm_0 @ 000002]
{
    "input_i" : "-22.00",
    "input_tp" : "-2.00",
    "input_lra" : "10.00",
    "input_thresh" : "-32.00"
}
"""


class TestLoudnessAnalyzer(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_lufs_test_")
        self.root = Path(self._tmpdir.name)
        self.db = SoundStashDB(self.root / "soundstash.db")

    def tearDown(self):
        try:
            self.db.close_all_connections()
        finally:
            self._tmpdir.cleanup()

    # ------------------------------------------------------------------
    # 1. Parsing JSON loudnorm, calcul gain_db, garde True Peak & bornes [-12, +12]
    # ------------------------------------------------------------------
    def test_01_parse_loudnorm_and_gain_computation_with_true_peak_guard(self):
        parsed = la_mod.parse_loudnorm_output(SAMPLE_LOUDNORM_STDERR)
        self.assertIsNotNone(parsed)
        self.assertAlmostEqual(parsed["lufs"], -18.4, places=2)
        self.assertAlmostEqual(parsed["input_tp"], -2.5, places=2)

        # Sans clipping : target -14 - (-18.4) = +4.4, mais garde TP: -1.0 - (-2.5) = +1.5 dB
        gain_guarded = la_mod.compute_gain_db(-18.4, target_lufs=-14.0, input_tp=-2.5)
        self.assertAlmostEqual(gain_guarded, 1.5, places=2)

        # Sans input_tp : target -14 - (-18.4) = +4.4 dB
        gain_unguarded = la_mod.compute_gain_db(-18.4, target_lufs=-14.0, input_tp=None)
        self.assertAlmostEqual(gain_unguarded, 4.4, places=2)

        # Piste très forte (-5 LUFS) -> gain négatif (-9 dB vers -14)
        gain_neg = la_mod.compute_gain_db(-5.0, target_lufs=-14.0, input_tp=-0.5)
        self.assertAlmostEqual(gain_neg, -9.0, places=2)

        # Bornes strictes [-12.0, +12.0] dB
        self.assertEqual(la_mod.compute_gain_db(-40.0, target_lufs=-14.0, input_tp=-30.0), 12.0)
        self.assertEqual(la_mod.compute_gain_db(2.0, target_lufs=-14.0, input_tp=0.0), -12.0)

        # Valeur silence (-inf) rejetée proprement
        silent_stderr = '{ "input_i" : "-inf", "input_tp" : "-inf" }'
        self.assertIsNone(la_mod.parse_loudnorm_output(silent_stderr))

        # Repli ebur128 supporté
        ebur_stderr = "Summary:\n  Integrated loudness:\n    I:         -16.3 LUFS\n  True peak:\n    Peak:      -1.8 dBFS\n"
        parsed_ebur = la_mod.parse_loudnorm_output(ebur_stderr)
        self.assertIsNotNone(parsed_ebur)
        self.assertAlmostEqual(parsed_ebur["lufs"], -16.3, places=2)
        self.assertAlmostEqual(parsed_ebur["input_tp"], -1.8, places=2)

    # ------------------------------------------------------------------
    # 2. Persistance SQLite (update/get/missing/stats) & préservation post-réindexation
    # ------------------------------------------------------------------
    def test_02_sqlite_loudness_helpers_and_reindex_preservation(self):
        folder = str(self.root / "Music" / "Daft Punk" / "RAM")
        p1 = str(Path(folder) / "01 Give Life Back to Music.m4a")
        p2 = str(Path(folder) / "02 The Game of Love.m4a")

        self.db.upsert_tracks_batch([
            {"path": p1, "title": "Give Life Back to Music", "artist": "Daft Punk", "album": "RAM", "folder_path": folder},
            {"path": p2, "title": "The Game of Love", "artist": "Daft Punk", "album": "RAM", "folder_path": folder},
        ])

        stats0 = get_loudness_stats(db=self.db)
        self.assertEqual(stats0, {"total": 2, "analyzed": 0, "pending": 2})
        self.assertEqual(len(get_tracks_missing_loudness(db=self.db)), 2)

        ok = update_track_loudness(p1, -15.2, 1.2, db=self.db)
        self.assertTrue(ok)
        row = get_track_loudness(p1, db=self.db)
        self.assertIsNotNone(row)
        self.assertAlmostEqual(row["lufs"], -15.2, places=2)
        self.assertAlmostEqual(row["gain_db"], 1.2, places=2)

        stats1 = get_loudness_stats(db=self.db)
        self.assertEqual(stats1, {"total": 2, "analyzed": 1, "pending": 1})
        missing = get_tracks_missing_loudness(db=self.db)
        self.assertEqual(len(missing), 1)
        self.assertEqual(missing[0]["path"], normalize_db_path(p2))

        # Ré-indexation de p1 sans lufs/gain_db -> doit préserver les valeurs SQLite
        self.db.upsert_tracks_batch([
            {"path": p1, "title": "Give Life Back to Music (2013)", "artist": "Daft Punk", "album": "RAM", "folder_path": folder}
        ])
        row_after = get_track_loudness(p1, db=self.db)
        self.assertAlmostEqual(row_after["lufs"], -15.2, places=2)
        self.assertAlmostEqual(row_after["gain_db"], 1.2, places=2)

    # ------------------------------------------------------------------
    # 3. Tolérance échec/timeout FFmpeg, fichier manquant & arrêt propre worker stop()
    # ------------------------------------------------------------------
    def test_03_worker_tolerates_timeout_errors_missing_files_and_stops_cleanly(self):
        folder = self.root / "Music" / "Air" / "Moon Safari"
        folder.mkdir(parents=True, exist_ok=True)
        good_f = folder / "01 La Femme d'Argent.m4a"
        timeout_f = folder / "02 Sexy Boy.m4a"
        bad_rc_f = folder / "03 All I Need.m4a"
        missing_f = folder / "04 Missing Track.m4a"

        good_f.write_bytes(b"FAKE_GOOD")
        timeout_f.write_bytes(b"FAKE_TIMEOUT")
        bad_rc_f.write_bytes(b"FAKE_BAD_RC")
        # missing_f volontairement absent du disque

        self.db.upsert_tracks_batch([
            {"path": str(good_f), "title": "La Femme d'Argent", "artist": "Air", "album": "Moon Safari", "folder_path": str(folder)},
            {"path": str(timeout_f), "title": "Sexy Boy", "artist": "Air", "album": "Moon Safari", "folder_path": str(folder)},
            {"path": str(bad_rc_f), "title": "All I Need", "artist": "Air", "album": "Moon Safari", "folder_path": str(folder)},
            {"path": str(missing_f), "title": "Missing Track", "artist": "Air", "album": "Moon Safari", "folder_path": str(folder)},
        ])

        def fake_run(cmd, **kwargs):
            in_file = cmd[cmd.index("-i") + 1]
            if in_file.endswith("02 Sexy Boy.m4a"):
                raise subprocess.TimeoutExpired(cmd=cmd, timeout=30)
            if in_file.endswith("03 All I Need.m4a"):
                return subprocess.CompletedProcess(cmd, returncode=1, stdout="", stderr="Invalid data")
            return subprocess.CompletedProcess(cmd, returncode=0, stdout="", stderr=SAMPLE_HOT_PEAK_STDERR)

        analyzer = la_mod.LoudnessAnalyzer(db=self.db, ffmpeg_path="ffmpeg", pause_between_tracks=0.0)
        with mock.patch.object(la_mod.subprocess, "run", side_effect=fake_run):
            analyzer.start_scan(force=False, target_lufs=-14.0)
            # Attendre fin du worker
            deadline = time.time() + 5.0
            while analyzer.get_status()["running"] and time.time() < deadline:
                time.sleep(0.02)

        st = analyzer.get_status()
        self.assertFalse(st["running"])
        self.assertEqual(st["total"], 4)
        self.assertEqual(st["analyzed"], 1)
        self.assertEqual(st["pending"], 3)
        self.assertIsNone(st["last_error"])

        # Pour SAMPLE_HOT_PEAK_STDERR : input_i=-22, input_tp=-2 -> raw gain=+8.0, TP guard=-1-(-2)=+1.0 -> gain_db=1.0
        good_row = get_track_loudness(good_f, db=self.db)
        self.assertAlmostEqual(good_row["lufs"], -22.0, places=2)
        self.assertAlmostEqual(good_row["gain_db"], 1.0, places=2)

    def test_04_worker_stop_interrupts_cleanly(self):
        folder = self.root / "Music" / "StopTest"
        folder.mkdir(parents=True, exist_ok=True)
        tracks = []
        for i in range(10):
            f = folder / f"{i:02d}_track.m4a"
            f.write_bytes(b"FAKE")
            tracks.append({"path": str(f), "title": f"T{i}", "artist": "A", "album": "B", "folder_path": str(folder)})
        self.db.upsert_tracks_batch(tracks)

        first_started = threading.Event()

        def slow_run(cmd, **kwargs):
            first_started.set()
            time.sleep(0.05)
            return subprocess.CompletedProcess(cmd, returncode=0, stdout="", stderr=SAMPLE_LOUDNORM_STDERR)

        analyzer = la_mod.LoudnessAnalyzer(db=self.db, ffmpeg_path="ffmpeg", pause_between_tracks=0.2)
        with mock.patch.object(la_mod.subprocess, "run", side_effect=slow_run):
            analyzer.start_scan(force=False, target_lufs=-16.0)
            self.assertTrue(first_started.wait(timeout=2.0))
            stopped = analyzer.stop(wait=True, timeout=2.0)

        self.assertFalse(stopped["running"])
        self.assertLess(stopped["analyzed"], 10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
