"""
Tests unitaires isolés pour backend/library_migrator.py et backend/cover_restorer.py.
100 % mockés dans tempfile.TemporaryDirectory : zéro appel réseau réel, zéro pollution utilisateur.
"""

import io
import shutil
import sys
import tempfile
import unittest
import urllib.error
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import cover_restorer, library_migrator

DiskUsage = namedtuple("usage", ["total", "used", "free"])


def _make_jpeg_bytes(width=120, height=80, color=(220, 60, 80)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=color).save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _make_png_bytes(width=100, height=100, color=(40, 120, 220, 255)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGBA", (width, height), color=color).save(buf, format="PNG")
    return buf.getvalue()


class TestLibraryMigrator(unittest.TestCase):
    def test_rejects_same_subfolder_and_parent_destination(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "Music"
            sub = src / "Subfolder"
            src.mkdir(parents=True)
            (src / "01 Song.m4a").write_bytes(b"AUDIO" * 100)

            res_same = library_migrator.execute_migration("music", str(src), str(src))
            self.assertFalse(res_same["success"])

            res_sub = library_migrator.execute_migration("music", str(src), str(sub))
            self.assertFalse(res_sub["success"])

            res_parent = library_migrator.execute_migration("music", str(src), str(root))
            self.assertFalse(res_parent["success"])

            # Source intacte
            self.assertTrue((src / "01 Song.m4a").is_file())

    def test_rejects_insufficient_disk_space_before_moving(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "OldMusic" / "Artist - Album"
            dst = root / "NewMusic"
            src.mkdir(parents=True)
            track = src / "01 Track.m4a"
            track.write_bytes(b"X" * 4096)

            with patch.object(
                library_migrator.shutil,
                "disk_usage",
                return_value=DiskUsage(total=10000, used=9500, free=500),
            ):
                res = library_migrator.execute_migration("music", str(root / "OldMusic"), str(dst))

            self.assertFalse(res["success"])
            self.assertTrue(res.get("insufficient_space"))
            self.assertTrue(track.is_file())
            self.assertFalse(dst.exists())

    def test_copy_failure_preserves_source_and_returns_error(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src_root = root / "OldMusic"
            alb = src_root / "Daft Punk - Discovery"
            dst_root = root / "NewMusic"
            alb.mkdir(parents=True)
            t1 = alb / "01 One More Time.m4a"
            t2 = alb / "02 Aerodynamic.m4a"
            t1.write_bytes(b"TRACK_ONE_DATA")
            t2.write_bytes(b"TRACK_TWO_DATA")

            real_move = library_migrator._safe_move_file

            def flaky_move(src_p: Path, dst_p: Path, retries: int = 5):
                if src_p.name.startswith("02"):
                    raise PermissionError("WinError 32 locked file")
                return real_move(src_p, dst_p, retries=retries)

            with patch.object(library_migrator, "_safe_move_file", side_effect=flaky_move), patch.object(
                library_migrator, "get_track_metadata", return_value={"artist": "Daft Punk", "album": "Discovery"}
            ), patch.object(library_migrator, "synchronize_collection", return_value=None):
                res = library_migrator.execute_migration("music", str(src_root), str(dst_root))

            self.assertFalse(res["success"])
            self.assertEqual(res["files_count"], 1)
            self.assertEqual(len(res.get("errors") or []), 1)
            # La piste en échec doit rester 100 % intacte dans la source
            self.assertTrue(t2.is_file())
            self.assertEqual(t2.read_bytes(), b"TRACK_TWO_DATA")
            # Aucun fichier .mig_tmp résiduel
            self.assertEqual(list(dst_root.rglob("*.mig_tmp")), [])

    def test_copy_file_verified_cleans_tmp_on_interrupted_copy(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "a.m4a"
            dst = root / "b.m4a"
            src.write_bytes(b"ORIGINAL_AUDIO_PAYLOAD")
            dst.write_bytes(b"EXISTING_TARGET")

            with patch.object(
                library_migrator.shutil,
                "copyfileobj",
                side_effect=OSError("disk full mid-copy"),
            ):
                with self.assertRaises(OSError):
                    library_migrator._copy_file_verified(src, dst, retries=1)

            self.assertEqual(src.read_bytes(), b"ORIGINAL_AUDIO_PAYLOAD")
            self.assertEqual(dst.read_bytes(), b"EXISTING_TARGET")
            self.assertFalse(dst.with_name(f".{dst.name}.mig_tmp").exists())


class TestCoverRestorer(unittest.TestCase):
    def setUp(self):
        cover_restorer._itunes_rate_limited_until = 0.0

    def test_is_valid_image_bytes_validates_headers_and_rejects_html_or_garbage(self):
        self.assertTrue(cover_restorer.is_valid_image_bytes(_make_jpeg_bytes()))
        self.assertTrue(cover_restorer.is_valid_image_bytes(_make_png_bytes()))
        self.assertFalse(cover_restorer.is_valid_image_bytes(b""))
        self.assertFalse(cover_restorer.is_valid_image_bytes(b"<html><body>Not an image</body></html>" * 100))
        self.assertFalse(cover_restorer.is_valid_image_bytes(b"\xff\xd8\xff" + b"\x00" * 500))

    def test_corrupted_cover_and_offline_preserve_existing_cover(self):
        with tempfile.TemporaryDirectory() as td:
            alb = Path(td) / "Artist" / "Album"
            alb.mkdir(parents=True)
            (alb / "01 Track.m4a").write_bytes(b"AUDIO")
            existing_cover = _make_jpeg_bytes(60, 60, (10, 20, 30))
            (alb / "cover.jpg").write_bytes(existing_cover)

            # 1) HTML 200 corrompu renvoyé par le serveur + YouTube hors-ligne
            with patch.object(cover_restorer, "get_album_info", return_value={"album_artist": "Artist", "album_name": "Album"}), patch.object(
                cover_restorer, "fetch_official_album_cover", return_value="https://example.invalid/bad.jpg"
            ), patch.object(
                cover_restorer, "_http_get_bytes", return_value=(b"<html>404</html>" * 300, 200)
            ), patch.object(
                cover_restorer, "fetch_youtube_thumbnail", return_value=None
            ):
                ok = cover_restorer.repair_album_cover(alb)

            self.assertFalse(ok)
            # L'ancienne cover.jpg est 100 % préservée et aucun fichier temporaire ne traîne
            self.assertEqual((alb / "cover.jpg").read_bytes(), existing_cover)
            self.assertFalse((alb / ".cover.jpg.tmp").exists())
            self.assertFalse((alb / "_temp_restore_thumb.jpg").exists())

    def test_fetch_official_cover_handles_rate_limit_and_offline_cleanly(self):
        err_429 = urllib.error.HTTPError("https://itunes.apple.com", 429, "Too Many Requests", {}, None)
        with patch.object(cover_restorer.urllib.request, "urlopen", side_effect=err_429):
            res = cover_restorer.fetch_official_album_cover("Daft Punk", "Discovery")
        self.assertIsNone(res)
        self.assertGreater(cover_restorer._itunes_rate_limited_until, 0.0)

        with patch.object(cover_restorer.urllib.request, "urlopen", side_effect=urllib.error.URLError("offline")):
            res_off = cover_restorer.fetch_official_album_cover("Daft Punk", "Discovery")
        self.assertIsNone(res_off)

    def test_repair_album_cover_writes_atomically_and_crops_square(self):
        with tempfile.TemporaryDirectory() as td:
            alb = Path(td) / "Daft Punk" / "Discovery"
            alb.mkdir(parents=True)
            (alb / "01 One More Time.m4a").write_bytes(b"AUDIO")
            wide_jpg = _make_jpeg_bytes(200, 100, (180, 40, 90))

            with patch.object(cover_restorer, "get_album_info", return_value={"album_artist": "Daft Punk", "album_name": "Discovery"}), patch.object(
                cover_restorer, "fetch_official_album_cover", return_value="https://example.invalid/cover.jpg"
            ), patch.object(
                cover_restorer, "_http_get_bytes", return_value=(wide_jpg, 200)
            ), patch.object(
                cover_restorer, "embed_cover_with_kid3", return_value=True
            ):
                ok = cover_restorer.repair_album_cover(alb)

            self.assertTrue(ok)
            cov = alb / "cover.jpg"
            self.assertTrue(cov.is_file())
            self.assertTrue(cover_restorer.is_valid_image_bytes(cov.read_bytes()))
            with Image.open(cov) as im:
                self.assertEqual(im.size, (100, 100))
            self.assertFalse((alb / ".cover.jpg.tmp").exists())
            self.assertFalse((alb / "_temp_restore_thumb.jpg").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
