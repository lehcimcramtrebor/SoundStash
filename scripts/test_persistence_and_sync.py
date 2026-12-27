"""
Suite de tests unitaires isolés pour le durcissement de la persistance JSON,
des playlists, de la synchronisation disque et de la tolérance Windows.

100 % isolé dans tempfile.TemporaryDirectory : zéro appel réseau, zéro pollution utilisateur.
"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import library_sync, playback_stats as ps_mod, playlist_manager as pm_mod, video_sync


class _FakeCfg:
    """Configuration minimale isolée pointant vers un répertoire temporaire."""

    def __init__(self, root: Path):
        self.library_dir = str(root / "library")
        self.video_dir = str(root / "videos")
        self.temp_download_dir = str(root / "temp_downloads")
        self.portable_storage = True
        self.naming_pattern = "{track:02d} {title}"
        Path(self.library_dir).mkdir(parents=True, exist_ok=True)
        Path(self.video_dir).mkdir(parents=True, exist_ok=True)
        Path(self.temp_download_dir).mkdir(parents=True, exist_ok=True)


class TestPersistenceAndSyncHardening(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="soundstash_persist_test_")
        self.root = Path(self._tmp.name)
        self.cfg = _FakeCfg(self.root)

    def tearDown(self):
        self._tmp.cleanup()

    # ── 1. JSON corrompu / tronqué -> sauvegarde .corrupt.bak + récupération ──

    def test_01_playback_stats_corrupt_json_backup_and_recovery(self):
        stats_path = self.root / "library" / ".soundstash" / "playback_stats.json"
        stats_path.parent.mkdir(parents=True, exist_ok=True)
        corrupt_payload = '{"broken_key": {"play_count": '
        stats_path.write_text(corrupt_payload, encoding="utf-8")

        mgr = ps_mod.PlaybackStatsManager(cfg=self.cfg)
        self.assertEqual(mgr.get_stats(), {})

        bak_path = stats_path.with_name(stats_path.name + ".corrupt.bak")
        self.assertTrue(bak_path.is_file(), "Le fichier .corrupt.bak doit être créé")
        self.assertEqual(bak_path.read_text(encoding="utf-8"), corrupt_payload)

        # Une nouvelle écoute doit réécrire un JSON parfaitement sain
        track = self.root / "library" / "Artist" / "Album" / "01 Track.mp3"
        track.parent.mkdir(parents=True, exist_ok=True)
        track.write_bytes(b"ID3test-audio-data")
        entry = mgr.record_play(str(track), title="Track", artist="Artist", album="Album")
        self.assertEqual(entry["play_count"], 1)
        self.assertTrue(stats_path.is_file())
        loaded = json.loads(stats_path.read_text(encoding="utf-8"))
        self.assertIsInstance(loaded, dict)
        self.assertEqual(len(loaded), 1)

    def test_02_playlist_corrupt_json_backup_and_healthy_kept(self):
        mgr = pm_mod.PlaylistManager(cfg=self.cfg)
        good = mgr.create_playlist("Ma Playlist Saine", items=[])
        bad_file = mgr.playlists_dir / "pl_corrupt_test.json"
        bad_file.write_text("{truncated json", encoding="utf-8")
        empty_file = mgr.playlists_dir / "pl_empty_test.json"
        empty_file.write_text("   \n ", encoding="utf-8")

        listed = mgr.list_playlists(library_albums=[])
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["id"], good["id"])

        self.assertTrue(bad_file.with_name(bad_file.name + ".corrupt.bak").is_file())
        self.assertTrue(empty_file.with_name(empty_file.name + ".corrupt.bak").is_file())
        self.assertFalse(bad_file.exists())
        self.assertFalse(empty_file.exists())

    def test_03_sync_fingerprint_corrupt_backup_and_atomic_save(self):
        fp_file = self.root / ".sync_fingerprint.json"
        fp_file.write_text("NOT_JSON!!!", encoding="utf-8")

        with mock.patch.object(library_sync, "_FINGERPRINT_FILE", fp_file):
            loaded = library_sync._load_persisted_fingerprint()
            self.assertIsNone(loaded)
            self.assertTrue(fp_file.with_name(fp_file.name + ".corrupt.bak").is_file())

            sample_fp = (("ArtistA", ("Album1",)),)
            library_sync._save_persisted_fingerprint(sample_fp)
            self.assertTrue(fp_file.is_file())
            reloaded = library_sync._load_persisted_fingerprint()
            self.assertEqual(reloaded, sample_fp)
            # Aucun .tmp résiduel
            tmps = list(self.root.glob("*.tmp.*"))
            self.assertEqual(tmps, [])

    # ── 2. Écriture atomique, retry Windows (5, 32, 33) & préservation sur échec ──

    def test_04_atomic_write_retry_winerror_33_and_preserve_on_failure(self):
        target = self.root / "atomic_target.json"
        initial = {"version": 1, "items": ["keep"]}
        ps_mod._atomic_write_json_safe(target, initial)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), initial)

        # Cas A : 2 échecs transitoires WinError 33 (lock violation) puis succès
        real_replace = os.replace
        attempts = {"n": 0}

        def flaky_replace(src, dst):
            attempts["n"] += 1
            if attempts["n"] <= 2:
                err = OSError("Sharing/lock violation")
                err.winerror = 33
                raise err
            return real_replace(src, dst)

        updated = {"version": 2, "items": ["keep", "new"]}
        with mock.patch("os.replace", side_effect=flaky_replace), mock.patch("time.sleep"):
            ps_mod._atomic_write_json_safe(target, updated)

        self.assertEqual(attempts["n"], 3)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), updated)
        self.assertEqual(list(self.root.glob(".*.tmp.*")), [])

        # Cas B : échec permanent PermissionError -> cible intacte + .tmp nettoyé
        with mock.patch("os.replace", side_effect=PermissionError("Locked")), mock.patch("time.sleep"):
            with self.assertRaises(PermissionError):
                ps_mod._atomic_write_json_safe(target, {"version": 3})

        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), updated)
        self.assertEqual(list(self.root.glob(".*.tmp.*")), [])

    # ── 3. Playlists : anti path-traversal & intégrité piste disparue ──

    def test_05_playlist_sanitization_and_missing_track_integrity(self):
        mgr = pm_mod.PlaylistManager(cfg=self.cfg)

        # Path traversal & IDs dangereux strictement rejetés
        for bad_id in ("../escape", "..\\escape", "a/b", "", "..", "CON", "NUL", "pl\x00evil", ".hidden"):
            with self.assertRaises(ValueError):
                mgr._get_playlist_path(bad_id)
            self.assertIsNone(mgr.get_playlist(bad_id))
            self.assertFalse(mgr.delete_playlist(bad_id))
            add_res = mgr.add_items(bad_id, [{"title": "X"}])
            self.assertFalse(add_res["success"])

        # Sanitisation du nom (caractères de contrôle)
        existing_track = self.root / "library" / "Daft Punk" / "Discovery" / "01 One More Time.mp3"
        existing_track.parent.mkdir(parents=True, exist_ok=True)
        existing_track.write_bytes(b"audio-bytes")
        missing_track = self.root / "library" / "Daft Punk" / "Discovery" / "02 Deleted.mp3"

        created = mgr.create_playlist(
            "  Electro\x00\n\tMix  ",
            items=[
                {"type": "audio", "title": "One More Time", "artist": "Daft Punk", "path": str(existing_track), "duration": 320},
                {"type": "audio", "title": "Deleted Track", "artist": "Daft Punk", "path": str(missing_track), "duration": 200},
            ],
        )
        self.assertEqual(created["name"], "ElectroMix")
        self.assertEqual(created["track_count"], 2)
        self.assertEqual(created["missing_count"], 1)
        self.assertEqual(created["valid_count"], 1)
        self.assertTrue(created["items"][0]["file_exists"])
        self.assertFalse(created["items"][0]["missing"])
        self.assertFalse(created["items"][1]["file_exists"])
        self.assertTrue(created["items"][1]["missing"])

        # Purge explicite des pistes disparues
        pruned = mgr.prune_missing_items(created["id"])
        self.assertIsNotNone(pruned)
        self.assertEqual(pruned["track_count"], 1)
        self.assertEqual(pruned["missing_count"], 0)

    # ── 4. Sync disque : fichier disparu en cours de scan, verrou vidéo & arrêt watcher ──

    def test_06_library_sync_survives_vanishing_file_during_scan(self):
        lib_dir = Path(self.cfg.library_dir)
        f_vanish = lib_dir / "Artist - Vanishing.mp3"
        f_survive = lib_dir / "Artist - Surviving.mp3"
        f_vanish.write_bytes(b"fake-mp3-1")
        f_survive.write_bytes(b"fake-mp3-2")

        def fake_meta(path: Path):
            if path.name == f_vanish.name:
                # Simule une suppression externe en plein scan
                path.unlink(missing_ok=True)
                raise FileNotFoundError(str(path))
            return {
                "artist": "Artist",
                "album_artist": "Artist",
                "album": "Test Album",
                "title": "Surviving",
                "track_number": "1",
            }

        with mock.patch.object(library_sync, "get_track_metadata", side_effect=fake_meta), \
             mock.patch.object(library_sync, "consolidate_album_cover", return_value=None):
            actions = library_sync.heal_loose_tracks(lib_dir)

        self.assertEqual(actions, 1)
        moved = lib_dir / "Artist" / "Test Album" / "01 Surviving.mp3"
        self.assertTrue(moved.is_file())

    def test_07_video_sync_vanishing_file_nonblocking_lock_and_subprocess_import(self):
        vid_dir = Path(self.cfg.video_dir)
        v_vanish = vid_dir / "Band - Gone (Official Video).mp4"
        v_ok = vid_dir / "Band - Stay (Official Video).mp4"
        v_vanish.write_bytes(b"fake-mp4-data-vanish")
        v_ok.write_bytes(b"fake-mp4-data-stay")

        def fake_probe(path: Path):
            if path.name == v_vanish.name:
                path.unlink(missing_ok=True)
                raise FileNotFoundError(str(path))
            return {"duration": 180.0, "width": 1920, "height": 1080}

        with mock.patch.object(video_sync, "probe_video_metadata", side_effect=fake_probe), \
             mock.patch.object(video_sync, "tag_video_file") as mock_tag:
            healed = video_sync.heal_loose_videos(vid_dir)

        self.assertEqual(healed, 1)
        expected = vid_dir / "Band" / "Stay.mp4"
        self.assertTrue(expected.is_file())
        mock_tag.assert_called_once()

        # Vérifie que subprocess est bien importé dans video_sync
        self.assertTrue(hasattr(video_sync, "subprocess"))

        # Vérifie la non-réentrée non bloquante de synchronize_videos()
        acquired = video_sync._video_sync_lock.acquire(blocking=False)
        self.assertTrue(acquired)
        try:
            t0 = time.perf_counter()
            res = video_sync.synchronize_videos()
            elapsed = time.perf_counter() - t0
            self.assertEqual(res.get("status"), "in_progress")
            self.assertLess(elapsed, 0.25, "synchronize_videos doit retourner immédiatement si déjà verrouillé")
        finally:
            video_sync._video_sync_lock.release()

    def test_08_library_watcher_stops_cleanly_without_thread_leak(self):
        watcher = library_sync.LibraryWatcher(check_interval=10.0)
        watcher.start()
        self.assertTrue(watcher.is_alive())
        t0 = time.perf_counter()
        watcher.stop(wait=True, timeout=1.5)
        elapsed = time.perf_counter() - t0
        self.assertFalse(watcher.is_alive(), "Le thread LibraryWatcher doit s'arrêter proprement")
        self.assertLess(elapsed, 1.0, "L'arrêt du watcher doit être quasi-instantané")

    def test_09_show_startup_guide_default_persistence_and_api_roundtrip(self):
        import asyncio
        from backend import config as cfg_mod
        from backend.routers import system_router
        from backend.schemas import UpdateConfigRequest

        fresh_default = cfg_mod.AppConfig()
        self.assertTrue(fresh_default.show_startup_guide, "show_startup_guide doit valoir True par défaut")

        isolated_cfg_file = self.root / "isolated_config.json"
        orig_cfg_file = cfg_mod.CONFIG_FILE
        orig_show_val = getattr(cfg_mod.config, "show_startup_guide", True)
        try:
            cfg_mod.CONFIG_FILE = isolated_cfg_file
            cfg_mod.config.show_startup_guide = True
            cfg_mod.save_config(cfg_mod.config)

            initial_get = asyncio.run(system_router.get_configuration())
            self.assertIs(initial_get.get("show_startup_guide"), True)

            upd_res = asyncio.run(
                system_router.update_configuration(UpdateConfigRequest(show_startup_guide=False))
            )
            self.assertTrue(upd_res.get("success"))
            self.assertIs(upd_res["config"]["show_startup_guide"], False)

            reloaded = cfg_mod.load_config()
            self.assertIs(reloaded.show_startup_guide, False)

            after_get = asyncio.run(system_router.get_configuration())
            self.assertIs(after_get.get("show_startup_guide"), False)
        finally:
            cfg_mod.CONFIG_FILE = orig_cfg_file
            cfg_mod.config.show_startup_guide = orig_show_val


if __name__ == "__main__":
    unittest.main(verbosity=2)
