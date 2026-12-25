"""
Tests unitaires dédiés — Lot 1 Atelier SoundStash
Valide de manière isolée (tempfile.TemporaryDirectory, 0 écriture sur les données utilisateur) :
  1. Staging caché .downloading/<task_id>/ ignoré par le scanner et le watcher jusqu'au déplacement
     atomique final + purge des orphelins au démarrage (cleanup_orphan_staging_dirs).
  2. Passe de rattrapage 2e essai (R1) : album 4 pistes où la piste 3 échoue en passe 1 (HTTP 403)
     puis réussit en R1 (web_music,web) -> 0 piste manquante, aucune modale/warning.
  3. Échec persistant après R1/R2 (incluant déclenchement R2 + cookie refresh même si has_audio=True)
     + correction check_track_gaps (Single/EP 2 pistes, dernière piste manquante via .album_meta.json).
  4. Annulation propre à la piste 2/4 (_cancelled=True) -> purge intégrale du staging (0 .part),
     uniformize_album jamais appelé, statut WS 'cancelled' (jamais 'finished' ni 'error').
  5. LibraryWatcher découplé : changement dans temp_downloads émet uniquement temp_updated,
     changement dans library_dir émet library_updated.
"""

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import config
from backend.deps import _scan_albums_in_dir
from backend.downloader import (
    DownloadManager,
    STAGING_DIR_NAME,
    cleanup_orphan_staging_dirs,
)
from backend import library_sync
from backend.tagger_pkg.album_info import (
    check_track_gaps,
    get_album_info,
    invalidate_album_cache,
)


def _make_fake_audio_file(path: Path, content: bytes = b"FAKE_M4A_DATA") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


def _make_4track_ytm_info(title: str = "Test Album", artist: str = "Test Artist") -> dict:
    return {
        "title": title,
        "artist": artist,
        "year": "2024",
        "total_tracks": 4,
        "tracks": [
            {"track_number": 1, "title": "Track One", "artist": artist, "is_available": True, "video_id": "vid_001"},
            {"track_number": 2, "title": "Track Two", "artist": artist, "is_available": True, "video_id": "vid_002"},
            {"track_number": 3, "title": "Track Three", "artist": artist, "is_available": True, "video_id": "vid_003"},
            {"track_number": 4, "title": "Track Four", "artist": artist, "is_available": True, "video_id": "vid_004"},
        ],
    }


def _extract_output_dir_from_cmd(cmd_args: list[str]) -> Path:
    idx = cmd_args.index("-o")
    out_tmpl = cmd_args[idx + 1]
    return Path(out_tmpl).parent


class TestAtelierLot1Backend(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_lot1_test_")
        self.base = Path(self._tmpdir.name)
        self.temp_dir = self.base / "temp_downloads"
        self.lib_dir = self.base / "library"
        self.temp_dir.mkdir(parents=True, exist_ok=True)
        self.lib_dir.mkdir(parents=True, exist_ok=True)

        self._orig_temp_dir = config.temp_download_dir
        self._orig_lib_dir = config.library_dir
        self._orig_lib_cb = library_sync._global_library_updated_callback
        self._orig_temp_cb = library_sync._global_temp_updated_callback

        config.temp_download_dir = str(self.temp_dir)
        config.library_dir = str(self.lib_dir)
        invalidate_album_cache(None)

    def tearDown(self):
        config.temp_download_dir = self._orig_temp_dir
        config.library_dir = self._orig_lib_dir
        library_sync.set_library_updated_callback(self._orig_lib_cb)
        library_sync.set_temp_updated_callback(self._orig_temp_cb)
        invalidate_album_cache(None)
        self._tmpdir.cleanup()

    def _new_manager(self) -> tuple[DownloadManager, list[dict]]:
        dm = DownloadManager()
        dm._retry_r1_backoff = 0.0
        dm._retry_r2_backoff = 0.0
        events: list[dict] = []

        async def _capture(evt: dict):
            events.append(evt)

        dm.set_log_callback(_capture)
        return dm, events

    # ------------------------------------------------------------------
    # 1. Staging caché .downloading/<task_id>/ + déplacement atomique + boot cleanup
    # ------------------------------------------------------------------
    def test_01_hidden_staging_ignored_until_atomic_move_and_boot_cleanup(self):
        dm, _ = self._new_manager()
        watcher = library_sync.LibraryWatcher(check_interval=1.0)
        sig_before = watcher.compute_signature(self.temp_dir)

        staging_root = self.temp_dir / STAGING_DIR_NAME / "task1234"
        staged_album = staging_root / "Daft Punk - Discovery"
        _make_fake_audio_file(staged_album / "01 One More Time.m4a")
        _make_fake_audio_file(staged_album / "02 Aerodynamic.m4a.part")

        # Invisible pour _scan_albums_in_dir ET LibraryWatcher pendant le staging
        self.assertEqual(_scan_albums_in_dir(self.temp_dir), [])
        self.assertEqual(watcher.compute_signature(self.temp_dir), sig_before)

        # Déplacement atomique final hors de .downloading/
        (staged_album / "02 Aerodynamic.m4a.part").unlink()
        _make_fake_audio_file(staged_album / "02 Aerodynamic.m4a")
        final_dir = dm._promote_staged_album(staged_album, staging_root, self.temp_dir)

        self.assertTrue(final_dir.exists())
        self.assertEqual(final_dir.parent.resolve(), self.temp_dir.resolve())
        self.assertFalse(staging_root.exists())

        scanned = _scan_albums_in_dir(self.temp_dir)
        self.assertEqual(len(scanned), 1)
        self.assertEqual(scanned[0]["name"], "Daft Punk - Discovery")
        self.assertEqual(scanned[0]["track_count"], 2)
        self.assertNotEqual(watcher.compute_signature(self.temp_dir), sig_before)

        # Purge des orphelins résiduels au boot
        orphan_a = self.temp_dir / STAGING_DIR_NAME / "crash_orphan_a" / "Album X"
        orphan_b = self.temp_dir / STAGING_DIR_NAME / "crash_orphan_b"
        _make_fake_audio_file(orphan_a / "01 Partial.m4a.part")
        orphan_b.mkdir(parents=True, exist_ok=True)
        (orphan_b / "leftover.ytdl").write_text("x", encoding="utf-8")

        purged = cleanup_orphan_staging_dirs(self.temp_dir)
        self.assertEqual(purged, 2)
        self.assertFalse((self.temp_dir / STAGING_DIR_NAME).exists())
        # L'album finalisé n'a PAS été touché par la purge
        self.assertTrue(final_dir.exists())

    # ------------------------------------------------------------------
    # 2. Passe de rattrapage 2e essai : piste 3/4 échoue en passe 1, réussit en R1
    # ------------------------------------------------------------------
    def test_02_retry_pass_r1_recovers_missing_track_zero_warning(self):
        dm, events = self._new_manager()
        ytm_info = _make_4track_ytm_info("Random Album", "Daft Artist")
        calls: list[list[str]] = []

        async def fake_run_subprocess(cmd_args, task, effective_cookies):
            calls.append(list(cmd_args))
            out_dir = _extract_output_dir_from_cmd(cmd_args)
            out_dir.mkdir(parents=True, exist_ok=True)

            if len(calls) == 1:
                # Passe 1 : pistes 1, 2, 4 réussissent ; piste 3 échoue en 403 + laisse un .part
                _make_fake_audio_file(out_dir / "01 Track One.m4a")
                _make_fake_audio_file(out_dir / "02 Track Two.m4a")
                _make_fake_audio_file(out_dir / "03 Track Three.m4a.part")
                _make_fake_audio_file(out_dir / "04 Track Four.m4a")
                return {
                    "returncode": 1,
                    "timed_out": False,
                    "cookie_expired": False,
                    "bot_detected": False,
                    "error_403_count": 1,
                    "js_challenge_failed": False,
                    "errors": ["ERROR: HTTP Error 403: Forbidden"],
                    "warnings": [],
                }
            else:
                # Passe R1 ciblée sur vid_003 : succès !
                _make_fake_audio_file(out_dir / "03 Track Three.m4a")
                return {
                    "returncode": 0,
                    "timed_out": False,
                    "cookie_expired": False,
                    "bot_detected": False,
                    "error_403_count": 0,
                    "js_challenge_failed": False,
                    "errors": [],
                    "warnings": [],
                }

        task = {
            "id": "t_retry1",
            "url": "https://music.youtube.com/playlist?list=OLAK5uy_fakealbum123",
            "title": "Random Album",
            "format": "m4a",
            "quality": "128K",
            "auto_retag": False,
            "naming_pattern": "{track:02d} {title}",
            "clean_titles": True,
            "is_playlist": False,
            "custom_album": "Random Album",
            "custom_artist": "Daft Artist",
            "custom_year": "2024",
            "ytm_info": ytm_info,
        }

        with mock.patch.object(dm, "_run_ytdlp_subprocess", side_effect=fake_run_subprocess), \
             mock.patch("backend.downloader.get_effective_cookies_file", return_value=None):
            res = asyncio.run(dm._execute_download(task))

        self.assertTrue(res["success"])
        self.assertIsNone(res["warning"])
        self.assertEqual(len(calls), 2)

        # Vérifie que Passe 1 a bien les flags de durcissement yt-dlp
        self.assertIn("--retries", calls[0])
        self.assertIn("--fragment-retries", calls[0])
        self.assertIn("--extractor-retries", calls[0])
        self.assertIn("--retry-sleep", calls[0])

        # Vérifie que R1 a bien ciblé vid_003 avec le client alternatif web_music,web et le format secours
        self.assertIn("https://music.youtube.com/watch?v=vid_003", calls[1])
        self.assertIn("youtube:player_client=web_music,web", calls[1])
        self.assertIn("ba[ext=m4a]/ba/b", calls[1])

        # L'album promu est dans temp_downloads/ avec 4 pistes et 0 piste manquante
        album = res["album"]
        self.assertEqual(album["total_tracks"], 4)
        self.assertEqual(album["missing_tracks"], [])
        self.assertIsNone(album["warning"])
        self.assertNotIn(STAGING_DIR_NAME, album["album_dir"])
        self.assertFalse((self.temp_dir / STAGING_DIR_NAME).exists())

        # Un statut 'retry' et un statut 'finished' sans warning ont été émis
        statuses = [e.get("status") for e in events if e.get("type") == "status"]
        self.assertIn("retry", statuses)
        self.assertIn("finished", statuses)
        finished_evts = [e for e in events if e.get("type") == "status" and e.get("status") == "finished"]
        self.assertIsNone(finished_evts[-1].get("warning"))

    # ------------------------------------------------------------------
    # 3. Échec persistant après R1/R2 + check_track_gaps (EP 2 pistes & dernière piste)
    # ------------------------------------------------------------------
    def test_03_persistent_failure_triggers_r2_cookie_refresh_and_gap_detection(self):
        dm, events = self._new_manager()
        ytm_info = _make_4track_ytm_info("Cookie Album", "Cookie Artist")
        fake_cookie_file = self.base / "cookies.txt"
        fake_cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
        calls: list[list[str]] = []

        async def fake_run_subprocess(cmd_args, task, effective_cookies):
            calls.append(list(cmd_args))
            out_dir = _extract_output_dir_from_cmd(cmd_args)
            out_dir.mkdir(parents=True, exist_ok=True)

            if len(calls) == 1:
                # Passe 1 : 3 pistes réussissent (has_audio == True), piste 4 échoue avec cookies expirés
                _make_fake_audio_file(out_dir / "01 Track One.m4a")
                _make_fake_audio_file(out_dir / "02 Track Two.m4a")
                _make_fake_audio_file(out_dir / "03 Track Three.m4a")
                return {
                    "returncode": 1,
                    "timed_out": False,
                    "cookie_expired": True,
                    "bot_detected": False,
                    "error_403_count": 0,
                    "js_challenge_failed": False,
                    "errors": ["ERROR: Provided cookies are invalid or expired"],
                    "warnings": [],
                }
            # R1 et R2 échouent de façon persistante sur la piste 4
            return {
                "returncode": 1,
                "timed_out": False,
                "cookie_expired": True,
                "bot_detected": False,
                "error_403_count": 0,
                "js_challenge_failed": False,
                "errors": ["ERROR: Provided cookies are invalid or expired"],
                "warnings": [],
            }

        task = {
            "id": "t_retry2",
            "url": "https://music.youtube.com/playlist?list=OLAK5uy_cookiealbum",
            "title": "Cookie Album",
            "format": "m4a",
            "quality": "auto",
            "auto_retag": False,
            "naming_pattern": "{track:02d} {title}",
            "clean_titles": True,
            "is_playlist": False,
            "custom_album": "Cookie Album",
            "custom_artist": "Cookie Artist",
            "custom_year": "2024",
            "ytm_info": ytm_info,
        }

        with mock.patch.object(dm, "_run_ytdlp_subprocess", side_effect=fake_run_subprocess), \
             mock.patch.object(dm, "_request_client_cookie_refresh", new_callable=mock.AsyncMock, return_value=True) as mock_refresh, \
             mock.patch("backend.downloader.get_effective_cookies_file", return_value=fake_cookie_file):
            res = asyncio.run(dm._execute_download(task))

        # R2 a bien demandé le refresh cookies même si has_audio == True !
        mock_refresh.assert_awaited_once()
        self.assertEqual(len(calls), 3)  # Passe 1 + R1 + R2
        self.assertTrue(res["success"])
        # Dernière piste (04/04) bien détectée grâce à .album_meta.json même avec auto_retag=False
        self.assertEqual(res["album"]["missing_tracks"], [4])
        self.assertIsNotNone(res["warning"])
        self.assertIn("04", res["warning"])

        # Vérification unitaire check_track_gaps : Single/EP de 2 titres (1 seule piste présente)
        # Cas A : piste 2 présente, piste 1 manquante (sans même avoir besoin de expected_total)
        missing_a, max_a = check_track_gaps([{"filename": "02 B-Side.m4a", "track_number": "2"}])
        self.assertEqual((missing_a, max_a), ([1], 2))

        # Cas B : piste 1 présente, piste 2 manquante (via expected_total=2 depuis .album_meta.json)
        missing_b, max_b = check_track_gaps([{"filename": "01 A-Side.m4a", "track_number": "1"}], expected_total=2)
        self.assertEqual((missing_b, max_b), ([2], 2))

        # Cas C : Single réel de 1 piste -> aucun faux positif
        missing_c, max_c = check_track_gaps([{"filename": "01 Solo Track.m4a", "track_number": "1"}], expected_total=1)
        self.assertEqual((missing_c, max_c), ([], 1))

        # Cas D : get_album_info sur un EP 2 pistes (1 seul fichier présent + .album_meta.json)
        ep_dir = self.temp_dir / "Artist - Two Track EP"
        _make_fake_audio_file(ep_dir / "01 Intro.m4a")
        (ep_dir / ".album_meta.json").write_text(
            json.dumps({"title": "Two Track EP", "artist": "Artist", "total_tracks": 2, "tracks": [{}, {}]}),
            encoding="utf-8",
        )
        ep_info = get_album_info(ep_dir)
        self.assertEqual(ep_info["missing_tracks"], [2])
        self.assertIsNotNone(ep_info["warning"])

        # Cas E : Album 12 pistes avec auto_retag=False où la piste 12/12 manque
        alb12_dir = self.temp_dir / "Artist - Twelve Tracks"
        for i in range(1, 12):
            _make_fake_audio_file(alb12_dir / f"{i:02d} Song {i}.m4a")
        (alb12_dir / ".album_meta.json").write_text(
            json.dumps({"title": "Twelve Tracks", "artist": "Artist", "tracks": [{"track_number": i} for i in range(1, 13)]}),
            encoding="utf-8",
        )
        alb12_info = get_album_info(alb12_dir)
        self.assertEqual(alb12_info["missing_tracks"], [12])
        self.assertIsNotNone(alb12_info["warning"])

    # ------------------------------------------------------------------
    # 4. Annulation propre à la piste 2/4 : purge complète, 0 uniformize, statut 'cancelled'
    # ------------------------------------------------------------------
    def test_04_cancel_mid_download_purges_staging_and_emits_cancelled(self):
        dm, events = self._new_manager()
        ytm_info = _make_4track_ytm_info("Cancelled Album", "Cancel Artist")

        task = {
            "id": "t_cancel",
            "url": "https://music.youtube.com/playlist?list=OLAK5uy_cancelalbum",
            "title": "Cancelled Album",
            "format": "m4a",
            "quality": "128K",
            "auto_retag": True,
            "naming_pattern": "{track:02d} {title}",
            "clean_titles": True,
            "is_playlist": False,
            "custom_album": "Cancelled Album",
            "custom_artist": "Cancel Artist",
            "custom_year": "2024",
            "ytm_info": ytm_info,
        }
        dm.is_downloading = True
        dm.current_task = task

        async def fake_run_then_cancel(cmd_args, t, effective_cookies):
            out_dir = _extract_output_dir_from_cmd(cmd_args)
            out_dir.mkdir(parents=True, exist_ok=True)
            _make_fake_audio_file(out_dir / "01 Track One.m4a")
            _make_fake_audio_file(out_dir / "02 Track Two.m4a.part")
            (out_dir / "02 Track Two.m4a.ytdl").write_text("{}", encoding="utf-8")
            # L'utilisateur clique sur Annuler à la piste 2/4
            cancelled_ok = dm.cancel_current()
            self.assertTrue(cancelled_ok)
            return {
                "returncode": 1,
                "timed_out": False,
                "cookie_expired": False,
                "bot_detected": False,
                "error_403_count": 0,
                "js_challenge_failed": False,
                "errors": [],
                "warnings": [],
            }

        with mock.patch.object(dm, "_run_ytdlp_subprocess", side_effect=fake_run_then_cancel) as mock_subproc, \
             mock.patch("backend.downloader.uniformize_album") as mock_uniformize, \
             mock.patch("backend.downloader.consolidate_album_cover") as mock_cover, \
             mock.patch("backend.downloader.get_effective_cookies_file", return_value=None):
            res = asyncio.run(dm._execute_download(task))

        self.assertFalse(res["success"])
        self.assertTrue(res.get("cancelled"))
        self.assertEqual(mock_subproc.call_count, 1)  # Aucune passe R1/R2 lancée
        mock_uniformize.assert_not_called()
        mock_cover.assert_not_called()

        # Purge complète du staging et aucun fichier ni .part résiduel dans temp_downloads
        self.assertFalse((self.temp_dir / STAGING_DIR_NAME / "t_cancel").exists())
        self.assertEqual(list(self.temp_dir.rglob("*.part")), [])
        self.assertEqual(list(self.temp_dir.rglob("*.ytdl")), [])
        self.assertEqual(_scan_albums_in_dir(self.temp_dir), [])

        statuses = [e.get("status") for e in events if e.get("type") == "status"]
        self.assertIn("cancelled", statuses)
        self.assertNotIn("finished", statuses)
        self.assertNotIn("error", statuses)

    # ------------------------------------------------------------------
    # 5. LibraryWatcher découplé : temp_updated pour temp_downloads, library_updated pour library_dir
    # ------------------------------------------------------------------
    def test_05_library_watcher_separates_temp_updated_and_library_updated(self):
        lib_events = []
        temp_events = []

        library_sync.set_library_updated_callback(lambda: lib_events.append("library_updated"))
        library_sync.set_temp_updated_callback(lambda: temp_events.append("temp_updated"))

        watcher = library_sync.LibraryWatcher(check_interval=1.0)
        # Initialiser les empreintes de référence
        watcher._last_signature = watcher.compute_signature(self.lib_dir)
        watcher._last_temp_signature = watcher.compute_signature(self.temp_dir)

        # Étape A : ajout d'un fichier dans temp_downloads/.downloading/ -> 0 événement !
        _make_fake_audio_file(self.temp_dir / STAGING_DIR_NAME / "t1" / "Alb" / "01 Track.m4a")
        lib_changed, temp_changed = watcher.poll_once(settle_delay=False)
        self.assertFalse(lib_changed)
        self.assertFalse(temp_changed)
        self.assertEqual(lib_events, [])
        self.assertEqual(temp_events, [])

        # Étape B : ajout d'un album finalisé dans temp_downloads/ -> temp_updated uniquement (0 library_updated)
        _make_fake_audio_file(self.temp_dir / "Artist - New Temp Album" / "01 Song.m4a")
        lib_changed, temp_changed = watcher.poll_once(settle_delay=False)
        self.assertFalse(lib_changed)
        self.assertTrue(temp_changed)
        self.assertEqual(temp_events, ["temp_updated"])
        self.assertEqual(lib_events, [])

        # Étape C : modification dans library_dir/ -> library_updated (via synchronize_collection)
        _make_fake_audio_file(self.lib_dir / "Artist" / "Master Album" / "01 Master.m4a")

        def fake_sync(target_path, is_automatic=True):
            if library_sync._global_library_updated_callback:
                library_sync._global_library_updated_callback()
            return {"status": "success", "actions_count": 0}

        with mock.patch("backend.library_sync.synchronize_collection", side_effect=fake_sync):
            lib_changed, temp_changed = watcher.poll_once(settle_delay=False)

        self.assertTrue(lib_changed)
        self.assertFalse(temp_changed)
        self.assertEqual(lib_events, ["library_updated"])
        self.assertEqual(len(temp_events), 1)


if __name__ == "__main__":
    unittest.main()
