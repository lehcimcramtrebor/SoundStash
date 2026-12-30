"""
Tests unitaires : traçabilité & garde-fous d'écriture des tags, normalisation 01/NN
des numéros de pistes (mono et multi-disques) et routage Explorateur -> Sas (_external).

Exécution :
    python -m unittest scripts/test_tagging_and_sas_routing.py
"""

import asyncio
import logging
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

import backend.collection_editor as ce
import backend.library_sync as ls
from backend.config import FFMPEG_PATH, KID3_CLI_PATH, config
from backend.library_indexer import IndexedAlbum, library_indexer
from backend.routers.library_collection_router import collection_update_track_endpoint
from backend.schemas import CollectionUpdateTrackRequest
from backend.tagger_pkg.audio_metadata import get_track_metadata


def _has_real_tools() -> bool:
    return bool(
        KID3_CLI_PATH
        and Path(KID3_CLI_PATH).exists()
        and FFMPEG_PATH
        and Path(FFMPEG_PATH).exists()
    )


def _create_silent_mp3(dest: Path, tags: dict | None = None) -> Path:
    """Crée un vrai fichier MP3 minimal (0.3 s) via ffmpeg et applique les tags via kid3-cli."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            str(FFMPEG_PATH),
            "-y",
            "-f", "lavfi",
            "-i", "anullsrc=r=44100:cl=stereo",
            "-t", "0.3",
            "-q:a", "9",
            str(dest),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=15,
    )
    if tags:
        cmds = [f'cd "{dest.parent.resolve()}"', "select none", f'select "{dest.name}"']
        for k, v in tags.items():
            cmds.append(f'set "{k}" "{v}"')
        cmds.extend(["save", "exit"])
        subprocess.run(
            [str(KID3_CLI_PATH)],
            input="\n".join(cmds) + "\n",
            cwd=str(dest.parent),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
            timeout=15,
        )
    return dest


class _ListLogHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord):
        self.records.append(record)


class TestTaggingNormalizationAndSasRouting(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="ss_tag_sas_test_")
        self.root = Path(self._tmp.name)
        self.lib_dir = self.root / "library"
        self.temp_dir = self.root / "temp_downloads"
        self.lib_dir.mkdir(parents=True, exist_ok=True)
        self.temp_dir.mkdir(parents=True, exist_ok=True)

        self._orig_lib_dir = config.library_dir
        self._orig_temp_dir = config.temp_download_dir
        self._orig_export_dir = config.export_dir
        self._orig_albums = list(library_indexer.albums)
        self._orig_stability = ls._COPY_STABILITY_DELAY_SEC

        config.library_dir = str(self.lib_dir)
        config.temp_download_dir = str(self.temp_dir)
        config.export_dir = str(self.lib_dir)
        library_indexer.albums = []
        ls._COPY_STABILITY_DELAY_SEC = 0.02

    def tearDown(self):
        config.library_dir = self._orig_lib_dir
        config.temp_download_dir = self._orig_temp_dir
        config.export_dir = self._orig_export_dir
        library_indexer.albums = self._orig_albums
        ls._COPY_STABILITY_DELAY_SEC = self._orig_stability
        self._tmp.cleanup()

    @unittest.skipUnless(_has_real_tools(), "kid3-cli ou ffmpeg introuvable")
    def test_track_total_normalization_full_lifecycle_real_kid3(self):
        """
        Reproduit le scénario Best of Helmic Creations :
        01/01 -> ajout piste 2 (moving_album=True) -> ajout piste 3 avec num=3 -> suppression piste 3.
        Vérifie qu'à chaque étape toutes les pistes ont un tag '01/NN' cohérent.
        """
        alb_dir = self.lib_dir / "Helmicretro" / "Best of Helmic Creations"
        src_dir = self.lib_dir / "Artiste inconnu" / "Singles & Rips"

        t1 = _create_silent_mp3(
            alb_dir / "01 Débordé.mp3",
            {
                "title": "Débordé",
                "artist": "Le Dégeulard",
                "album artist": "Helmicretro",
                "album": "Best of Helmic Creations",
                "track number": "01/01",
                "disc number": "1/1",
            },
        )
        t2_src = _create_silent_mp3(
            src_dir / "Ré-Flex (Parkside).mp3",
            {"title": "Ré-Flex (Parkside)"},
        )
        t3_src = _create_silent_mp3(
            src_dir / "Ré-Flex (Live).mp3",
            {"title": "Ré-Flex (Live)"},
        )

        with patch.object(library_indexer, "add_or_update_album"), \
             patch.object(library_indexer, "remove_album_by_path"), \
             patch.object(ce, "_refresh_watcher_and_fingerprint"):

            # Étape 1 : Déplacement piste 2 dans l'album (doit normaliser 01/02 et 02/02)
            res2 = ce.update_or_move_track(
                track_path=str(t2_src),
                title="Ré-Flex (Parkside)",
                artist="Helmicretro",
                album_artist="Helmicretro",
                album="Best of Helmic Creations",
                track_number=2,
            )
            self.assertTrue(res2["success"])
            t2_dst = Path(res2["new_path"])
            self.assertEqual(get_track_metadata(t1)["track_number"], "01/02")
            self.assertEqual(get_track_metadata(t2_dst)["track_number"], "02/02")

            # Étape 2 : Déplacement piste 3 avec track_number=3 (doit produire 01/03, 02/03, 03/03, jamais 3/2)
            res3 = ce.update_or_move_track(
                track_path=str(t3_src),
                title="Ré-Flex (Live)",
                artist="Helmicretro",
                album_artist="Helmicretro",
                album="Best of Helmic Creations",
                track_number=3,
            )
            self.assertTrue(res3["success"])
            t3_dst = Path(res3["new_path"])
            self.assertEqual(get_track_metadata(t1)["track_number"], "01/03")
            self.assertEqual(get_track_metadata(t2_dst)["track_number"], "02/03")
            self.assertEqual(get_track_metadata(t3_dst)["track_number"], "03/03")

            # Étape 3 : Suppression piste 3 -> pistes restantes recalculées en 01/02 et 02/02
            res_del = ce.delete_collection_entity(
                target_path=str(t3_dst),
                item_type="track",
                permanent=True,
            )
            self.assertTrue(res_del["success"])
            self.assertEqual(get_track_metadata(t1)["track_number"], "01/02")
            self.assertEqual(get_track_metadata(t2_dst)["track_number"], "02/02")

    @unittest.skipUnless(_has_real_tools(), "kid3-cli ou ffmpeg introuvable")
    def test_multidisc_normalization_and_reorder_quick_real_kid3(self):
        """Vérifie le calcul séparé par disque et le padding :02d de reorder_album_tracks_quick()."""
        alb_dir = self.lib_dir / "Daft Punk" / "Alive Box"
        d1_t1 = _create_silent_mp3(
            alb_dir / "CD 1" / "01 Intro.mp3",
            {"title": "Intro", "artist": "Daft Punk", "album": "Alive Box", "track number": "1/1", "disc number": "1/2"},
        )
        d1_t2 = _create_silent_mp3(
            alb_dir / "CD 1" / "02 Robot.mp3",
            {"title": "Robot", "artist": "Daft Punk", "album": "Alive Box", "track number": "2/5", "disc number": "1/2"},
        )
        d2_t1 = _create_silent_mp3(
            alb_dir / "CD 2" / "01 Encore.mp3",
            {"title": "Encore", "artist": "Daft Punk", "album": "Alive Box", "track number": "1/1", "disc number": "2/2"},
        )
        d2_t2 = _create_silent_mp3(
            alb_dir / "CD 2" / "02 Human.mp3",
            {"title": "Human", "artist": "Daft Punk", "album": "Alive Box", "track number": "2/1", "disc number": "2/2"},
        )
        d2_t3 = _create_silent_mp3(
            alb_dir / "CD 2" / "03 Finale.mp3",
            {"title": "Finale", "artist": "Daft Punk", "album": "Alive Box", "track number": "3/2", "disc number": "2/2"},
        )

        self.assertTrue(ce._normalize_album_disc_track_totals(alb_dir, strict=True))
        self.assertEqual(get_track_metadata(d1_t1)["track_number"], "01/02")
        self.assertEqual(get_track_metadata(d1_t2)["track_number"], "02/02")
        self.assertEqual(get_track_metadata(d2_t1)["track_number"], "01/03")
        self.assertEqual(get_track_metadata(d2_t2)["track_number"], "02/03")
        self.assertEqual(get_track_metadata(d2_t3)["track_number"], "03/03")

        # Réordonnancement rapide en inversant les deux pistes du CD 1
        with patch.object(library_indexer, "add_or_update_album"), \
             patch.object(ce, "_refresh_watcher_and_fingerprint"):
            res = ce.reorder_album_tracks_quick(
                str(alb_dir),
                [str(d1_t2), str(d1_t1), str(d2_t1), str(d2_t2), str(d2_t3)],
            )
            self.assertTrue(res["success"])
            fmap = res["file_mappings"]
            new_d1_1 = Path(fmap[str(d1_t2.resolve())])
            new_d1_2 = Path(fmap[str(d1_t1.resolve())])
            self.assertEqual(get_track_metadata(new_d1_1)["track_number"], "01/02")
            self.assertEqual(get_track_metadata(new_d1_2)["track_number"], "02/02")

    @unittest.skipUnless(_has_real_tools(), "kid3-cli ou ffmpeg introuvable")
    def test_kid3_batch_failure_raises_and_logs(self):
        """Vérifie qu'un échec _run_kid3_batch=(False, err) lève RuntimeError et est loggué."""
        alb_dir = self.lib_dir / "Artiste Test" / "Album Test"
        t1 = _create_silent_mp3(
            alb_dir / "01 Track.mp3",
            {"title": "Track", "artist": "Artiste Test", "album": "Album Test", "track number": "01/01"},
        )

        handler = _ListLogHandler()
        ce.logger.addHandler(handler)
        try:
            with patch.object(ce, "_run_kid3_batch", return_value=(False, "simulation erreur kid3")), \
                 patch.object(ce, "_refresh_watcher_and_fingerprint"):
                with self.assertRaises(RuntimeError) as ctx:
                    ce.update_or_move_track(
                        track_path=str(t1),
                        title="Nouveau Titre",
                    )
                self.assertIn("simulation erreur kid3", str(ctx.exception))
            error_msgs = [r.getMessage() for r in handler.records if r.levelno >= logging.ERROR]
            self.assertTrue(any("simulation erreur kid3" in m for m in error_msgs))
        finally:
            ce.logger.removeHandler(handler)

    def test_router_logs_warning_on_busy_and_not_found(self):
        """Vérifie que HTTP 409 (CollectionEditBusyError) et 404 (FileNotFoundError) loggent un WARNING."""
        from backend.routers import library_collection_router as router_mod

        handler = _ListLogHandler()
        router_mod.logger.addHandler(handler)
        try:
            req = CollectionUpdateTrackRequest(track_path=str(self.lib_dir / "missing.mp3"), title="Test")

            with patch.object(ce, "update_or_move_track", side_effect=ce.CollectionEditBusyError("Sync occupée")):
                with self.assertRaises(HTTPException) as ctx409:
                    asyncio.run(collection_update_track_endpoint(req))
                self.assertEqual(ctx409.exception.status_code, 409)

            with patch.object(ce, "update_or_move_track", side_effect=FileNotFoundError("Introuvable")):
                with self.assertRaises(HTTPException) as ctx404:
                    asyncio.run(collection_update_track_endpoint(req))
                self.assertEqual(ctx404.exception.status_code, 404)

            warn_msgs = [r.getMessage() for r in handler.records if r.levelno == logging.WARNING]
            self.assertTrue(any("409" in m and "Sync occupée" in m for m in warn_msgs))
            self.assertTrue(any("404" in m and "Introuvable" in m for m in warn_msgs))
        finally:
            router_mod.logger.removeHandler(handler)

    @unittest.skipUnless(_has_real_tools(), "kid3-cli ou ffmpeg introuvable")
    def test_explorer_drops_routed_to_sas_and_indexed_preserved(self):
        """
        Vérifie le routage vers temp_downloads/_external/<dossier>/ pour :
        1. Fichier nu sans tags dans _imports/
        2. Fichier nu sans tags à la racine de library_dir
        3. Nouveau dossier niveau 2 sans tags (hors index) vs dossier niveau 2 déjà indexé (préservé)
        4. Collision de nom dans _external/ -> suffixe _2 sans écrasement
        """
        notifications: list[tuple[str, str, str]] = []
        temp_callbacks: list[bool] = []

        def _notify(color: str, msg: str, path: str):
            notifications.append((color, msg, path))

        orig_temp_cb = ls._global_temp_updated_callback
        ls.set_temp_updated_callback(lambda: temp_callbacks.append(True))
        try:
            # 1. Fichier nu sans tags dans _imports/
            imp_file = _create_silent_mp3(self.lib_dir / "_imports" / "Nouveau_Morceau.mp3")
            actions = ls.heal_imports_folder(self.lib_dir, notify_cb=_notify)
            self.assertGreaterEqual(actions, 1)
            self.assertFalse(imp_file.exists())
            self.assertFalse((self.lib_dir / "Artiste inconnu").exists())
            ext_dir_1 = self.temp_dir / "_external" / "Nouveau_Morceau"
            self.assertTrue((ext_dir_1 / "Nouveau_Morceau.mp3").is_file())

            # 2. Collision de nom dans _external/ -> doit créer Nouveau_Morceau_2 sans écraser
            root_dup = _create_silent_mp3(self.lib_dir / "Nouveau_Morceau.mp3")
            actions2 = ls.heal_loose_tracks(self.lib_dir, notify_cb=_notify)
            self.assertGreaterEqual(actions2, 1)
            self.assertFalse(root_dup.exists())
            self.assertFalse((self.lib_dir / "Artiste inconnu").exists())
            ext_dir_2 = self.temp_dir / "_external" / "Nouveau_Morceau_2"
            self.assertTrue((ext_dir_1 / "Nouveau_Morceau.mp3").is_file())
            self.assertTrue((ext_dir_2 / "Nouveau_Morceau.mp3").is_file())

            # 3. Niveau 2 : un album déjà indexé (protégé) vs un nouveau dossier non indexé (routé)
            indexed_dir = self.lib_dir / "Artiste Historique" / "Album Existant"
            indexed_track = _create_silent_mp3(indexed_dir / "01 Old.mp3")
            library_indexer.albums = [
                IndexedAlbum(
                    artist="Artiste Historique",
                    album="Album Existant",
                    path=str(indexed_dir.resolve()),
                    folder_name="Album Existant",
                    track_count=1,
                )
            ]

            new_untagged_dir = self.lib_dir / "Artiste inconnu" / "Dossier Brut"
            new_untagged_track = _create_silent_mp3(new_untagged_dir / "piste_brute.mp3")

            actions3 = ls.heal_untagged_new_albums(self.lib_dir, notify_cb=_notify)
            self.assertEqual(actions3, 1)
            # L'album déjà indexé est strictement préservé
            self.assertTrue(indexed_track.is_file())
            # Le nouveau dossier sans tags a été déplacé vers _external/Dossier Brut/
            self.assertFalse(new_untagged_track.exists())
            self.assertTrue((self.temp_dir / "_external" / "Dossier Brut" / "piste_brute.mp3").is_file())

            self.assertGreaterEqual(len(temp_callbacks), 3)
            self.assertTrue(any(c == "orange" and "Sas" in m for c, m, _ in notifications))
        finally:
            ls.set_temp_updated_callback(orig_temp_cb)


if __name__ == "__main__":
    unittest.main()
