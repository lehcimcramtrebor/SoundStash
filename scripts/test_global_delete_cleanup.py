"""Tests mockes pour la factorisation du nettoyage global (Audio, Video, Sas et synchro).

Utilise exclusivement TemporaryDirectory (zero acces aux dossiers medias reels).
Couvre 6 cas :
1. Piste audio isolee (album avec 2 pistes) : supprime 01.mp3, 01.lrc, 01.nfo ; conserve 02.mp3 et cover.jpg.
2. Derniere piste / album audio complet : purge residus (.cue, .m3u8, cover.jpg, desktop.ini ---hs-),
   supprime l'album et Artiste/ (d-r---), conserve library_dir.
3. Vider le sas (POST /api/temp/clear) : vide temp_downloads/ et temp_downloads/_external/ (lecture seule incluse),
   conserve temp_downloads/, _external/ et .downloading.
4. Suppression video avec compagnons etendus (.ass, .sub, .idx, .info.json, .lrc, back.jpg, desktop.ini ---hs-).
5. Balayage dossiers vides a la synchro (prune_empty_library_dirs via synchronize_collection / synchronize_videos).
6. Non-regression imports circulaires entre les 5 modules backend.
"""

from __future__ import annotations

import asyncio
import ctypes
import importlib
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
from backend.library_indexer import library_indexer
from backend.library_sync import prune_empty_library_dirs, synchronize_collection
from backend.routers import workshop_albums_router
from backend.schemas import ConfirmActionRequest
from backend.video_indexer import video_indexer
from backend.video_sync import synchronize_videos


def _set_win_attrs(path: Path, attrs: int) -> None:
    if os.name == "nt":
        ctypes.windll.kernel32.SetFileAttributesW(str(path), attrs)


class TestGlobalDeleteCleanup(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(prefix="ss_global_clean_")
        self._root = Path(self._tmp_ctx.name)
        self._lib_dir = self._root / "Musique"
        self._vid_dir = self._root / "Mes Videos"
        self._temp_dir = self._root / "temp_downloads"
        self._lib_dir.mkdir(parents=True, exist_ok=True)
        self._vid_dir.mkdir(parents=True, exist_ok=True)
        self._temp_dir.mkdir(parents=True, exist_ok=True)

        self._orig_lib = config.library_dir
        self._orig_vid = config.video_library_dir
        self._orig_temp = config.temp_download_dir
        config.library_dir = str(self._lib_dir)
        config.video_library_dir = str(self._vid_dir)
        config.temp_download_dir = str(self._temp_dir)

    def tearDown(self) -> None:
        config.library_dir = self._orig_lib
        config.video_library_dir = self._orig_vid
        config.temp_download_dir = self._orig_temp
        # Lever d'eventuels attributs lecture seule pour un nettoyage propre du TemporaryDirectory
        if os.name == "nt":
            for dirpath, dirnames, filenames in os.walk(str(self._root), topdown=False):
                for fn in filenames:
                    _set_win_attrs(Path(dirpath) / fn, 0x80)
                for dn in dirnames:
                    _set_win_attrs(Path(dirpath) / dn, 0x80)
        self._tmp_ctx.cleanup()

    def test_1_isolated_audio_track_deletes_companions_and_keeps_other_track_and_cover(self) -> None:
        album_dir = self._lib_dir / "Daft Punk" / "Discovery"
        album_dir.mkdir(parents=True, exist_ok=True)
        t1 = album_dir / "01.mp3"
        t1_lrc = album_dir / "01.lrc"
        t1_nfo = album_dir / "01.nfo"
        t2 = album_dir / "02.mp3"
        cover = album_dir / "cover.jpg"
        for f in (t1, t1_lrc, t1_nfo, t2, cover):
            f.write_bytes(b"data")
        _set_win_attrs(t1_lrc, 0x07)

        with patch.object(library_indexer, "add_or_update_album"), \
             patch("backend.collection_editor._normalize_album_disc_track_totals"):
            res = delete_collection_entity(item_type="track", target_path=str(t1), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(t1.exists())
        self.assertFalse(t1_lrc.exists())
        self.assertFalse(t1_nfo.exists())
        self.assertTrue(t2.is_file())
        self.assertTrue(cover.is_file())
        self.assertTrue(album_dir.is_dir())

    def test_2_last_track_and_album_cleanup_removes_residuals_and_readonly_artist_dir(self) -> None:
        artist_dir = self._lib_dir / "Justice"
        album_dir = artist_dir / "Cross"
        album_dir.mkdir(parents=True, exist_ok=True)
        t1 = album_dir / "01.flac"
        cue = album_dir / "album.cue"
        m3u8 = album_dir / "playlist.m3u8"
        cover = album_dir / "cover.jpg"
        ini_alb = album_dir / "desktop.ini"
        ini_art = artist_dir / "desktop.ini"
        for f in (t1, cue, m3u8, cover, ini_alb, ini_art):
            f.write_bytes(b"data")
        _set_win_attrs(ini_alb, 0x07)
        _set_win_attrs(ini_art, 0x07)
        _set_win_attrs(album_dir, 0x01)
        _set_win_attrs(artist_dir, 0x01)

        with patch.object(library_indexer, "remove_album_by_path"):
            res = delete_collection_entity(item_type="track", target_path=str(t1), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(album_dir.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(self._lib_dir.is_dir())

    def test_3_clear_temp_sas_cleans_root_and_external_preserving_reserved_dirs(self) -> None:
        ext_dir = self._temp_dir / "_external"
        dl_dir = self._temp_dir / ".downloading"
        hors_dir = self._temp_dir / "_Hors_Analyse"
        for d in (ext_dir, dl_dir, hors_dir):
            d.mkdir(parents=True, exist_ok=True)

        root_alb = self._temp_dir / "Album_Root"
        root_alb.mkdir()
        root_file = self._temp_dir / "loose.mp3"
        ext_alb = ext_dir / "Import_Ext"
        ext_alb.mkdir()
        ext_sub_file = ext_alb / "track.mp3"
        ext_loose = ext_dir / "ext_loose.mp4"
        active_dl = dl_dir / "part.tmp"
        for f in (root_file, ext_sub_file, ext_loose, active_dl):
            f.write_bytes(b"data")
        _set_win_attrs(root_file, 0x07)
        _set_win_attrs(ext_loose, 0x07)
        _set_win_attrs(ext_sub_file, 0x07)
        _set_win_attrs(ext_alb, 0x01)

        with patch.object(workshop_albums_router, "TEMP_DOWNLOAD_DIR", self._temp_dir), \
             patch.object(workshop_albums_router, "dispatch_temp_updated"):
            res = asyncio.run(
                workshop_albums_router.clear_all_temp_endpoint(ConfirmActionRequest(confirm=True))
            )

        self.assertTrue(res["success"])
        self.assertGreaterEqual(res["deleted_count"], 4)
        self.assertFalse(root_alb.exists())
        self.assertFalse(root_file.exists())
        self.assertFalse(ext_alb.exists())
        self.assertFalse(ext_loose.exists())
        self.assertTrue(self._temp_dir.is_dir())
        self.assertTrue(ext_dir.is_dir())
        self.assertTrue(dl_dir.is_dir())
        self.assertTrue(active_dl.is_file())
        self.assertTrue(hors_dir.is_dir())

    def test_4_video_delete_extended_companions_and_readonly_parents(self) -> None:
        artist_dir = self._vid_dir / "Julien Dore"
        concerts_dir = artist_dir / "Concerts"
        concerts_dir.mkdir(parents=True, exist_ok=True)
        vid = concerts_dir / "Live.mp4"
        companions = [
            concerts_dir / "Live.ass",
            concerts_dir / "Live.sub",
            concerts_dir / "Live.idx",
            concerts_dir / "Live.info.json",
            concerts_dir / "Live.lrc",
            concerts_dir / "back.jpg",
            concerts_dir / "desktop.ini",
            artist_dir / "desktop.ini",
        ]
        vid.write_bytes(b"mp4")
        for f in companions:
            f.write_bytes(b"res")
        _set_win_attrs(concerts_dir / "desktop.ini", 0x07)
        _set_win_attrs(artist_dir / "desktop.ini", 0x07)
        _set_win_attrs(concerts_dir, 0x01)
        _set_win_attrs(artist_dir, 0x01)

        with patch.object(video_indexer, "remove_video_by_path"):
            res = delete_collection_entity(item_type="video", target_path=str(vid), permanent=True)

        self.assertTrue(res["success"])
        self.assertFalse(vid.exists())
        for f in companions:
            self.assertFalse(f.exists())
        self.assertFalse(concerts_dir.exists())
        self.assertFalse(artist_dir.exists())
        self.assertTrue(self._vid_dir.is_dir())

    def test_5_prune_empty_library_dirs_via_sync_and_protections(self) -> None:
        # 1) Dossier video orphelin d-r--- + desktop.ini ---hs-
        jd_dir = self._vid_dir / "Julien Dore"
        jd_concerts = jd_dir / "Concerts"
        jd_concerts.mkdir(parents=True, exist_ok=True)
        jd_ini = jd_dir / "desktop.ini"
        jd_ini.write_bytes(b"ini")
        _set_win_attrs(jd_ini, 0x07)
        _set_win_attrs(jd_concerts, 0x01)
        _set_win_attrs(jd_dir, 0x01)

        # 2) Enfant direct protege Mes Videos/Concerts/ (doit rester intact meme vide)
        direct_concerts = self._vid_dir / "Concerts"
        direct_concerts.mkdir(parents=True, exist_ok=True)

        # 3) Album audio orphelin ne contenant que cover.jpg + desktop.ini
        orphan_artist = self._lib_dir / "Orphan Artist"
        orphan_album = orphan_artist / "Empty Album"
        orphan_album.mkdir(parents=True, exist_ok=True)
        (orphan_album / "cover.jpg").write_bytes(b"jpg")
        orb_ini = orphan_album / "desktop.ini"
        orb_ini.write_bytes(b"ini")
        _set_win_attrs(orb_ini, 0x07)

        # 4) Dossier avec media valide (conserve)
        valid_album = self._lib_dir / "Valid Artist" / "Valid Album"
        valid_album.mkdir(parents=True, exist_ok=True)
        (valid_album / "01.mp3").write_bytes(b"mp3")

        # 5) Dossier avec fichier inconnu notes.txt (jamais supprime)
        notes_dir = self._lib_dir / "Notes Artist" / "Docs"
        notes_dir.mkdir(parents=True, exist_ok=True)
        (notes_dir / "notes.txt").write_text("ne pas supprimer", encoding="utf-8")

        # 6) Dossier reserve _imports (jamais supprime)
        imports_dir = self._lib_dir / "_imports"
        imports_dir.mkdir(parents=True, exist_ok=True)

        # Test via synchronize_videos() sur la videotheque
        with patch.object(video_indexer, "prune_missing_from_disk_cache", return_value=0), \
             patch.object(video_indexer, "invalidate_cache"):
            vs_res = synchronize_videos()
        self.assertTrue(vs_res.get("success"))
        self.assertFalse(jd_concerts.exists())
        self.assertFalse(jd_dir.exists())
        self.assertTrue(direct_concerts.is_dir())
        self.assertTrue(self._vid_dir.is_dir())

        # Test via synchronize_collection() sur la bibliotheque audio
        with patch("backend.library_sync.heal_misplaced_videos", return_value=0), \
             patch("backend.library_sync.heal_loose_tracks", return_value=0), \
             patch("backend.library_sync.heal_untagged_new_albums", return_value=0), \
             patch("backend.library_sync.heal_misplaced_albums", return_value=0), \
             patch("backend.library_sync.heal_misnamed_albums", return_value=0), \
             patch("backend.library_sync.heal_album_covers", return_value=0), \
             patch("backend.library_sync.heal_empty_artist_dirs", return_value=0), \
             patch.object(library_indexer, "scan"):
            sc_res = synchronize_collection(library_dir=str(self._lib_dir), is_automatic=False)
        self.assertEqual(sc_res.get("status"), "success")
        self.assertFalse(orphan_album.exists())
        self.assertFalse(orphan_artist.exists())
        self.assertTrue(valid_album.is_dir())
        self.assertTrue((valid_album / "01.mp3").is_file())
        self.assertTrue(notes_dir.is_dir())
        self.assertTrue((notes_dir / "notes.txt").is_file())
        self.assertTrue(imports_dir.is_dir())
        self.assertTrue(self._lib_dir.is_dir())

        # Verification idempotence directe
        self.assertEqual(prune_empty_library_dirs(library_dir=self._lib_dir, video_dir=self._vid_dir), 0)

    def test_6_no_circular_imports_across_cleanup_modules(self) -> None:
        modules = [
            "backend.tagger_pkg.fs_utils",
            "backend.collection_editor",
            "backend.library_sync",
            "backend.video_sync",
            "backend.routers.workshop_albums_router",
        ]
        for mod_name in modules:
            mod = importlib.import_module(mod_name)
            self.assertIsNotNone(mod)


if __name__ == "__main__":
    unittest.main()
