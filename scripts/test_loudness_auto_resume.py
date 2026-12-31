"""Tests unitaires mockés pour la reprise automatique de l'analyse ReplayGain / LUFS."""

from __future__ import annotations

import asyncio
import json
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch

import backend.app as app_module
import backend.config as cfg_module
import backend.loudness_analyzer as la_module
from backend.config import AppConfig
from backend.loudness_analyzer import LoudnessAnalyzer


class _FakeLoudnessDB:
    """Base SQLite factice en mémoire pour isoler totalement le worker LUFS."""

    def __init__(self, tracks=None):
        self._tracks = list(tracks or [])
        self.updated = []

    def get_tracks_missing_loudness(self, force: bool = False):
        return list(self._tracks)

    def update_track_loudness(self, path: str, lufs: float, gain_db: float):
        self.updated.append((path, lufs, gain_db))
        return True

    def get_loudness_stats(self):
        total = len(self._tracks)
        analyzed = len(self.updated)
        return {"total": total, "analyzed": analyzed, "pending": max(0, total - analyzed)}


class TestLoudnessAutoResume(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.cfg_path = self.tmp_dir / "config.json"
        self.test_cfg = AppConfig(audio_lufs_enabled=True, audio_lufs_scan_resume=False)

    def tearDown(self):
        self._tmp.cleanup()

    def _save_to_tmp(self, cfg: AppConfig):
        self.cfg_path.write_text(
            json.dumps(cfg.dict(), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

    def test_1_start_scan_persists_resume_true(self):
        """start_scan() doit persister audio_lufs_scan_resume = True."""
        started = threading.Event()
        release = threading.Event()
        dummy_track = self.tmp_dir / "track1.mp3"
        dummy_track.write_bytes(b"fake")
        fake_db = _FakeLoudnessDB([{"path": str(dummy_track)}])

        def _fake_analyze(*args, **kwargs):
            started.set()
            release.wait(timeout=2.0)
            return {"lufs": -14.0, "gain_db": 0.0, "input_tp": -1.5}

        with patch.object(la_module, "config", self.test_cfg), \
             patch.object(la_module, "save_config", side_effect=self._save_to_tmp) as mock_save, \
             patch.object(la_module, "analyze_track_file", side_effect=_fake_analyze):
            worker = LoudnessAnalyzer(db=fake_db, pause_between_tracks=0.0)
            worker.start_scan()
            self.assertTrue(started.wait(timeout=2.0))
            self.assertTrue(self.test_cfg.audio_lufs_scan_resume)
            self.assertTrue(mock_save.called)
            persisted = json.loads(self.cfg_path.read_text(encoding="utf-8"))
            self.assertTrue(persisted["audio_lufs_scan_resume"])
            release.set()
            worker.stop(wait=True, timeout=2.0, clear_resume=False)

    def test_2_shutdown_stop_keeps_resume_true(self):
        """Un arrêt shutdown (clear_resume=False) stoppe le worker sans effacer le drapeau."""
        started = threading.Event()
        release = threading.Event()
        dummy_track = self.tmp_dir / "track2.mp3"
        dummy_track.write_bytes(b"fake")
        fake_db = _FakeLoudnessDB([{"path": str(dummy_track)}])

        worker = LoudnessAnalyzer(db=fake_db, pause_between_tracks=0.0)

        def _fake_analyze(*args, **kwargs):
            started.set()
            worker._stop_event.wait(timeout=2.0)
            return {"lufs": -15.0, "gain_db": 1.0, "input_tp": -1.2}

        with patch.object(la_module, "config", self.test_cfg), \
             patch.object(la_module, "save_config", side_effect=self._save_to_tmp), \
             patch.object(la_module, "analyze_track_file", side_effect=_fake_analyze):
            worker.start_scan()
            self.assertTrue(started.wait(timeout=2.0))
            status = worker.stop(wait=True, timeout=2.0, clear_resume=False)
            self.assertFalse(status["running"])
            self.assertTrue(self.test_cfg.audio_lufs_scan_resume)
            persisted = json.loads(self.cfg_path.read_text(encoding="utf-8"))
            self.assertTrue(persisted["audio_lufs_scan_resume"])

    def test_3_startup_auto_resume_conditions(self):
        """La reprise au démarrage ne se déclenche que si resume=True et enabled=True."""
        mock_analyzer = MagicMock()

        # Cas 3a : resume=True et enabled=True -> appelle start_scan()
        cfg_ok = AppConfig(audio_lufs_enabled=True, audio_lufs_scan_resume=True)
        with patch.object(app_module, "config", cfg_ok), \
             patch.object(app_module, "loudness_analyzer", mock_analyzer):
            resumed = asyncio.run(app_module._delayed_loudness_auto_resume(delay_seconds=0.0))
            self.assertTrue(resumed)
            mock_analyzer.start_scan.assert_called_once_with()

        # Cas 3b : enabled=False -> ne lance rien
        mock_analyzer.reset_mock()
        cfg_disabled = AppConfig(audio_lufs_enabled=False, audio_lufs_scan_resume=True)
        with patch.object(app_module, "config", cfg_disabled), \
             patch.object(app_module, "loudness_analyzer", mock_analyzer):
            resumed = asyncio.run(app_module._delayed_loudness_auto_resume(delay_seconds=0.0))
            self.assertFalse(resumed)
            mock_analyzer.start_scan.assert_not_called()

        # Cas 3c : resume=False -> ne lance rien
        mock_analyzer.reset_mock()
        cfg_no_resume = AppConfig(audio_lufs_enabled=True, audio_lufs_scan_resume=False)
        with patch.object(app_module, "config", cfg_no_resume), \
             patch.object(app_module, "loudness_analyzer", mock_analyzer):
            resumed = asyncio.run(app_module._delayed_loudness_auto_resume(delay_seconds=0.0))
            self.assertFalse(resumed)
            mock_analyzer.start_scan.assert_not_called()

    def test_4_manual_stop_clears_resume_false(self):
        """Un arrêt manuel (clear_resume=True) remet audio_lufs_scan_resume à False."""
        started = threading.Event()
        release = threading.Event()
        dummy_track = self.tmp_dir / "track4.mp3"
        dummy_track.write_bytes(b"fake")
        fake_db = _FakeLoudnessDB([{"path": str(dummy_track)}])

        worker = LoudnessAnalyzer(db=fake_db, pause_between_tracks=0.0)

        def _fake_analyze(*args, **kwargs):
            started.set()
            worker._stop_event.wait(timeout=2.0)
            return {"lufs": -14.0, "gain_db": 0.0, "input_tp": -1.5}

        with patch.object(la_module, "config", self.test_cfg), \
             patch.object(la_module, "save_config", side_effect=self._save_to_tmp), \
             patch.object(la_module, "analyze_track_file", side_effect=_fake_analyze):
            worker.start_scan()
            self.assertTrue(started.wait(timeout=2.0))
            status = worker.stop(wait=True, timeout=2.0, clear_resume=True)
            self.assertFalse(status["running"])
            self.assertFalse(self.test_cfg.audio_lufs_scan_resume)
            persisted = json.loads(self.cfg_path.read_text(encoding="utf-8"))
            self.assertFalse(persisted["audio_lufs_scan_resume"])

    def test_5_natural_completion_clears_resume_false(self):
        """La fin naturelle du worker (0 piste restante) remet audio_lufs_scan_resume à False."""
        fake_db = _FakeLoudnessDB([])

        with patch.object(la_module, "config", self.test_cfg), \
             patch.object(la_module, "save_config", side_effect=self._save_to_tmp):
            worker = LoudnessAnalyzer(db=fake_db, pause_between_tracks=0.0)
            worker.start_scan()
            if worker._thread is not None:
                worker._thread.join(timeout=2.0)
            self.assertFalse(worker.get_status()["running"])
            self.assertFalse(self.test_cfg.audio_lufs_scan_resume)
            persisted = json.loads(self.cfg_path.read_text(encoding="utf-8"))
            self.assertFalse(persisted["audio_lufs_scan_resume"])


if __name__ == "__main__":
    unittest.main()
