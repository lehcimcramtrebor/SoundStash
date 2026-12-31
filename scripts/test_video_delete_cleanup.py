"""Tests cibles pour le nettoyage jaquette et dossiers parents vides a la suppression video.

Utilise exclusivement TemporaryDirectory (zero acces media reel).
Verifie :
- Cas 1 (Spectacle dans son dossier) : supprime video, jaquette (<stem>.jpg + cover.jpg) et dossiers parents vides,
  tout en conservant la racine Spectacles/.
- Cas 2 (Dossier partage avec 2 videos) : supprimer clip1 supprime uniquement clip1.mp4 et clip1.jpg,
  laisse clip2.mp4, clip2.jpg et le dossier Artiste/ intacts.
- Cas 3 (Protection racine) : les racines de categorie (Spectacles/, Clips/, Concerts/) et la racine
  videotheque ne sont jamais supprimees meme vides.
"""

from __future__ import annotations

import ctypes
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.collection_editor import delete_collection_entity
from backend.config import config
from backend.video_indexer import video_indexer


class TestVideoDeleteCleanup(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(prefix="ss_vid_del_")
        self._root = Path(self._tmp_ctx.name)
        self._vdir = self._root / "Videos"
        self._vdir.mkdir(parents=True, exist_ok=True)
        self._orig_vdir = config.video_library_dir
        config.video_library_dir = str(self._vdir)

    def tearDown(self) -> None:
        config.video_library_dir = self._orig_vdir
        self._tmp_ctx.cleanup()

    def test_spectacle_deletes_cover_and_empty_parents_preserving_category_root(self) -> None:
        spec_root = self._vdir / "Spectacles"
        artist_dir = spec_root / "Julien Dore"
        artist_dir.mkdir(parents=True, exist_ok=True)
        vid = artist_dir / "Spectacle.mp4"
        thumb = artist_dir / "Spectacle.jpg"
        cover = artist_dir / "cover.jpg"
        vid.write_bytes(b"mp4data")
        thumb.write_bytes(b"jpgdata")
        cover.write_bytes(b"coverdata")

        with patch.object(video_indexer, "remove_video_by_path") as mock_rm_idx:
            res = delete_collection_entity(item_type="video", target_path=str(vid), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(vid.exists())
        self.assertFalse(thumb.exists())
        self.assertFalse(cover.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(spec_root.is_dir())
        self.assertTrue(self._vdir.is_dir())
        mock_rm_idx.assert_called_once()

    def test_shared_folder_keeps_other_video_and_folder_intact(self) -> None:
        clips_root = self._vdir / "Clips"
        artist_dir = clips_root / "Artiste"
        artist_dir.mkdir(parents=True, exist_ok=True)
        c1 = artist_dir / "clip1.mp4"
        c1_jpg = artist_dir / "clip1.jpg"
        c2 = artist_dir / "clip2.mp4"
        c2_jpg = artist_dir / "clip2.jpg"
        for f in (c1, c1_jpg, c2, c2_jpg):
            f.write_bytes(b"data")

        with patch.object(video_indexer, "remove_video_by_path"):
            res = delete_collection_entity(item_type="video", target_path=str(c1), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(c1.exists())
        self.assertFalse(c1_jpg.exists())
        self.assertTrue(c2.is_file())
        self.assertTrue(c2_jpg.is_file())
        self.assertTrue(artist_dir.is_dir())

    def test_category_root_never_deleted_even_when_video_directly_inside(self) -> None:
        concerts_root = self._vdir / "Concerts"
        concerts_root.mkdir(parents=True, exist_ok=True)
        vid = concerts_root / "Live.mp4"
        thumb = concerts_root / "Live.webp"
        vid.write_bytes(b"mp4data")
        thumb.write_bytes(b"webpdata")

        with patch.object(video_indexer, "remove_video_by_path"):
            res = delete_collection_entity(item_type="video", target_path=str(vid), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(vid.exists())
        self.assertFalse(thumb.exists())
        self.assertTrue(concerts_root.is_dir())
        self.assertTrue(self._vdir.is_dir())

    def test_artist_spectacles_subfolder_and_artist_both_deleted_preserving_video_root(self) -> None:
        artist_dir = self._vdir / "Julien Dore"
        spec_sub = artist_dir / "Spectacles"
        spec_sub.mkdir(parents=True, exist_ok=True)
        vid = spec_sub / "Spectacle.mp4"
        thumb = spec_sub / "Spectacle.jpg"
        vid.write_bytes(b"mp4data")
        thumb.write_bytes(b"jpgdata")

        with patch.object(video_indexer, "remove_video_by_path"):
            res = delete_collection_entity(target_path=str(vid), item_type="video", permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(vid.exists())
        self.assertFalse(thumb.exists())
        self.assertFalse(spec_sub.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(self._vdir.is_dir())

    def test_transient_rmdir_permission_error_retries_and_cleans_residuals(self) -> None:
        artist_dir = self._vdir / "Elvis Presley"
        concerts_sub = artist_dir / "Concerts"
        concerts_sub.mkdir(parents=True, exist_ok=True)
        vid = concerts_sub / "Aloha.mp4"
        thumb = concerts_sub / "Aloha.jpg"
        srt = concerts_sub / "Aloha.srt"
        nfo = concerts_sub / "Aloha.nfo"
        ds = concerts_sub / ".DS_Store"
        ini_parent = artist_dir / "desktop.ini"
        for f in (vid, thumb, srt, nfo, ds, ini_parent):
            f.write_bytes(b"data")

        real_rmdir = Path.rmdir
        attempts = {"concerts": 0}

        def flaky_rmdir(path_self: Path) -> None:
            if path_self.resolve() == concerts_sub.resolve():
                attempts["concerts"] += 1
                if attempts["concerts"] <= 2:
                    raise PermissionError("Google Drive transient lock")
            return real_rmdir(path_self)

        with patch.object(video_indexer, "remove_video_by_path"), \
             patch("backend.tagger_pkg.fs_utils.time.sleep") as mock_sleep, \
             patch.object(Path, "rmdir", new=flaky_rmdir):
            res = delete_collection_entity(target_path=str(vid), item_type="video", permanent=True)

        self.assertTrue(res["success"])
        self.assertEqual(attempts["concerts"], 3)
        self.assertGreaterEqual(mock_sleep.call_count, 2)
        self.assertFalse(vid.exists())
        self.assertFalse(srt.exists())
        self.assertFalse(nfo.exists())
        self.assertFalse(ds.exists())
        self.assertFalse(concerts_sub.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(self._vdir.is_dir())

    def test_windows_readonly_dirs_and_hidden_system_desktop_ini(self) -> None:
        artist_dir = self._vdir / "Julien Dore"
        concerts_sub = artist_dir / "Concerts"
        concerts_sub.mkdir(parents=True, exist_ok=True)
        vid = concerts_sub / "concert.mp4"
        thumb = concerts_sub / "concert.jpg"
        ini_parent = artist_dir / "desktop.ini"
        vid.write_bytes(b"mp4data")
        thumb.write_bytes(b"jpgdata")
        ini_parent.write_bytes(b"[.ShellClassInfo]\r\nIconResource=foo\r\n")

        if os.name == "nt":
            # Reproduit exactement d-r--- (0x01) sur les dossiers et ---hs- + R (0x07) sur desktop.ini
            ctypes.windll.kernel32.SetFileAttributesW(str(ini_parent), 0x07)
            ctypes.windll.kernel32.SetFileAttributesW(str(concerts_sub), 0x01)
            ctypes.windll.kernel32.SetFileAttributesW(str(artist_dir), 0x01)

        with patch.object(video_indexer, "remove_video_by_path"):
            res = delete_collection_entity(target_path=str(vid), item_type="video", permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(vid.exists())
        self.assertFalse(thumb.exists())
        self.assertFalse(ini_parent.exists())
        self.assertFalse(concerts_sub.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(self._vdir.is_dir())


if __name__ == "__main__":
    unittest.main()
