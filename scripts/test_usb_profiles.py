"""
Suite de tests unitaires isolés pour Export USB v2 (Profils nommés SQLite,
Manifeste sécurisé & Synchronisation incrémentale avec Diff).

100 % isolé dans tempfile.TemporaryDirectory : zéro appel réseau, zéro pollution utilisateur.
"""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.db import (
    SoundStashDB,
    delete_usb_profile,
    get_usb_profile,
    list_usb_profiles,
    update_usb_profile_sync_time,
    upsert_usb_profile,
)
from backend.exporter import ExportManager
from backend.usb_profiles import (
    MANIFEST_FILENAME,
    compute_usb_sync_diff,
    execute_usb_profile_sync,
    is_safe_manifest_rel_path,
    load_usb_manifest_safe,
)


class TestUsbProfilesAndIncrementalSync(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_usb_prof_test_")
        self.root = Path(self._tmpdir.name)
        self.db = SoundStashDB(self.root / "soundstash.db")
        self.src_dir = self.root / "library" / "Daft Punk" / "Discovery"
        self.src_dir.mkdir(parents=True, exist_ok=True)
        self.usb_dir = self.root / "usb_drive"
        self.usb_dir.mkdir(parents=True, exist_ok=True)
        self.manager = ExportManager()

    def tearDown(self):
        try:
            self.db.close_all_connections()
        finally:
            self._tmpdir.cleanup()

    def _make_track(self, filename: str, content: bytes) -> dict:
        p = self.src_dir / filename
        p.write_bytes(content)
        return {
            "type": "track",
            "path": str(p),
            "title": p.stem,
            "artist": "Daft Punk",
            "album": "Discovery",
        }

    # ------------------------------------------------------------------
    # 1. CRUD profils USB dans SQLite
    # ------------------------------------------------------------------
    def test_01_sqlite_usb_profiles_crud(self):
        self.assertEqual(list_usb_profiles(db=self.db), [])

        created = upsert_usb_profile(
            None,
            "Autoradio Clio",
            {"profile": "original", "audio_mode": "copy", "car_safe": False, "target_path": str(self.usb_dir)},
            db=self.db,
        )
        pid = created["id"]
        self.assertTrue(pid.startswith("usb_"))
        self.assertEqual(created["name"], "Autoradio Clio")
        self.assertIsNone(created["last_sync_at"])

        fetched = get_usb_profile(pid, db=self.db)
        self.assertIsNotNone(fetched)
        self.assertEqual(fetched["config"]["target_path"], str(self.usb_dir))

        ok_ts = update_usb_profile_sync_time(pid, "2026-12-27T10:00:00+00:00", db=self.db)
        self.assertTrue(ok_ts)
        fetched2 = get_usb_profile(pid, db=self.db)
        self.assertEqual(fetched2["last_sync_at"], "2026-12-27T10:00:00+00:00")

        # Mise à jour du profil -> préserve last_sync_at existant
        updated = upsert_usb_profile(
            pid,
            "Autoradio Clio v2",
            {"profile": "original", "audio_mode": "copy", "car_safe": False, "target_path": str(self.usb_dir)},
            db=self.db,
        )
        self.assertEqual(updated["name"], "Autoradio Clio v2")
        self.assertEqual(updated["last_sync_at"], "2026-12-27T10:00:00+00:00")
        self.assertEqual(len(list_usb_profiles(db=self.db)), 1)

        self.assertTrue(delete_usb_profile(pid, db=self.db))
        self.assertIsNone(get_usb_profile(pid, db=self.db))
        self.assertEqual(list_usb_profiles(db=self.db), [])

    # ------------------------------------------------------------------
    # 2. 1ère sync complète -> 2e sync no-op -> 3e sync incrémentale (+1 / ~1 / -1)
    # ------------------------------------------------------------------
    def test_02_full_sync_noop_and_incremental_diff_add_update_delete(self):
        t1 = self._make_track("01 One More Time.m4a", b"AUDIO_TRACK_ONE_V1" * 100)
        t2 = self._make_track("02 Aerodynamic.m4a", b"AUDIO_TRACK_TWO_V1" * 100)

        profile = upsert_usb_profile(
            "usb_sync_demo",
            "Clé Test",
            {
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": False,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": [t1, t2],
            },
            db=self.db,
        )

        # Prévisualisation Diff avant 1ère sync : +2 ajouts
        diff1 = compute_usb_sync_diff(profile, manager=self.manager)
        self.assertEqual(diff1["counts"]["to_add"], 2)
        self.assertEqual(diff1["counts"]["to_update"], 0)
        self.assertEqual(diff1["counts"]["unchanged"], 0)
        self.assertEqual(diff1["counts"]["to_delete"], 0)
        self.assertTrue(diff1["target_exists"])
        self.assertTrue(diff1["enough_space"])

        # 1ère synchronisation complète
        res1 = execute_usb_profile_sync("usb_sync_demo", db=self.db, manager=self.manager, wait=True)
        self.assertTrue(res1["success"])
        self.assertTrue((self.usb_dir / MANIFEST_FILENAME).is_file())
        manifest1, corrupt1 = load_usb_manifest_safe(self.usb_dir)
        self.assertFalse(corrupt1)
        self.assertEqual(len(manifest1["files"]), 2)
        self.assertEqual(manifest1["profile_id"], "usb_sync_demo")
        self.assertIsNotNone(get_usb_profile("usb_sync_demo", db=self.db)["last_sync_at"])

        # 2e sync sans changement : 0 ajout, 0 update, 2 inchangés, aucun fichier réécrit
        diff2 = compute_usb_sync_diff(profile, manager=self.manager)
        self.assertEqual(diff2["counts"]["to_add"], 0)
        self.assertEqual(diff2["counts"]["to_update"], 0)
        self.assertEqual(diff2["counts"]["unchanged"], 2)
        self.assertEqual(diff2["counts"]["to_delete"], 0)

        res2 = execute_usb_profile_sync("usb_sync_demo", db=self.db, manager=self.manager, wait=True)
        self.assertTrue(res2["success"])
        self.assertTrue(res2.get("nothing_to_do"))

        # 3e sync : ajout de t3, modification de t1 (taille + mtime), retrait de t2
        t3 = self._make_track("03 Digital Love.m4a", b"AUDIO_TRACK_THREE_V1" * 100)
        p1 = Path(t1["path"])
        p1.write_bytes(b"AUDIO_TRACK_ONE_MODIFIED_LONGER_PAYLOAD" * 120)
        os.utime(p1, (p1.stat().st_atime + 5, p1.stat().st_mtime + 5))

        profile_v2 = upsert_usb_profile(
            "usb_sync_demo",
            "Clé Test",
            {
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": False,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": [t1, t3],
            },
            db=self.db,
        )

        diff3 = compute_usb_sync_diff(profile_v2, manager=self.manager)
        self.assertEqual(diff3["counts"]["to_add"], 1)
        self.assertEqual(diff3["counts"]["to_update"], 1)
        self.assertEqual(diff3["counts"]["unchanged"], 0)
        self.assertEqual(diff3["counts"]["to_delete"], 1)

        res3 = execute_usb_profile_sync("usb_sync_demo", db=self.db, manager=self.manager, wait=True)
        self.assertTrue(res3["success"])
        manifest3, _ = load_usb_manifest_safe(self.usb_dir)
        self.assertEqual(len(manifest3["files"]), 2)
        # Vérifier que t2 a bien été supprimé et que t1 + t3 sont présents
        all_rel = list(manifest3["files"].keys())
        self.assertTrue(any("One More Time" in r for r in all_rel))
        self.assertTrue(any("Digital Love" in r for r in all_rel))
        self.assertFalse(any("Aerodynamic" in r for r in all_rel))

    # ------------------------------------------------------------------
    # 3. Protection fichiers personnels, anti-traversal & manifeste corrompu
    # ------------------------------------------------------------------
    def test_03_personal_files_preserved_anti_traversal_and_corrupt_manifest(self):
        # Fichiers personnels hors manifeste sur la clé USB
        notes = self.usb_dir / "notes_perso.txt"
        notes.write_text("Mes notes importantes", encoding="utf-8")
        photos_dir = self.usb_dir / "Photos"
        photos_dir.mkdir(parents=True, exist_ok=True)
        photo = photos_dir / "vacances.jpg"
        photo.write_bytes(b"FAKE_JPEG_PERSONAL_PHOTO")

        # Fichier hors de la clé ciblé par une tentative de path traversal
        outside_file = self.root / "hors_cle.txt"
        outside_file.write_text("NE JAMAIS SUPPRIMER", encoding="utf-8")

        # Validation unitaire directe de is_safe_manifest_rel_path
        self.assertIsNone(is_safe_manifest_rel_path("../hors_cle.txt", self.usb_dir))
        self.assertIsNone(is_safe_manifest_rel_path("sub/../../hors_cle.txt", self.usb_dir))
        self.assertIsNone(is_safe_manifest_rel_path("/etc/passwd", self.usb_dir))
        self.assertIsNone(is_safe_manifest_rel_path(MANIFEST_FILENAME, self.usb_dir))

        t1 = self._make_track("01 KeepMe.m4a", b"KEEP_ME_AUDIO" * 50)
        # Injecter un manifeste contenant une entrée traversal malveillante + une ancienne piste valide
        evil_manifest = {
            "version": 1,
            "profile_id": "usb_sec",
            "files": {
                "../hors_cle.txt": {"source_size": 10},
                "Daft Punk/Discovery/09 OldRemoved.m4a": {"source_size": 10},
            },
            "playlists": [],
            "covers": [],
        }
        old_removed = self.usb_dir / "Daft Punk" / "Discovery" / "09 OldRemoved.m4a"
        old_removed.parent.mkdir(parents=True, exist_ok=True)
        old_removed.write_bytes(b"OLD_TRACK_BYTES")
        (self.usb_dir / MANIFEST_FILENAME).write_text(json.dumps(evil_manifest), encoding="utf-8")

        profile = upsert_usb_profile(
            "usb_sec",
            "Clé Sécurité",
            {
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": False,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": [t1],
            },
            db=self.db,
        )

        diff = compute_usb_sync_diff(profile, manager=self.manager)
        self.assertEqual(diff["rejected_manifest_paths"], 1)
        self.assertEqual(diff["counts"]["to_delete"], 1)
        self.assertEqual(diff["to_delete"][0]["rel_path"], "Daft Punk/Discovery/09 OldRemoved.m4a")

        res = execute_usb_profile_sync("usb_sec", db=self.db, manager=self.manager, wait=True)
        self.assertTrue(res["success"])

        # Fichiers personnels & fichier hors clé 100 % INTACTS ; seule l'ancienne piste du manifeste est supprimée
        self.assertTrue(notes.is_file())
        self.assertTrue(photo.is_file())
        self.assertTrue(outside_file.is_file())
        self.assertFalse(old_removed.exists())

        # Manifeste corrompu -> aucun crash lors du diff
        (self.usb_dir / MANIFEST_FILENAME).write_text("{CORRUPT JSON!!!", encoding="utf-8")
        diff_corrupt = compute_usb_sync_diff(profile, manager=self.manager)
        self.assertTrue(diff_corrupt["manifest_corrupt"])
        self.assertEqual(diff_corrupt["counts"]["total_expected"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
