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
from unittest import mock

from PIL import Image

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
from backend.exporter import ExportManager, compute_audio_target_path
from backend.usb_profiles import (
    MANIFEST_FILENAME,
    compute_usb_sync_diff,
    execute_usb_profile_sync,
    is_safe_manifest_rel_path,
    load_usb_manifest_safe,
    normalize_profile_config,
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

    # ------------------------------------------------------------------
    # 4. Mode playlist artist_album : vrai numéro de piste conservé, pochette & .m3u8
    # ------------------------------------------------------------------
    def test_04_playlist_artist_album_preserves_original_track_num_cover_and_m3u8(self):
        Image.new("RGB", (400, 400), (40, 120, 200)).save(self.src_dir / "cover.png", format="PNG")
        t5 = self.src_dir / "05 Nightvision.m4a"
        t5.write_bytes(b"FAKE_M4A_TRACK_FIVE" * 120)

        fake_pl = {
            "id": "pl_album_mode",
            "name": "Mes Pépites",
            "items": [
                {
                    "type": "audio",
                    "path": str(t5),
                    "title": "Nightvision",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "track_num": 5,
                    "duration": 104,
                }
            ],
        }

        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=fake_pl):
            res = self.manager.start_export({
                "export_name": "Export Album Mode",
                "destination_dir": str(self.usb_dir),
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": True,
                "generate_playlist": True,
                "items": [{"type": "playlist", "id": "pl_album_mode", "playlist_id": "pl_album_mode", "path": "playlist:pl_album_mode"}],
                "playlist_export_modes": {"pl_album_mode": "artist_album"},
            })
            self.assertTrue(res["success"])
            if self.manager.worker_thread:
                self.manager.worker_thread.join(timeout=20.0)

        st = self.manager.get_status()
        self.assertEqual(st["status"], "completed", f"Erreurs: {st['errors']}")
        expected_track = self.usb_dir / "Daft Punk" / "Discovery" / "05 - Nightvision.m4a"
        self.assertTrue(expected_track.is_file(), f"Attendu {expected_track}, trouvé: {list(self.usb_dir.rglob('*'))}")
        self.assertTrue((self.usb_dir / "Daft Punk" / "Discovery" / "cover.jpg").is_file())

        m3u8 = self.usb_dir / "Mes Pépites.m3u8"
        self.assertTrue(m3u8.is_file())
        lines = [ln.strip() for ln in m3u8.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]
        self.assertEqual(lines, ["Daft Punk/Discovery/05 - Nightvision.m4a"])

    # ------------------------------------------------------------------
    # 5. Mode playlist_folder : Playlists/<Nom>/01 - ... + padding 3 chiffres si >= 100
    # ------------------------------------------------------------------
    def test_05_playlist_folder_ordering_and_3digit_padding(self):
        t_a = self.src_dir / "07 Superheroes.m4a"
        t_b = self.src_dir / "02 Aerodynamic.m4a"
        t_a.write_bytes(b"TRACK_A_BYTES" * 80)
        t_b.write_bytes(b"TRACK_B_BYTES" * 80)

        fake_pl = {
            "id": "pl_folder_mode",
            "name": "Soiree Chill",
            "items": [
                {"type": "audio", "path": str(t_a), "title": "Superheroes", "artist": "Daft Punk", "album": "Discovery", "track_num": 7, "duration": 237},
                {"type": "audio", "path": str(t_b), "title": "Aerodynamic", "artist": "Daft Punk", "album": "Discovery", "track_num": 2, "duration": 212},
            ],
        }

        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=fake_pl):
            res = self.manager.start_export({
                "destination_dir": str(self.usb_dir),
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": True,
                "generate_playlist": True,
                "items": [{"type": "playlist", "id": "pl_folder_mode", "playlist_id": "pl_folder_mode", "path": "playlist:pl_folder_mode"}],
                "playlist_export_modes": {"pl_folder_mode": "playlist_folder"},
            })
            self.assertTrue(res["success"])
            if self.manager.worker_thread:
                self.manager.worker_thread.join(timeout=20.0)

        f1 = self.usb_dir / "Playlists" / "Soiree Chill" / "01 - Daft Punk - Superheroes.m4a"
        f2 = self.usb_dir / "Playlists" / "Soiree Chill" / "02 - Daft Punk - Aerodynamic.m4a"
        self.assertTrue(f1.is_file(), f"Manquant {f1}")
        self.assertTrue(f2.is_file(), f"Manquant {f2}")
        self.assertFalse((self.usb_dir / "Playlists" / "Soiree Chill" / "cover.jpg").exists())

        m3u8 = self.usb_dir / "Soiree Chill.m3u8"
        self.assertTrue(m3u8.is_file())
        lines = [ln.strip() for ln in m3u8.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]
        self.assertEqual(lines, [
            "Playlists/Soiree Chill/01 - Daft Punk - Superheroes.m4a",
            "Playlists/Soiree Chill/02 - Daft Punk - Aerodynamic.m4a",
        ])

        # Vérifier le padding sur 3 chiffres pour une playlist de 100 titres ou plus
        folder_100, stem_1 = compute_audio_target_path(
            dest_root=self.usb_dir,
            item={
                "source_path": str(t_a),
                "item_type": "track",
                "title": "Superheroes",
                "artist": "Daft Punk",
                "album": "Discovery",
                "track_num": 7,
                "from_playlist": True,
                "playlist_seq": 1,
                "playlist_export_mode": "playlist_folder",
                "playlist_name": "Mega 120",
                "playlist_total": 120,
            },
            idx=1,
            seq_digits=3,
            folder_structure="artist_album_track",
            car_safe=False,
        )
        self.assertEqual(folder_100, self.usb_dir / "Playlists" / "Mega 120")
        self.assertEqual(stem_1, "001 - Daft Punk - Superheroes")

    # ------------------------------------------------------------------
    # 6. 2 playlists simultanées (modes opposés) + persistance SQLite + profil legacy
    # ------------------------------------------------------------------
    def test_06_two_playlists_opposite_modes_sqlite_persistence_and_legacy_compat(self):
        t5 = self.src_dir / "05 Nightvision.m4a"
        t5.write_bytes(b"SHARED_TRACK_FIVE" * 100)

        other_dir = self.root / "library" / "Justice" / "Cross"
        other_dir.mkdir(parents=True, exist_ok=True)
        t9 = other_dir / "09 Waters of Nazareth.m4a"
        t9.write_bytes(b"JUSTICE_TRACK_NINE" * 100)

        playlists_map = {
            "pl_a": {
                "id": "pl_a",
                "name": "Bibliotheque Choix",
                "items": [
                    {"type": "audio", "path": str(t5), "title": "Nightvision", "artist": "Daft Punk", "album": "Discovery", "track_num": 5, "duration": 104},
                ],
            },
            "pl_b": {
                "id": "pl_b",
                "name": "Mix Soiree",
                "items": [
                    {"type": "audio", "path": str(t5), "title": "Nightvision", "artist": "Daft Punk", "album": "Discovery", "track_num": 5, "duration": 104},
                    {"type": "audio", "path": str(t9), "title": "Waters of Nazareth", "artist": "Justice", "album": "Cross", "track_num": 9, "duration": 265},
                ],
            },
        }

        cfg_in = {
            "profile": "original",
            "audio_mode": "copy",
            "car_safe": False,
            "folder_structure": "artist_album_track",
            "copy_cover_art": False,
            "generate_playlist": True,
            "delete_orphans": True,
            "target_path": str(self.usb_dir),
            "items": [
                {"type": "playlist", "id": "pl_a", "playlist_id": "pl_a", "path": "playlist:pl_a"},
                {"type": "playlist", "id": "pl_b", "playlist_id": "pl_b", "path": "playlist:pl_b"},
            ],
            "playlist_export_modes": {
                "pl_a": "artist_album",
                "pl_b": "playlist_folder",
            },
        }
        upsert_usb_profile("usb_dual", "Cle Mixte", normalize_profile_config(cfg_in), db=self.db)
        reloaded = get_usb_profile("usb_dual", db=self.db)
        self.assertEqual(
            reloaded["config"]["playlist_export_modes"],
            {"pl_a": "artist_album", "pl_b": "playlist_folder"},
        )

        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", side_effect=lambda pid: playlists_map.get(pid)):
            res = execute_usb_profile_sync("usb_dual", db=self.db, manager=self.manager, wait=True)
            self.assertTrue(res["success"])

        self.assertTrue((self.usb_dir / "Daft Punk" / "Discovery" / "05 - Nightvision.m4a").is_file())
        self.assertTrue((self.usb_dir / "Playlists" / "Mix Soiree" / "01 - Daft Punk - Nightvision.m4a").is_file())
        self.assertTrue((self.usb_dir / "Playlists" / "Mix Soiree" / "02 - Justice - Waters of Nazareth.m4a").is_file())

        m3u_a = [ln.strip() for ln in (self.usb_dir / "Bibliotheque Choix.m3u8").read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]
        m3u_b = [ln.strip() for ln in (self.usb_dir / "Mix Soiree.m3u8").read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]
        self.assertEqual(m3u_a, ["Daft Punk/Discovery/05 - Nightvision.m4a"])
        self.assertEqual(m3u_b, [
            "Playlists/Mix Soiree/01 - Daft Punk - Nightvision.m4a",
            "Playlists/Mix Soiree/02 - Justice - Waters of Nazareth.m4a",
        ])

        # Rétrocompatibilité stricte : profil SQLite historique SANS clé playlist_export_modes
        legacy_cfg = {
            "profile": "original",
            "audio_mode": "copy",
            "car_safe": False,
            "target_path": str(self.usb_dir),
            "items": [{"type": "playlist", "id": "pl_a", "playlist_id": "pl_a", "path": "playlist:pl_a"}],
        }
        upsert_usb_profile("usb_legacy", "Ancien Profil", legacy_cfg, db=self.db)
        legacy_loaded = get_usb_profile("usb_legacy", db=self.db)
        norm_legacy = normalize_profile_config(legacy_loaded["config"])
        self.assertEqual(norm_legacy["playlist_export_modes"], {})
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", side_effect=lambda pid: playlists_map.get(pid)):
            diff_leg = compute_usb_sync_diff(legacy_loaded, manager=self.manager)
            self.assertEqual(diff_leg["counts"]["total_expected"], 1)

    # ------------------------------------------------------------------
    # 7. Bascule incrémentale de mode : purge des anciens chemins sans toucher l'album sélectionné
    # ------------------------------------------------------------------
    def test_07_incremental_mode_switch_cleans_old_paths_without_touching_selected_album(self):
        t5 = self.src_dir / "05 Nightvision.m4a"
        t5.write_bytes(b"ALBUM_AND_PL_TRACK" * 100)

        other_dir = self.root / "library" / "Air" / "Moon Safari"
        other_dir.mkdir(parents=True, exist_ok=True)
        t4 = other_dir / "04 Kelly Watch the Stars.m4a"
        t4.write_bytes(b"PL_ONLY_TRACK" * 100)

        pl_switch = {
            "id": "pl_sw",
            "name": "Route",
            "items": [
                {"type": "audio", "path": str(t5), "title": "Nightvision", "artist": "Daft Punk", "album": "Discovery", "track_num": 5, "duration": 104},
                {"type": "audio", "path": str(t4), "title": "Kelly Watch the Stars", "artist": "Air", "album": "Moon Safari", "track_num": 4, "duration": 225},
            ],
        }

        base_items = [
            {"type": "track", "path": str(t5), "title": "Nightvision", "artist": "Daft Punk", "album": "Discovery", "track_num": 5},
            {"type": "playlist", "id": "pl_sw", "playlist_id": "pl_sw", "path": "playlist:pl_sw"},
        ]

        # Passe 1 : playlist en mode playlist_folder + piste d'album sélectionnée
        upsert_usb_profile(
            "usb_switch",
            "Cle Switch",
            normalize_profile_config({
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": True,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": base_items,
                "playlist_export_modes": {"pl_sw": "playlist_folder"},
            }),
            db=self.db,
        )

        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_switch):
            r1 = execute_usb_profile_sync("usb_switch", db=self.db, manager=self.manager, wait=True)
            self.assertTrue(r1["success"])

        alb_t5 = self.usb_dir / "Daft Punk" / "Discovery" / "05 - Nightvision.m4a"
        pl_f1 = self.usb_dir / "Playlists" / "Route" / "01 - Daft Punk - Nightvision.m4a"
        pl_f2 = self.usb_dir / "Playlists" / "Route" / "02 - Air - Kelly Watch the Stars.m4a"
        air_t4 = self.usb_dir / "Air" / "Moon Safari" / "04 - Kelly Watch the Stars.m4a"
        self.assertTrue(alb_t5.is_file())
        self.assertTrue(pl_f1.is_file())
        self.assertTrue(pl_f2.is_file())
        self.assertFalse(air_t4.exists())

        # Passe 2 : bascule vers artist_album -> supprime Playlists/Route/*, déduplique t5, ajoute Air/Moon Safari/04
        prof_p2 = upsert_usb_profile(
            "usb_switch",
            "Cle Switch",
            normalize_profile_config({
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": True,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": base_items,
                "playlist_export_modes": {"pl_sw": "artist_album"},
            }),
            db=self.db,
        )
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_switch):
            diff2 = compute_usb_sync_diff(prof_p2, manager=self.manager)
            self.assertEqual(diff2["counts"]["unchanged"], 1)
            self.assertEqual(diff2["counts"]["to_add"], 1)
            self.assertEqual(diff2["counts"]["to_delete"], 2)
            r2 = execute_usb_profile_sync("usb_switch", db=self.db, manager=self.manager, wait=True)
            self.assertTrue(r2["success"])

        self.assertTrue(alb_t5.is_file())
        self.assertTrue(air_t4.is_file())
        self.assertFalse(pl_f1.exists())
        self.assertFalse(pl_f2.exists())

        # Passe 3 : retour vers playlist_folder -> purge Air/Moon Safari/04 mais GARDE alb_t5 (car sélectionné hors playlist) !
        upsert_usb_profile(
            "usb_switch",
            "Cle Switch",
            normalize_profile_config({
                "profile": "original",
                "audio_mode": "copy",
                "car_safe": False,
                "folder_structure": "artist_album_track",
                "copy_cover_art": False,
                "generate_playlist": True,
                "delete_orphans": True,
                "target_path": str(self.usb_dir),
                "items": base_items,
                "playlist_export_modes": {"pl_sw": "playlist_folder"},
            }),
            db=self.db,
        )
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_switch):
            r3 = execute_usb_profile_sync("usb_switch", db=self.db, manager=self.manager, wait=True)
            self.assertTrue(r3["success"])

        self.assertTrue(alb_t5.is_file(), "La piste de l'album sélectionné ne doit JAMAIS être supprimée")
        self.assertFalse(air_t4.exists(), "L'ancienne piste issue uniquement de la playlist doit être purgée")
        self.assertTrue(pl_f1.is_file())
        self.assertTrue(pl_f2.is_file())


if __name__ == "__main__":
    unittest.main(verbosity=2)
