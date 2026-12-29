"""
Suite de tests unitaires isolés pour la fondation SQLite locale de SoundStash v8.0
(`backend/db.py` + intégration `backend/library_indexer.py`).

100 % isolé dans tempfile.TemporaryDirectory : zéro pollution des données utilisateur,
zéro appel réseau.
"""

import json
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.db import (
    SCHEMA_VERSION,
    SoundStashDB,
    close_all_connections,
    delete_missing_tracks,
    get_all_tracks,
    get_db_stats,
    normalize_db_path,
    reset_db,
    search_tracks_sql,
    upsert_tracks_batch,
)
from backend.library_indexer import IndexedAlbum, IndexedTrack, LibraryIndexer, normalize_text


class TestSoundStashSQLiteFoundation(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_sqlite_test_")
        self.root = Path(self._tmpdir.name)
        self.db_path = self.root / "soundstash.db"
        self.db = SoundStashDB(self.db_path)

    def tearDown(self):
        try:
            self.db.close_all_connections()
        finally:
            self._tmpdir.cleanup()

    # ------------------------------------------------------------------
    # 1. Schéma v1, PRAGMA user_version, WAL, foreign_keys, index SQL
    # ------------------------------------------------------------------
    def test_01_schema_version_wal_and_indexes(self):
        conn = self.db.get_connection()

        user_ver = conn.execute("PRAGMA user_version").fetchone()[0]
        self.assertEqual(user_ver, SCHEMA_VERSION)
        self.assertEqual(user_ver, 2)

        journal_mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
        self.assertEqual(journal_mode, "wal")

        fk_enabled = int(conn.execute("PRAGMA foreign_keys").fetchone()[0])
        self.assertEqual(fk_enabled, 1)

        busy_ms = int(conn.execute("PRAGMA busy_timeout").fetchone()[0])
        self.assertGreaterEqual(busy_ms, 5000)

        tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        for expected_table in ("tracks", "albums", "usb_profiles", "app_meta", "lyrics_cache", "lyrics_offsets"):
            self.assertIn(expected_table, tables)

        indexes = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index'"
            ).fetchall()
        }
        for expected_idx in (
            "idx_tracks_artist",
            "idx_tracks_album",
            "idx_tracks_genre",
            "idx_tracks_title",
            "idx_tracks_folder_path",
            "idx_tracks_mtime",
        ):
            self.assertIn(expected_idx, indexes)

        # Vérifier les colonnes v8 de la table tracks
        track_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(tracks)").fetchall()
        }
        for col in (
            "path", "title", "artist", "album", "album_artist", "genre", "year",
            "track_number", "disc_number", "duration", "bitrate", "sample_rate",
            "file_size", "mtime", "folder_path", "cover_path",
            "lufs", "gain_db", "audio_hash", "extra_json",
        ):
            self.assertIn(col, track_cols)

        stats = get_db_stats(db=self.db)
        self.assertEqual(stats["schema_version"], 2)
        self.assertEqual(stats["journal_mode"], "wal")
        self.assertTrue(stats["exists"])
        self.assertFalse(stats["recovered_from_corruption"])

    # ------------------------------------------------------------------
    # 2. Upsert batch, mise à jour incrémentale, suppression & préservation v8
    # ------------------------------------------------------------------
    def test_02_upsert_incremental_delete_and_preserve_v8_columns(self):
        folder = str(self.root / "Music" / "Daft Punk" / "Discovery")
        p1 = str(Path(folder) / "01 One More Time.m4a")
        p2 = str(Path(folder) / "02 Aerodynamic.m4a")
        p3 = str(Path(folder) / "03 Digital Love.m4a")

        count = upsert_tracks_batch(
            [
                {
                    "path": p1,
                    "title": "One More Time",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "genre": "Electronic",
                    "year": "2001",
                    "track_number": 1,
                    "duration": 320.0,
                    "bitrate": 256,
                    "folder_path": folder,
                    "lufs": -13.8,
                    "gain_db": -0.2,
                    "audio_hash": "sha256:aaa111",
                    "custom_flag": "kept-in-extra",
                },
                {
                    "path": p2,
                    "title": "Aerodynamic",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "genre": "Electronic",
                    "year": "2001",
                    "track_number": 2,
                    "duration": 207.0,
                    "bitrate": 256,
                    "folder_path": folder,
                },
                {
                    "path": p3,
                    "title": "Digital Love",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "genre": "Electronic",
                    "year": "2001",
                    "track_number": 3,
                    "duration": 301.0,
                    "bitrate": 256,
                    "folder_path": folder,
                },
            ],
            db=self.db,
        )
        self.assertEqual(count, 3)

        # Ré-indexation de p1 SANS lufs/gain_db/audio_hash -> doit préserver les valeurs v8
        upsert_tracks_batch(
            [
                {
                    "path": p1,
                    "title": "One More Time (Remastered)",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "genre": "French House",
                    "year": "2001",
                    "track_number": 1,
                    "duration": 321.0,
                    "bitrate": 320,
                    "folder_path": folder,
                }
            ],
            db=self.db,
        )

        tracks = {t["path"]: t for t in get_all_tracks(db=self.db)}
        t1 = tracks[normalize_db_path(p1)]
        self.assertEqual(t1["title"], "One More Time (Remastered)")
        self.assertEqual(t1["genre"], "French House")
        self.assertEqual(t1["bitrate"], 320)
        self.assertAlmostEqual(t1["lufs"], -13.8, places=3)
        self.assertAlmostEqual(t1["gain_db"], -0.2, places=3)
        self.assertEqual(t1["audio_hash"], "sha256:aaa111")

        # Mise à jour explicite d'une valeur v8
        upsert_tracks_batch(
            [
                {
                    "path": p1,
                    "title": "One More Time (Remastered)",
                    "artist": "Daft Punk",
                    "album": "Discovery",
                    "genre": "French House",
                    "folder_path": folder,
                    "lufs": -14.0,
                }
            ],
            db=self.db,
        )
        t1_updated = {t["path"]: t for t in get_all_tracks(db=self.db)}[normalize_db_path(p1)]
        self.assertAlmostEqual(t1_updated["lufs"], -14.0, places=3)
        self.assertAlmostEqual(t1_updated["gain_db"], -0.2, places=3)
        self.assertEqual(t1_updated["audio_hash"], "sha256:aaa111")

        # Suppression des pistes disparues (p3 supprimé du disque)
        deleted = delete_missing_tracks([p1, p2], db=self.db)
        self.assertEqual(deleted, 1)
        remaining = get_all_tracks(db=self.db)
        self.assertEqual(len(remaining), 2)
        self.assertNotIn(normalize_db_path(p3), {t["path"] for t in remaining})

        # Reset propre
        reset_db(db=self.db)
        self.assertEqual(len(get_all_tracks(db=self.db)), 0)

    # ------------------------------------------------------------------
    # 3. Recherche SQL rapide (artiste, album, titre, genre) + perf
    # ------------------------------------------------------------------
    def test_03_fast_sql_search_and_performance(self):
        batch = []
        genres = ["Synthwave", "Rock", "Jazz", "Electronic", "Classical"]
        for i in range(600):
            art = f"Artist {i % 30:02d}"
            alb = f"Album {i % 60:02d}"
            gen = genres[i % len(genres)]
            folder = str(self.root / "Lib" / art / alb)
            batch.append({
                "path": str(Path(folder) / f"{(i % 12) + 1:02d} Track {i}.m4a"),
                "title": f"Track Title {i}",
                "artist": art,
                "album": alb,
                "genre": gen,
                "year": str(1990 + (i % 35)),
                "track_number": (i % 12) + 1,
                "duration": 180 + (i % 120),
                "folder_path": folder,
            })

        # Ajouter une cible précise
        special_folder = str(self.root / "Lib" / "Kavinsky" / "OutRun")
        batch.append({
            "path": str(Path(special_folder) / "03 Nightcall.m4a"),
            "title": "Nightcall",
            "artist": "Kavinsky",
            "album": "OutRun",
            "genre": "Outrun Synthwave",
            "year": "2013",
            "track_number": 3,
            "duration": 258,
            "folder_path": special_folder,
        })

        inserted = upsert_tracks_batch(batch, db=self.db)
        self.assertEqual(inserted, 601)

        t0 = time.perf_counter()
        res_artist = search_tracks_sql(artist="kavinsky", db=self.db)
        res_album = search_tracks_sql(album="outrun", db=self.db)
        res_title = search_tracks_sql(title="nightcall", db=self.db)
        res_genre = search_tracks_sql(genre="Outrun Synthwave", db=self.db)
        res_multi = search_tracks_sql(query="kavinsky nightcall", db=self.db)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        self.assertEqual(len(res_artist), 1)
        self.assertEqual(res_artist[0]["title"], "Nightcall")
        self.assertEqual(len(res_album), 1)
        self.assertEqual(len(res_title), 1)
        self.assertEqual(len(res_genre), 1)
        self.assertEqual(len(res_multi), 1)

        res_jazz = search_tracks_sql(genre="Jazz", limit=50, db=self.db)
        self.assertEqual(len(res_jazz), 50)
        self.assertTrue(all(r["genre"] == "Jazz" for r in res_jazz))

        # 5 requêtes SQL indexées sur 601 pistes doivent rester très rapides (< 500ms même en CI lent)
        self.assertLess(elapsed_ms, 500.0, f"Recherche SQL trop lente: {elapsed_ms:.1f}ms")

    # ------------------------------------------------------------------
    # 4. Quarantaine automatique .corrupt.bak + reconstruction saine
    # ------------------------------------------------------------------
    def test_04_corrupt_db_quarantine_and_auto_rebuild(self):
        corrupt_dir = self.root / "corrupt_case"
        corrupt_dir.mkdir(parents=True, exist_ok=True)
        corrupt_db_path = corrupt_dir / "soundstash.db"
        corrupt_payload = b"THIS_IS_NOT_A_VALID_SQLITE_DATABASE_HEADER_CORRUPTED!!!" * 20
        corrupt_db_path.write_bytes(corrupt_payload)

        # Déposer également un faux fichier -wal corrompu
        Path(str(corrupt_db_path) + "-wal").write_bytes(b"BROKEN_WAL_BYTES")

        recovered_db = SoundStashDB(corrupt_db_path)
        try:
            self.assertTrue(recovered_db.recovered_from_corruption)

            bak_path = corrupt_dir / "soundstash.db.corrupt.bak"
            self.assertTrue(bak_path.is_file(), "soundstash.db.corrupt.bak doit être créé")
            self.assertEqual(bak_path.read_bytes(), corrupt_payload)

            stats = recovered_db.get_db_stats()
            self.assertEqual(stats["schema_version"], SCHEMA_VERSION)
            self.assertEqual(stats["journal_mode"], "wal")
            self.assertTrue(stats["recovered_from_corruption"])

            # Vérifier que la base reconstruite est 100 % fonctionnelle
            n = recovered_db.upsert_tracks_batch([
                {
                    "path": str(corrupt_dir / "01 Clean.m4a"),
                    "title": "Clean Track",
                    "artist": "Phoenix",
                    "album": "Alpha Zulu",
                    "folder_path": str(corrupt_dir),
                }
            ])
            self.assertEqual(n, 1)
            self.assertEqual(len(recovered_db.get_all_tracks()), 1)
        finally:
            recovered_db.close_all_connections()

    # ------------------------------------------------------------------
    # 5. Libération complète des verrous Windows après close_all_connections()
    # ------------------------------------------------------------------
    def test_05_close_all_connections_releases_windows_file_locks(self):
        lock_tmp = Path(tempfile.mkdtemp(prefix="soundstash_winlock_test_"))
        try:
            lock_db = SoundStashDB(lock_tmp / "soundstash.db")
            # Ouvrir des connexions sur plusieurs threads + écritures WAL
            worker_errors = []

            def _worker(idx: int):
                try:
                    lock_db.upsert_tracks_batch([
                        {
                            "path": str(lock_tmp / f"track_{idx}.m4a"),
                            "title": f"Lock Test {idx}",
                            "artist": "Tester",
                            "album": "WinLock",
                            "folder_path": str(lock_tmp),
                        }
                    ])
                    _ = lock_db.search_tracks_sql(artist="Tester")
                except Exception as exc:
                    worker_errors.append(exc)

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(4)]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertEqual(worker_errors, [])

            # Libération explicite de toutes les connexions + WAL TRUNCATE
            close_all_connections(db=lock_db)
            with lock_db._conn_lock:
                self.assertEqual(len(lock_db._connections), 0)

            # Suppression complète du dossier temporaire : ne doit lever aucune PermissionError sur Windows
            shutil.rmtree(lock_tmp)
            self.assertFalse(lock_tmp.exists())
        finally:
            if lock_tmp.exists():
                shutil.rmtree(lock_tmp, ignore_errors=True)

    # ------------------------------------------------------------------
    # 6. Accès concurrent multi-threads (lecture + écriture sans database is locked)
    # ------------------------------------------------------------------
    def test_06_concurrent_multithread_read_write_no_lock_errors(self):
        errors = []
        writes_per_thread = 15
        writer_count = 4
        reader_count = 4

        def _writer(wid: int):
            try:
                for step in range(writes_per_thread):
                    folder = str(self.root / "Concurrent" / f"Artist_{wid}")
                    self.db.upsert_tracks_batch([
                        {
                            "path": str(Path(folder) / f"{step:02d}_song.m4a"),
                            "title": f"Concurrent Song {wid}-{step}",
                            "artist": f"Artist {wid}",
                            "album": f"Album {wid}",
                            "genre": "Electro",
                            "folder_path": folder,
                        }
                    ])
            except Exception as exc:
                errors.append(f"writer-{wid}: {exc!r}")

        def _reader(rid: int):
            try:
                for _ in range(25):
                    _ = self.db.search_tracks_sql(genre="Electro", limit=50)
                    _ = self.db.get_db_stats()
            except Exception as exc:
                errors.append(f"reader-{rid}: {exc!r}")

        threads = [
            threading.Thread(target=_writer, args=(w,)) for w in range(writer_count)
        ] + [
            threading.Thread(target=_reader, args=(r,)) for r in range(reader_count)
        ]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

        self.assertEqual(errors, [], f"Erreurs multi-threads SQLite: {errors}")
        all_tracks = self.db.get_all_tracks()
        self.assertEqual(len(all_tracks), writer_count * writes_per_thread)

    # ------------------------------------------------------------------
    # 7. Intégration LibraryIndexer : import JSON -> SQLite, reload cold, v8 préservé
    # ------------------------------------------------------------------
    def test_07_library_indexer_json_migration_and_sqlite_roundtrip(self):
        iso_dir = self.root / "indexer_iso"
        iso_dir.mkdir(parents=True, exist_ok=True)
        album_dir = iso_dir / "Music" / "M83" / "Hurry Up We're Dreaming"
        album_dir.mkdir(parents=True, exist_ok=True)
        audio_file = album_dir / "01 Midnight City.m4a"
        audio_file.write_bytes(b"FAKE_AUDIO_BYTES")

        legacy_json = iso_dir / ".library_cache.json"
        iso_db_path = iso_dir / "soundstash.db"

        legacy_payload = {
            "scanned_at": 1700000123.5,
            "albums": [
                {
                    "path": str(album_dir),
                    "folder_name": album_dir.name,
                    "artist": "M83",
                    "album": "Hurry Up We're Dreaming",
                    "year": "2011",
                    "genre": "Electronic",
                    "track_count": 1,
                    "cover_file": None,
                    "mtime": album_dir.stat().st_mtime,
                    "norm_artist": normalize_text("M83"),
                    "norm_album": normalize_text("Hurry Up We're Dreaming"),
                    "source": "library",
                    "tracks": [
                        {
                            "title": "Midnight City",
                            "norm_title": normalize_text("Midnight City"),
                            "base_title": normalize_text("Midnight City"),
                            "duration_sec": 243,
                            "duration_str": "4:03",
                            "bitrate_kbps": 256,
                            "filename": "01 Midnight City.m4a",
                        }
                    ],
                }
            ],
        }
        legacy_json.write_text(json.dumps(legacy_payload, indent=2), encoding="utf-8")

        # 7A. Démarrage sur ancien JSON + SQLite inexistant -> import auto dans SQLite
        idx1 = LibraryIndexer(cache_file=legacy_json, db_path=iso_db_path)
        try:
            self.assertEqual(len(idx1.albums), 1)
            self.assertTrue(iso_db_path.is_file())
            self.assertEqual(idx1.get_db_stats()["albums_count"], 1)
            self.assertEqual(idx1.get_db_stats()["tracks_count"], 1)

            # Simuler l'enregistrement de métriques v8 (ReplayGain/LUFS + hash) sur la piste
            idx1._db.upsert_tracks_batch([
                {
                    "path": str(audio_file),
                    "title": "Midnight City",
                    "artist": "M83",
                    "album": "Hurry Up We're Dreaming",
                    "folder_path": str(album_dir),
                    "lufs": -12.4,
                    "gain_db": -1.6,
                    "audio_hash": "hash_m83_mc",
                }
            ])

            # Une sauvegarde de ré-indexation ne doit PAS écraser lufs / gain_db / audio_hash
            idx1.save_cache()
            sql_hits = idx1.search_tracks(query="Midnight City")
            self.assertEqual(len(sql_hits), 1)
            self.assertAlmostEqual(sql_hits[0]["lufs"], -12.4, places=3)
            self.assertAlmostEqual(sql_hits[0]["gain_db"], -1.6, places=3)
            self.assertEqual(sql_hits[0]["audio_hash"], "hash_m83_mc")
        finally:
            idx1.close_db()

        # 7B. Suppression du JSON -> un second LibraryIndexer recharge 100 % des champs depuis SQLite
        legacy_json.unlink()
        idx2 = LibraryIndexer(cache_file=legacy_json, db_path=iso_db_path)
        try:
            self.assertEqual(len(idx2.albums), 1)
            reloaded = idx2.albums[0]
            self.assertEqual(reloaded.artist, "M83")
            self.assertEqual(reloaded.album, "Hurry Up We're Dreaming")
            self.assertEqual(reloaded.year, "2011")
            self.assertEqual(reloaded.genre, "Electronic")
            self.assertEqual(reloaded.track_count, 1)
            self.assertEqual(len(reloaded.tracks), 1)
            self.assertEqual(reloaded.tracks[0].title, "Midnight City")
            self.assertEqual(reloaded.tracks[0].duration_sec, 243)
            self.assertEqual(reloaded.tracks[0].duration_str, "4:03")
            self.assertEqual(reloaded.tracks[0].bitrate_kbps, 256)
            self.assertEqual(reloaded.tracks[0].filename, "01 Midnight City.m4a")
            self.assertAlmostEqual(idx2.last_scanned_at, 1700000123.5, places=1)

            # 7C. Mise à jour tags & suppression incrémentale
            idx2.update_album_tags(album_dir, genre="Synthpop", year="2012")
            hits_updated = idx2.search_tracks(genre="Synthpop")
            self.assertEqual(len(hits_updated), 1)
            self.assertEqual(hits_updated[0]["year"], "2012")
            self.assertAlmostEqual(hits_updated[0]["lufs"], -12.4, places=3)

            idx2.remove_album_by_path(album_dir)
            self.assertEqual(len(idx2.albums), 0)
            self.assertEqual(idx2.get_db_stats()["albums_count"], 0)
            self.assertEqual(idx2.get_db_stats()["tracks_count"], 0)
        finally:
            idx2.close_db()


if __name__ == "__main__":
    unittest.main(verbosity=2)
