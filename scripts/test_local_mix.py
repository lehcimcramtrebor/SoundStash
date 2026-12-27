"""
Tests unitaires isolés pour backend/local_mix.py.
100 % hors-ligne dans tempfile.TemporaryDirectory : zéro appel réseau, zéro pollution utilisateur.
"""

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.local_mix import recommend_local_mix


class TestLocalMixEdgeCases(unittest.TestCase):
    def test_empty_library_returns_clean_exhausted(self):
        res = recommend_local_mix(
            seed_track={"title": "Ghost", "artist": "", "genre": ""},
            albums=[],
            stats_cache={},
            check_files_exist=False,
        )
        self.assertTrue(res["success"])
        self.assertEqual(res["tracks"], [])
        self.assertTrue(res["exhausted"])

    def test_single_track_without_genre_or_artist_no_infinite_loop(self):
        with tempfile.TemporaryDirectory() as td:
            alb_dir = Path(td) / "Unknown"
            alb_dir.mkdir()
            f1 = alb_dir / "01 Solo.m4a"
            f1.write_bytes(b"AUDIO")

            albums = [{
                "path": str(alb_dir),
                "artist": "",
                "album": "Solo",
                "genre": "",
                "year": None,
                "tracks": [{"filename": "01 Solo.m4a", "title": "Solo", "artist": "", "genre": "", "duration_sec": 180}],
            }]
            res = recommend_local_mix(
                seed_path=str(f1),
                count=10,
                albums=albums,
                stats_cache={str(f1): {"path": str(f1), "play_count": "bad", "last_played": "nan"}},
                check_files_exist=True,
            )
            self.assertTrue(res["success"])
            self.assertEqual(res["tracks"], [])
            self.assertTrue(res["exhausted"])

    def test_deleted_files_skipped_and_no_nearby_duplicates_without_artist(self):
        with tempfile.TemporaryDirectory() as td:
            alb1 = Path(td) / "Alb1"
            alb2 = Path(td) / "Alb2"
            alb1.mkdir()
            alb2.mkdir()
            seed_f = alb1 / "01 Seed.m4a"
            alive_f = alb2 / "02 Same Title.m4a"
            dup_f = alb2 / "03 Same Title.m4a"
            missing_f = alb2 / "04 Deleted.m4a"
            seed_f.write_bytes(b"A")
            alive_f.write_bytes(b"B")
            dup_f.write_bytes(b"C")
            # missing_f volontairement non créé sur disque

            albums = [
                {
                    "path": str(alb1),
                    "artist": "",
                    "album": "Alb1",
                    "genre": "",
                    "tracks": [{"filename": "01 Seed.m4a", "title": "Seed", "artist": "", "duration_sec": 200}],
                },
                {
                    "path": str(alb2),
                    "artist": "",
                    "album": "Alb2",
                    "genre": "",
                    "tracks": [
                        {"filename": "02 Same Title.m4a", "title": "Same Title", "artist": "", "duration_sec": 200},
                        {"filename": "03 Same Title.m4a", "title": "Same Title", "artist": "", "duration_sec": 200},
                        {"filename": "04 Deleted.m4a", "title": "Deleted", "artist": "", "duration_sec": 200},
                    ],
                },
            ]

            res = recommend_local_mix(
                seed_path=str(seed_f),
                count=5,
                albums=albums,
                stats_cache={},
                rng_seed=42,
                check_files_exist=True,
            )
            self.assertTrue(res["success"])
            # 04 Deleted ignoré + 03 Same Title dédoublonné (même titre sans artiste) -> exactement 1 piste
            self.assertEqual(len(res["tracks"]), 1)
            self.assertEqual(res["tracks"][0]["title"], "Same Title")


if __name__ == "__main__":
    unittest.main(verbosity=2)
