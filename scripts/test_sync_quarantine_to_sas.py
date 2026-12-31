"""Tests cibles pour l'interception synchro vers le Sas temporaire et la purge .video_cache.json.

Utilise exclusivement TemporaryDirectory (zero acces media reel).
Verifie :
1. .mp4 pose a la racine de Mes Videos (deja present dans .video_cache.json) -> deplace dans
   temp_downloads/_external/<stem>/, purge de .video_cache.json, visible dans GET /api/albums.
2. Video rangee dans Mes Videos/Elvis Presley/Concerts/concert.mp4 -> intacte, jamais deplacee.
3. .mp3 a la racine de Musique + dossier dans _imports/ -> deplaces dans temp_downloads/_external/,
   absents de library_dir, presents dans temp_albums.
4. Fichier verrouille (PermissionError simule) -> ignore sans erreur bloquante.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.app import app
from backend.config import config
from backend.library_sync import quarantine_loose_library_media_to_sas
from backend.video_sync import synchronize_videos


class TestSyncQuarantineToSas(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(prefix="ss_sync_q_")
        self._root = Path(self._tmp_ctx.name)
        self._temp_dir = self._root / "temp_downloads"
        self._lib_dir = self._root / "Musique"
        self._vid_dir = self._root / "Mes Videos"
        for d in (self._temp_dir, self._lib_dir, self._vid_dir):
            d.mkdir(parents=True, exist_ok=True)

        self._orig_temp = config.temp_download_dir
        self._orig_lib = config.library_dir
        self._orig_vid = config.video_library_dir
        config.temp_download_dir = str(self._temp_dir)
        config.library_dir = str(self._lib_dir)
        config.video_library_dir = str(self._vid_dir)
        self._client = TestClient(app)

    def tearDown(self) -> None:
        config.temp_download_dir = self._orig_temp
        config.library_dir = self._orig_lib
        config.video_library_dir = self._orig_vid
        self._tmp_ctx.cleanup()

    def test_video_root_loose_moved_and_cache_pruned_while_artist_concert_intact(self) -> None:
        loose_vid = self._vid_dir / "Franjo Live.mp4"
        loose_jpg = self._vid_dir / "Franjo Live.jpg"
        loose_vid.write_bytes(b"mp4loose")
        loose_jpg.write_bytes(b"jpgloose")

        concert_dir = self._vid_dir / "Elvis Presley" / "Concerts"
        concert_dir.mkdir(parents=True, exist_ok=True)
        concert_vid = concert_dir / "concert.mp4"
        concert_vid.write_bytes(b"mp4concert")

        # Pre-remplir .video_cache.json avec la video racine + la video rangee + une entree fantome
        st_loose = loose_vid.stat()
        st_conc = concert_vid.stat()
        cache_data = {
            f"Franjo Live.mp4::{st_loose.st_mtime}::{st_loose.st_size}": {"title": "Franjo Live"},
            f"Elvis Presley\\Concerts\\concert.mp4::{st_conc.st_mtime}::{st_conc.st_size}": {"title": "concert"},
            "Deleted\\ghost.mp4::123::456": {"title": "ghost"},
        }
        cache_file = self._vid_dir / ".video_cache.json"
        cache_file.write_text(json.dumps(cache_data), encoding="utf-8")

        res = synchronize_videos()
        self.assertTrue(res["success"])

        # 1. Video racine + jaquette deplacees dans _external/<stem>/ et purgees du cache
        self.assertFalse(loose_vid.exists())
        self.assertFalse(loose_jpg.exists())
        self.assertTrue((self._temp_dir / "_external" / "Franjo Live" / "Franjo Live.mp4").is_file())
        self.assertTrue((self._temp_dir / "_external" / "Franjo Live" / "Franjo Live.jpg").is_file())

        updated_cache = json.loads(cache_file.read_text(encoding="utf-8"))
        self.assertEqual(len(updated_cache), 1)
        self.assertTrue(any("concert.mp4" in k for k in updated_cache.keys()))

        # 2. Video rangee dans Elvis Presley/Concerts/ intacte
        self.assertTrue(concert_vid.is_file())

        # Visible dans GET /api/albums
        albums_resp = self._client.get("/api/albums")
        self.assertEqual(albums_resp.status_code, 200)
        names = {a["name"] for a in albums_resp.json()["temp_albums"]}
        self.assertIn("Franjo Live", names)

    def test_music_root_loose_and_imports_folder_moved_to_sas(self) -> None:
        loose_mp3 = self._lib_dir / "Loose Song.mp3"
        loose_mp3.write_bytes(b"ID3loose")

        imp_alb = self._lib_dir / "_imports" / "Daft Punk - Alive"
        imp_alb.mkdir(parents=True, exist_ok=True)
        (imp_alb / "01 Robot Rock.mp3").write_bytes(b"ID3alive")

        # Dossier artiste deja range -> doit rester intact
        existing_alb = self._lib_dir / "Air" / "Moon Safari"
        existing_alb.mkdir(parents=True, exist_ok=True)
        (existing_alb / "01 La Femme d'Argent.mp3").write_bytes(b"ID3air")

        q = quarantine_loose_library_media_to_sas(library_dir=self._lib_dir, temp_dir=self._temp_dir)
        self.assertEqual(q["audio_moved"], 1)
        self.assertEqual(q["imports_moved"], 1)
        self.assertFalse(loose_mp3.exists())
        self.assertFalse(imp_alb.exists())
        self.assertTrue((self._temp_dir / "_external" / "Loose Song" / "Loose Song.mp3").is_file())
        self.assertTrue((self._temp_dir / "_external" / "Daft Punk - Alive" / "01 Robot Rock.mp3").is_file())
        self.assertTrue((existing_alb / "01 La Femme d'Argent.mp3").is_file())

        albums_resp = self._client.get("/api/albums")
        self.assertEqual(albums_resp.status_code, 200)
        names = {a["name"] for a in albums_resp.json()["temp_albums"]}
        self.assertIn("Loose Song", names)
        self.assertIn("Daft Punk - Alive", names)

    def test_locked_file_permission_error_is_ignored_cleanly(self) -> None:
        locked_mp4 = self._vid_dir / "Big Copy In Progress.mp4"
        locked_mp4.write_bytes(b"partial")

        with patch("backend.library_sync.shutil.move", side_effect=PermissionError("locked by Windows copy")):
            q = quarantine_loose_library_media_to_sas(video_dir=self._vid_dir, temp_dir=self._temp_dir)

        self.assertEqual(q["moved_count"], 0)
        self.assertTrue(locked_mp4.is_file())
        # Aucun dossier vide orphelin laisse dans _external/
        self.assertFalse((self._temp_dir / "_external" / "Big Copy In Progress").exists())

    def test_scan_catalog_and_synchronize_collection_quarantine_video_root(self) -> None:
        from backend.library_sync import synchronize_collection
        from backend.video_indexer import video_indexer

        # 1. video_indexer.scan_catalog() intercepte un .mp4 a la racine de Mes Videos
        root_vid1 = self._vid_dir / "Spectacle Scan.mp4"
        root_vid1.write_bytes(b"mp4scan")
        st1 = root_vid1.stat()
        cache_file = self._vid_dir / ".video_cache.json"
        cache_file.write_text(
            json.dumps({f"Spectacle Scan.mp4::{st1.st_mtime}::{st1.st_size}": {"title": "Spectacle Scan"}}),
            encoding="utf-8",
        )
        video_indexer.invalidate_cache()

        catalog = video_indexer.scan_catalog(force_refresh=True)
        self.assertFalse(root_vid1.exists())
        self.assertTrue((self._temp_dir / "_external" / "Spectacle Scan" / "Spectacle Scan.mp4").is_file())
        self.assertEqual(catalog["total_count"], 0)
        self.assertEqual(json.loads(cache_file.read_text(encoding="utf-8")), {})

        # 2. synchronize_collection() intercepte aussi un .mp4 a la racine de Mes Videos
        root_vid2 = self._vid_dir / "Clip SyncBouton.mp4"
        root_vid2.write_bytes(b"mp4syncbtn")
        st2 = root_vid2.stat()
        cache_file.write_text(
            json.dumps({f"Clip SyncBouton.mp4::{st2.st_mtime}::{st2.st_size}": {"title": "Clip SyncBouton"}}),
            encoding="utf-8",
        )

        sync_res = synchronize_collection(library_dir=self._lib_dir, is_automatic=False)
        self.assertNotEqual(sync_res.get("status"), "error")
        self.assertFalse(root_vid2.exists())
        self.assertTrue((self._temp_dir / "_external" / "Clip SyncBouton" / "Clip SyncBouton.mp4").is_file())
        self.assertEqual(json.loads(cache_file.read_text(encoding="utf-8")), {})

        # Les deux videos mises en quarantaine sont visibles dans GET /api/albums (temp_albums)
        albums_resp = self._client.get("/api/albums")
        self.assertEqual(albums_resp.status_code, 200)
        names = {a["name"] for a in albums_resp.json()["temp_albums"]}
        self.assertIn("Spectacle Scan", names)
        self.assertIn("Clip SyncBouton", names)


if __name__ == "__main__":
    unittest.main()
