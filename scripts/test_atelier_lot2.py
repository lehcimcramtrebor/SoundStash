"""
Tests unitaires dédiés — Lot 2 Atelier SoundStash (Intégration Transactionnelle & Cache Atomique)
Exécutés intégralement dans tempfile.TemporaryDirectory (0 pollution des données utilisateur) :
  1. export_all_temp_albums() préserve _external/, _Hors_Analyse/, .downloading/, updates/, .*
     et exporte correctement un album Multi-CD (CD 1/, CD 2/ sans fichier audio à la racine).
  2. Simulation d'erreur de copie sur la piste 3/4 : retour success=False, copy_errors >= 1,
     et 100 % des fichiers sources préservés dans temp_downloads/ (0 fichier .exp_tmp résiduel).
  3. Mode merge entre un album existant contenant '01 - Song.mp3' et un nouvel album contenant
     '01 Song.m4a' + '02 New.m4a' -> 0 doublon sur la piste 01, piste 02 bien ajoutée
     (+ vérification de l'alignement canonique '{track:02d} {title}' dans library_sync).
  4. Mode overwrite ne laisse aucun ancien fichier audio orphelin au nom ou format différent.
  5. suspend_library_watcher() empêche tout scan/sync pendant l'export (et rafraîchit la signature
     en sortie), skip_uniformize évite la double passe kid3-cli, et LibraryIndexer._save_to_cache()
     écrit atomiquement sous verrou thread-safe sans fichier .tmp résiduel.
  6. export_all_temp_albums() sur 3 albums n'écrit .library_cache.json qu'une seule fois.
"""

import asyncio
import json
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import atomic_write_json, config
from backend import library_indexer as li_mod
from backend.library_indexer import library_indexer
from backend import library_sync
from backend.routers.workshop_albums_router import clear_all_temp_endpoint
from backend.tagger_pkg.album_info import invalidate_album_cache
from backend.tagger_pkg.export import export_album, export_all_temp_albums


def _write_audio(path: Path, payload: bytes = b"FAKE_AUDIO_STREAM_PAYLOAD_12345") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return path


def _write_album_meta(album_dir: Path, artist: str, title: str, year: str = "2024", total_tracks: int = 0) -> None:
    album_dir.mkdir(parents=True, exist_ok=True)
    meta = {"artist": artist, "title": title, "album": title, "year": year}
    if total_tracks > 0:
        meta["total_tracks"] = total_tracks
    (album_dir / ".album_meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")


class TestAtelierLot2SafeIntegration(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_lot2_test_")
        self.base = Path(self._tmpdir.name)
        self.temp_dir = self.base / "temp_downloads"
        self.lib_dir = self.base / "MasterLibrary"
        self.export_dir = self.base / "FallbackExport"
        self.cache_dir = self.base / "config_cache"
        for d in (self.temp_dir, self.lib_dir, self.export_dir, self.cache_dir):
            d.mkdir(parents=True, exist_ok=True)

        # Sauvegarder l'état global complet pour 0 pollution
        self._orig_temp_dir = config.temp_download_dir
        self._orig_lib_dir = config.library_dir
        self._orig_export_dir = config.export_dir
        self._orig_smart_export = config.smart_export
        self._orig_naming_pattern = config.naming_pattern

        self._orig_cache_file = library_indexer.cache_file
        self._orig_albums = list(library_indexer.albums)
        self._orig_last_scanned = library_indexer.last_scanned_at
        self._orig_fingerprint_file = library_sync._FINGERPRINT_FILE
        self._orig_clean_sig = library_sync._last_clean_sync_signature
        self._orig_lib_cb = library_sync._global_library_updated_callback
        self._orig_temp_cb = library_sync._global_temp_updated_callback

        config.temp_download_dir = str(self.temp_dir)
        config.library_dir = str(self.lib_dir)
        config.export_dir = str(self.export_dir)
        config.smart_export = True
        config.naming_pattern = "{track:02d} {title}"

        library_indexer.cache_file = self.cache_dir / ".library_cache.json"
        library_indexer.albums = []
        library_indexer._rebuild_index()
        library_sync._FINGERPRINT_FILE = self.cache_dir / ".sync_fingerprint.json"
        invalidate_album_cache(None)

    def tearDown(self):
        config.temp_download_dir = self._orig_temp_dir
        config.library_dir = self._orig_lib_dir
        config.export_dir = self._orig_export_dir
        config.smart_export = self._orig_smart_export
        config.naming_pattern = self._orig_naming_pattern

        library_indexer.cache_file = self._orig_cache_file
        library_indexer.albums = self._orig_albums
        library_indexer.last_scanned_at = self._orig_last_scanned
        library_indexer._rebuild_index()

        library_sync._FINGERPRINT_FILE = self._orig_fingerprint_file
        library_sync._last_clean_sync_signature = self._orig_clean_sig
        library_sync.set_library_updated_callback(self._orig_lib_cb)
        library_sync.set_temp_updated_callback(self._orig_temp_cb)
        invalidate_album_cache(None)
        self._tmpdir.cleanup()

    # ------------------------------------------------------------------
    # 1. Préservation des dossiers réservés & export Multi-CD
    # ------------------------------------------------------------------
    def test_01_export_all_preserves_reserved_dirs_and_exports_multicd(self):
        # Dossiers réservés / cachés qui ne doivent JAMAIS être purgés ni exportés par export_all_temp_albums
        ext_file = _write_audio(self.temp_dir / "_external" / "SoundCloud Rip" / "01 Track.mp3")
        hors_file = self.temp_dir / "_Hors_Analyse" / "readme.txt"
        hors_file.parent.mkdir(parents=True, exist_ok=True)
        hors_file.write_text("quarantine", encoding="utf-8")
        staging_file = _write_audio(self.temp_dir / ".downloading" / "task99" / "InFlight" / "01.m4a.part")
        upd_file = self.temp_dir / "updates" / "SoundStash-Setup.exe"
        upd_file.parent.mkdir(parents=True, exist_ok=True)
        upd_file.write_bytes(b"EXE")
        dot_file = self.temp_dir / ".custom_hidden" / "keep.json"
        dot_file.parent.mkdir(parents=True, exist_ok=True)
        dot_file.write_text("{}", encoding="utf-8")

        # Album Multi-CD (0 fichier audio à la racine, uniquement dans CD 1/ et CD 2/)
        multicd_src = self.temp_dir / "Pink Floyd - The Wall"
        _write_album_meta(multicd_src, "Pink Floyd", "The Wall", "1979")
        _write_audio(multicd_src / "CD 1" / "01 In The Flesh.m4a", b"CD1_TRACK1")
        _write_audio(multicd_src / "CD 1" / "02 The Thin Ice.m4a", b"CD1_TRACK2")
        _write_audio(multicd_src / "CD 2" / "01 Hey You.m4a", b"CD2_TRACK1")
        (multicd_src / "cover.jpg").write_bytes(b"\xff\xd8\xff\xe0FAKE_JPEG")

        res = export_all_temp_albums(self.temp_dir, delete_temp=True)
        self.assertTrue(res["success"], f"export_all failed: {res}")
        self.assertEqual(res["exported_albums_count"], 1)

        dest_wall = self.lib_dir / "Pink Floyd" / "The Wall"
        self.assertTrue((dest_wall / "CD 1" / "01 In The Flesh.m4a").is_file())
        self.assertTrue((dest_wall / "CD 1" / "02 The Thin Ice.m4a").is_file())
        self.assertTrue((dest_wall / "CD 2" / "01 Hey You.m4a").is_file())
        self.assertTrue((dest_wall / "cover.jpg").is_file())
        self.assertFalse(multicd_src.exists())

        # Tous les dossiers réservés et cachés sont 100 % intacts
        self.assertTrue(ext_file.is_file())
        self.assertTrue(hors_file.is_file())
        self.assertTrue(staging_file.is_file())
        self.assertTrue(upd_file.is_file())
        self.assertTrue(dot_file.is_file())

        # Vérifie aussi que clear_all_temp_endpoint respecte les mêmes exclusions
        regular_temp = _write_audio(self.temp_dir / "Temp To Clear" / "01.m4a")
        with mock.patch("backend.routers.workshop_albums_router.TEMP_DOWNLOAD_DIR", self.temp_dir), \
             mock.patch("backend.routers.workshop_albums_router.dispatch_temp_updated"):
            clear_res = asyncio.run(clear_all_temp_endpoint())
        self.assertTrue(clear_res["success"])
        self.assertFalse(regular_temp.parent.exists())
        self.assertTrue(ext_file.is_file())
        self.assertTrue(hors_file.is_file())
        self.assertTrue(staging_file.is_file())
        self.assertTrue(upd_file.is_file())
        self.assertTrue(dot_file.is_file())

    # ------------------------------------------------------------------
    # 2. Copie transactionnelle : échec piste 3/4 -> success=False & 100 % source préservée
    # ------------------------------------------------------------------
    def test_02_copy_failure_mid_album_preserves_all_source_files(self):
        alb_src = self.temp_dir / "Justice - Cross"
        _write_album_meta(alb_src, "Justice", "Cross", "2007", total_tracks=4)
        t1 = _write_audio(alb_src / "01 Genesis.m4a", b"TRACK_1_BYTES")
        t2 = _write_audio(alb_src / "02 Let There Be Light.m4a", b"TRACK_2_BYTES")
        t3 = _write_audio(alb_src / "03 D.A.N.C.E.m4a", b"TRACK_3_BYTES")
        t4 = _write_audio(alb_src / "04 Newjack.m4a", b"TRACK_4_BYTES")

        real_copy2 = shutil.copy2
        copy_calls = 0

        def flaky_copy2(src, dst, *args, **kwargs):
            nonlocal copy_calls
            if Path(src).suffix.lower() == ".m4a":
                copy_calls += 1
                if copy_calls == 3:
                    raise OSError("Simulated Google Drive disconnected on track 3")
            return real_copy2(src, dst, *args, **kwargs)

        with mock.patch("backend.tagger_pkg.export.shutil.copy2", side_effect=flaky_copy2):
            res = export_album(alb_src, delete_temp=True)

        self.assertFalse(res["success"])
        self.assertGreaterEqual(res["copy_errors"], 1)
        self.assertIn("error", res)

        # Zéro perte : les 4 pistes sources ET .album_meta.json sont toujours dans temp_downloads
        for f in (t1, t2, t3, t4, alb_src / ".album_meta.json"):
            self.assertTrue(f.is_file(), f"Source file lost after failed export: {f}")

        # Aucun fichier temporaire .exp_tmp résiduel dans la destination
        dest_dir = Path(res["export_dir"])
        if dest_dir.exists():
            leftover_tmps = [p for p in dest_dir.rglob("*") if ".exp_tmp." in p.name]
            self.assertEqual(leftover_tmps, [])

    # ------------------------------------------------------------------
    # 3. Mode merge intelligent (multi-extensions & séparateurs) + nommage canonique library_sync
    # ------------------------------------------------------------------
    def test_03_smart_merge_prevents_cross_format_and_separator_duplicates(self):
        # Vérifie l'harmonisation du nommage dans library_sync
        self.assertEqual(
            library_sync._format_canonical_track_filename(1, "One More Time", ".m4a"),
            "01 One More Time.m4a",
        )

        # Album existant dans la Collection Maître avec '01 - Song.mp3'
        existing_alb = self.lib_dir / "Daft Punk" / "Discovery"
        existing_t1 = _write_audio(existing_alb / "01 - Song.mp3", b"EXISTING_MP3_V1")

        # Nouvel album dans temp_downloads avec '01 Song.m4a' + '02 New.m4a'
        incoming_alb = self.temp_dir / "Daft Punk - Discovery"
        _write_album_meta(incoming_alb, "Daft Punk", "Discovery", "2001")
        _write_audio(incoming_alb / "01 Song.m4a", b"INCOMING_M4A_DUP")
        _write_audio(incoming_alb / "02 New.m4a", b"INCOMING_M4A_NEW")

        res = export_album(incoming_alb, delete_temp=True, conflict_policy="merge")
        self.assertTrue(res["success"])
        self.assertEqual(res["skipped_duplicates_count"], 1)
        self.assertFalse(incoming_alb.exists())

        # '01 - Song.mp3' préservé intact, '01 Song.m4a' ignoré (0 doublon), '02 New.m4a' ajouté
        self.assertTrue(existing_t1.is_file())
        self.assertEqual(existing_t1.read_bytes(), b"EXISTING_MP3_V1")
        self.assertFalse((existing_alb / "01 Song.m4a").exists())
        self.assertTrue((existing_alb / "02 New.m4a").is_file())

        audio_in_dest = sorted(
            f.name for f in existing_alb.iterdir() if f.is_file() and f.suffix.lower() in {".mp3", ".m4a"}
        )
        self.assertEqual(audio_in_dest, ["01 - Song.mp3", "02 New.m4a"])

    # ------------------------------------------------------------------
    # 4. Mode overwrite propre : purge des anciennes pistes au nom/format différent
    # ------------------------------------------------------------------
    def test_04_overwrite_removes_stale_audio_files_with_different_names_or_formats(self):
        existing_alb = self.lib_dir / "Muse" / "Absolution"
        _write_audio(existing_alb / "01 - Intro (Old Rip).mp3", b"OLD_1")
        _write_audio(existing_alb / "02 - Apocalypse Please.flac", b"OLD_2")
        _write_audio(existing_alb / "99 - Bonus Orphan.mp3", b"OLD_99")

        incoming_alb = self.temp_dir / "Muse - Absolution"
        _write_album_meta(incoming_alb, "Muse", "Absolution", "2003")
        _write_audio(incoming_alb / "01 Intro.m4a", b"NEW_1")
        _write_audio(incoming_alb / "02 Apocalypse Please.m4a", b"NEW_2")

        res = export_album(incoming_alb, delete_temp=True, conflict_policy="overwrite")
        self.assertTrue(res["success"])
        self.assertEqual(res["removed_stale_count"], 3)
        self.assertFalse(incoming_alb.exists())

        remaining_files = sorted(
            f.name for f in existing_alb.iterdir()
            if f.is_file() and f.suffix.lower() in {".mp3", ".flac", ".m4a"}
        )
        self.assertEqual(remaining_files, ["01 Intro.m4a", "02 Apocalypse Please.m4a"])

    # ------------------------------------------------------------------
    # 5. Pause LibraryWatcher, skip_uniformize & écriture atomique .library_cache.json
    # ------------------------------------------------------------------
    def test_05_watcher_suspension_skip_uniformize_and_atomic_cache_write(self):
        watcher = library_sync.LibraryWatcher(check_interval=1.0)
        watcher.refresh_signatures()
        sync_calls = []

        with mock.patch("backend.library_sync.synchronize_collection", side_effect=lambda *a, **k: sync_calls.append(1) or {"status": "success"}):
            with library_sync.suspend_library_watcher():
                self.assertTrue(library_sync.is_library_watcher_suspended())
                # Modification disque pendant l'export : le watcher suspendu ne doit PAS scanner
                _write_audio(self.lib_dir / "Air" / "Moon Safari" / "01 La Femme d'Argent.m4a")
                lib_ch, tmp_ch = watcher.poll_once(settle_delay=False)
                self.assertEqual((lib_ch, tmp_ch), (False, False))
                self.assertEqual(sync_calls, [])

            self.assertFalse(library_sync.is_library_watcher_suspended())
            # À la sortie du bloc, la signature a été rafraîchie sur l'instance globale library_watcher
            self.assertIsNotNone(library_sync.library_watcher._last_signature)
            lib_ch_global, tmp_ch_global = library_sync.library_watcher.poll_once(settle_delay=False)
            self.assertEqual((lib_ch_global, tmp_ch_global), (False, False))
            self.assertEqual(sync_calls, [])

        # Vérifie que skip_uniformize=True empêche la double passe uniformize_album (kid3-cli)
        src_skip = self.temp_dir / "Phoenix - Wolfgang Amadeus Phoenix"
        _write_album_meta(src_skip, "Phoenix", "Wolfgang Amadeus Phoenix", "2009")
        _write_audio(src_skip / "01 Lisztomania.m4a")
        with mock.patch("backend.tagger_pkg.export.uniformize_album") as mock_unif:
            res_skip = export_album(
                src_skip,
                delete_temp=True,
                custom_album="Wolfgang Amadeus Phoenix",
                custom_artist="Phoenix",
                skip_uniformize=True,
            )
        self.assertTrue(res_skip["success"])
        mock_unif.assert_not_called()

        # Vérifie l'écriture atomique & thread-safe de .library_cache.json (0 fichier .tmp résiduel)
        errors = []

        def _concurrent_writer():
            try:
                for _ in range(8):
                    library_indexer._save_to_cache()
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=_concurrent_writer) for _ in range(4)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

        self.assertEqual(errors, [])
        self.assertTrue(library_indexer.cache_file.is_file())
        loaded_cache = json.loads(library_indexer.cache_file.read_text(encoding="utf-8"))
        self.assertIn("albums", loaded_cache)
        tmp_leftovers = [p for p in self.cache_dir.iterdir() if ".tmp." in p.name]
        self.assertEqual(tmp_leftovers, [])

    # ------------------------------------------------------------------
    # 6. export_all_temp_albums() sur 3 albums n'écrit .library_cache.json qu'une seule fois
    # ------------------------------------------------------------------
    def test_06_export_all_writes_library_cache_only_once_for_batch(self):
        for idx, (art, alb) in enumerate(
            [("Kavinsky", "OutRun"), ("M83", "Hurry Up We're Dreaming"), ("Carpenter Brut", "Trilogy")],
            start=1,
        ):
            d = self.temp_dir / f"{art} - {alb}"
            _write_album_meta(d, art, alb, f"201{idx}")
            _write_audio(d / "01 Intro.m4a", f"AUDIO_{idx}_1".encode("utf-8"))
            _write_audio(d / "02 Main.m4a", f"AUDIO_{idx}_2".encode("utf-8"))

        cache_write_paths: list[Path] = []

        def spy_atomic_write(path, data, indent=2):
            p = Path(path)
            if p.resolve() == library_indexer.cache_file.resolve():
                cache_write_paths.append(p)
            return atomic_write_json(path, data, indent=indent)

        with mock.patch.object(li_mod, "atomic_write_json", side_effect=spy_atomic_write):
            res = export_all_temp_albums(self.temp_dir, delete_temp=True)

        self.assertTrue(res["success"])
        self.assertEqual(res["exported_albums_count"], 3)
        self.assertEqual(len(cache_write_paths), 1, f"Expected 1 cache write, got {len(cache_write_paths)}")
        self.assertEqual(len(library_indexer.albums), 3)


if __name__ == "__main__":
    unittest.main()
