"""
Suite de tests unitaires isolés pour le service de paroles locales v8.0
(`backend/lyrics_service.py`).

100 % isolé dans tempfile.TemporaryDirectory : zéro appel réseau,
zéro pollution des données utilisateur.
"""

import struct
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import lyrics_service as ls


def _make_fake_id3_uslt_mp3(text: str) -> bytes:
    """Construit un en-tête ID3v2.3 minimal valide contenant une frame USLT UTF-8."""
    text_bytes = text.encode("utf-8")
    # enc=3 (UTF-8), lang='fra', desc='', sep=\x00, lyrics
    frame_body = b"\x03fra\x00" + text_bytes
    frame = b"USLT" + struct.pack(">I", len(frame_body)) + b"\x00\x00" + frame_body
    sz = len(frame)
    syncsafe = bytes([
        (sz >> 21) & 0x7F,
        (sz >> 14) & 0x7F,
        (sz >> 7) & 0x7F,
        sz & 0x7F,
    ])
    return b"ID3\x03\x00\x00" + syncsafe + frame


def _make_fake_flac_with_lyrics(tag_name: str, text: str) -> bytes:
    """Construit un fichier FLAC minimal contenant un bloc Vorbis Comment avec paroles."""
    vendor = b"SoundStashTest"
    comment = f"{tag_name}={text}".encode("utf-8")
    vdata = (
        struct.pack("<I", len(vendor))
        + vendor
        + struct.pack("<I", 1)
        + struct.pack("<I", len(comment))
        + comment
    )
    blen = len(vdata)
    # last-metadata-block flag (0x80) | block_type 4 (VORBIS_COMMENT)
    header = bytes([0x84, (blen >> 16) & 0xFF, (blen >> 8) & 0xFF, blen & 0xFF])
    return b"fLaC" + header + vdata


def _make_fake_mp4_with_lyr(text: str) -> bytes:
    """Construit un conteneur MP4/M4A minimal contenant un atome ©lyr."""
    raw = text.encode("utf-8")
    data_box = struct.pack(">I", 16 + len(raw)) + b"data" + b"\x00\x00\x00\x01\x00\x00\x00\x00" + raw
    lyr_box = struct.pack(">I", 8 + len(data_box)) + b"\xa9lyr" + data_box
    ftyp = struct.pack(">I", 16) + b"ftypM4A " + b"\x00\x00\x00\x00"
    return ftyp + lyr_box


class TestLyricsService(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_lyrics_test_")
        self.root = Path(self._tmpdir.name)

    def tearDown(self):
        self._tmpdir.cleanup()

    # ------------------------------------------------------------------
    # 1. Parseur LRC complet (xx, xxx, ss, multi-timestamps, offset, métadonnées)
    # ------------------------------------------------------------------
    def test_01_parse_lrc_formats_multi_timestamps_and_offset(self):
        lrc = (
            "[ar:Daft Punk]\n"
            "[ti:Digital Love]\n"
            "[al:Discovery]\n"
            "[by:SoundStash]\n"
            "[length:04:58]\n"
            "[offset:-1000]\n"
            "[00:00.50]Intro clamped to zero\n"
            "[00:12.00][01:24.500]Refrain dupliqué\n"
            "[00:30]Ligne sans millisecondes\n"
        )
        res = ls.parse_lrc(lrc)
        self.assertTrue(res["synced"])
        lines = res["lines"]
        self.assertEqual(len(lines), 4)

        # Clamped >= 0.0 (0.50 - 1.0 = 0.0)
        self.assertEqual(lines[0]["time"], 0.0)
        self.assertEqual(lines[0]["text"], "Intro clamped to zero")

        # Chronologique : 11.0s, 29.0s, 83.5s
        self.assertAlmostEqual(lines[1]["time"], 11.0, places=3)
        self.assertEqual(lines[1]["text"], "Refrain dupliqué")
        self.assertAlmostEqual(lines[2]["time"], 29.0, places=3)
        self.assertEqual(lines[2]["text"], "Ligne sans millisecondes")
        self.assertAlmostEqual(lines[3]["time"], 83.5, places=3)
        self.assertEqual(lines[3]["text"], "Refrain dupliqué")

        # Aucune métadonnée dans plain_text
        self.assertNotIn("Daft Punk", res["plain_text"])
        self.assertIn("Refrain dupliqué", res["plain_text"])

    # ------------------------------------------------------------------
    # 2. Sidecar .lrc multi-encodages (UTF-8 BOM, CP1252) & priorité sur tags
    # ------------------------------------------------------------------
    def test_02_sidecar_lrc_encodings_and_priority_over_embedded(self):
        track_cp = self.root / "01 Été Indien.mp3"
        track_cp.write_bytes(_make_fake_id3_uslt_mp3("Embedded should lose to sidecar"))
        lrc_cp = self.root / "01 Été Indien.lrc"
        lrc_cp.write_bytes("[00:05.25]Tu sais, je n'ai jamais été aussi heureux\n".encode("cp1252"))

        res = ls.get_track_lyrics(track_cp)
        self.assertTrue(res["found"])
        self.assertTrue(res["synced"])
        self.assertEqual(res["source"], "lrc_file")
        self.assertEqual(res["lines"][0]["text"], "Tu sais, je n'ai jamais été aussi heureux")
        self.assertAlmostEqual(res["lines"][0]["time"], 5.25, places=2)

        # UTF-8 avec BOM + plafond 512 Ko sans crash
        track_bom = self.root / "02 Big.m4a"
        track_bom.write_bytes(b"FAKE")
        lrc_bom = self.root / "02 Big.lrc"
        lrc_bom.write_bytes("\ufeff[00:01.00]Première ligne\n".encode("utf-8") + (b"x" * (ls.MAX_LRC_BYTES + 4096)))
        res_bom = ls.get_track_lyrics(track_bom)
        self.assertTrue(res_bom["found"])
        self.assertTrue(res_bom["synced"])
        self.assertEqual(res_bom["lines"][0]["text"], "Première ligne")

    # ------------------------------------------------------------------
    # 3. Tags embarqués via mutagen (SYLT, USLT + promotion LRC, FLAC, MP4 ©lyr)
    # ------------------------------------------------------------------
    def test_03_embedded_tags_via_mutagen_mock(self):
        fake_mp3 = self.root / "song.mp3"
        fake_mp3.write_bytes(b"FAKE_MP3")

        class _FakeTags(dict):
            def __init__(self, sylt=None, uslt=None, extra=None):
                super().__init__(extra or {})
                self._sylt = sylt or []
                self._uslt = uslt or []

            def getall(self, key):
                if key == "SYLT":
                    return self._sylt
                if key == "USLT":
                    return self._uslt
                return []

        fake_mutagen = types.ModuleType("mutagen")

        # 3A. ID3 SYLT prioritaire sur USLT
        sylt_frame = types.SimpleNamespace(format=2, text=[("Line two", 8500), ("Line one", 2000)])
        uslt_frame = types.SimpleNamespace(text="Static fallback")
        fake_mutagen.File = lambda _p: types.SimpleNamespace(tags=_FakeTags(sylt=[sylt_frame], uslt=[uslt_frame]))
        with mock.patch.dict(sys.modules, {"mutagen": fake_mutagen}):
            res_sylt = ls.get_track_lyrics(fake_mp3)
        self.assertTrue(res_sylt["found"])
        self.assertTrue(res_sylt["synced"])
        self.assertEqual(res_sylt["source"], "embedded_sylt")
        self.assertEqual(res_sylt["lines"][0], {"time": 2.0, "text": "Line one"})
        self.assertEqual(res_sylt["lines"][1], {"time": 8.5, "text": "Line two"})

        # 3B. ID3 USLT contenant des timestamps LRC -> promotion automatique synced=True
        uslt_lrc = types.SimpleNamespace(text="[00:10.00]Promoted line\n[00:20.50]Second line")
        fake_mutagen.File = lambda _p: types.SimpleNamespace(tags=_FakeTags(uslt=[uslt_lrc]))
        with mock.patch.dict(sys.modules, {"mutagen": fake_mutagen}):
            res_uslt = ls.get_track_lyrics(fake_mp3)
        self.assertTrue(res_uslt["found"])
        self.assertTrue(res_uslt["synced"])
        self.assertEqual(res_uslt["source"], "embedded_uslt")
        self.assertEqual(len(res_uslt["lines"]), 2)

        # 3C. MP4 ©lyr
        fake_mutagen.File = lambda _p: types.SimpleNamespace(tags=_FakeTags(extra={"\xa9lyr": ["Couplet 1\nRefrain"]}))
        with mock.patch.dict(sys.modules, {"mutagen": fake_mutagen}):
            res_mp4 = ls.get_track_lyrics(fake_mp3)
        self.assertTrue(res_mp4["found"])
        self.assertFalse(res_mp4["synced"])
        self.assertEqual(res_mp4["source"], "embedded_tag")
        self.assertIn("Couplet 1", res_mp4["plain_text"])

        # 3D. FLAC / OGG Vorbis UNSYNCEDLYRICS
        fake_mutagen.File = lambda _p: types.SimpleNamespace(tags=_FakeTags(extra={"UNSYNCEDLYRICS": ["Flac lyrics"]}))
        with mock.patch.dict(sys.modules, {"mutagen": fake_mutagen}):
            res_flac = ls.get_track_lyrics(fake_mp3)
        self.assertTrue(res_flac["found"])
        self.assertFalse(res_flac["synced"])
        self.assertEqual(res_flac["source"], "embedded_tag")
        self.assertEqual(res_flac["plain_text"], "Flac lyrics")

    # ------------------------------------------------------------------
    # 4. Repli stdlib binaire (ID3v2 USLT, FLAC LYRICS, MP4 ©lyr) & fichier absent
    # ------------------------------------------------------------------
    def test_04_stdlib_binary_fallback_and_missing_file(self):
        mp3_p = self.root / "fallback.mp3"
        mp3_p.write_bytes(_make_fake_id3_uslt_mp3("[00:04.00]Synced via USLT fallback"))
        res_mp3 = ls._extract_embedded_fallback_stdlib(mp3_p)
        self.assertIsNotNone(res_mp3)
        self.assertTrue(res_mp3["synced"])
        self.assertEqual(res_mp3["source"], "embedded_uslt")
        self.assertEqual(res_mp3["lines"][0]["text"], "Synced via USLT fallback")

        flac_p = self.root / "fallback.flac"
        flac_p.write_bytes(_make_fake_flac_with_lyrics("LYRICS", "Bonjour FLAC"))
        res_flac = ls._extract_embedded_fallback_stdlib(flac_p)
        self.assertIsNotNone(res_flac)
        self.assertEqual(res_flac["plain_text"], "Bonjour FLAC")
        self.assertEqual(res_flac["source"], "embedded_tag")

        m4a_p = self.root / "fallback.m4a"
        m4a_p.write_bytes(_make_fake_mp4_with_lyr("Paroles M4A"))
        res_m4a = ls._extract_embedded_fallback_stdlib(m4a_p)
        self.assertIsNotNone(res_m4a)
        self.assertEqual(res_m4a["plain_text"], "Paroles M4A")
        self.assertEqual(res_m4a["source"], "embedded_tag")

        # Fichier inexistant -> réponse propre
        empty = ls.get_track_lyrics(self.root / "does_not_exist.mp3")
        self.assertEqual(
            empty,
            {"found": False, "synced": False, "source": "none", "lines": [], "plain_text": ""},
        )

    # ------------------------------------------------------------------
    # 5. Cascade Cache SQLite -> Local -> LRCLIB & coupure mode 100 % local
    # ------------------------------------------------------------------
    def test_05_cascade_cache_local_lrclib_and_offline_block(self):
        import asyncio
        from backend.db import SoundStashDB

        db = SoundStashDB(self.root / "lyrics_test.db")
        try:
            class _FakeResp:
                def __init__(self, status_code: int, payload):
                    self.status_code = status_code
                    self._payload = payload

                def json(self):
                    return self._payload

            calls = []

            class _FakeClient:
                def __init__(self, handler):
                    self._handler = handler

                async def get(self, url, params=None, headers=None):
                    calls.append((url, dict(params or {})))
                    return self._handler(url, params or {})

            # 5A. online_enabled=False bloque strictement tout appel réseau vers LRCLIB
            fake_cli = _FakeClient(lambda u, p: _FakeResp(200, {"syncedLyrics": "[00:01.00]Should not be fetched"}))
            res_off = asyncio.run(ls.resolve_track_lyrics(
                artist="Daft Punk",
                title="Around the World",
                album="Homework",
                duration=240,
                video_id="yt_vid_01",
                online_enabled=False,
                db=db,
                http_client=fake_cli,
            ))
            self.assertFalse(res_off["found"])
            self.assertEqual(len(calls), 0, "Aucun appel réseau sortant ne doit avoir lieu quand online_enabled=False")

            # 5B. online_enabled=True interroge LRCLIB, sauvegarde en cache SQLite, puis 2e lecture 100 % hors-ligne
            fake_cli_ok = _FakeClient(lambda u, p: _FakeResp(200, {
                "syncedLyrics": "[00:02.00]Around the world\n[00:06.50]Around the world",
                "plainLyrics": "Around the world",
                "instrumental": False,
            }))
            res_lrc = asyncio.run(ls.resolve_track_lyrics(
                artist="Daft Punk",
                title="Around the World",
                album="Homework",
                duration=240,
                video_id="yt_vid_01",
                online_enabled=True,
                db=db,
                http_client=fake_cli_ok,
            ))
            self.assertTrue(res_lrc["found"])
            self.assertTrue(res_lrc["synced"])
            self.assertEqual(res_lrc["source"], "lrclib")
            self.assertFalse(res_lrc["cached"])
            self.assertEqual(len(calls), 1)

            # 2e lecture même avec online_enabled=False -> instantanée depuis cache SQLite (0 nouvel appel réseau)
            calls.clear()
            res_cached = asyncio.run(ls.resolve_track_lyrics(
                artist="Daft Punk",
                title="Around the World",
                album="Homework",
                duration=240,
                video_id="yt_vid_01",
                online_enabled=False,
                db=db,
                http_client=fake_cli_ok,
            ))
            self.assertTrue(res_cached["found"])
            self.assertTrue(res_cached["cached"])
            self.assertEqual(len(calls), 0)

            # 5C. Cache négatif : 404 LRCLIB -> caché pour éviter les requêtes répétées, mais force_refresh=True réessaye
            calls.clear()
            fake_cli_404 = _FakeClient(lambda u, p: _FakeResp(404, {}))
            res_nf1 = asyncio.run(ls.resolve_track_lyrics(
                artist="Unknown",
                title="No Lyrics Song",
                video_id="yt_nf_01",
                online_enabled=True,
                db=db,
                http_client=fake_cli_404,
            ))
            self.assertFalse(res_nf1["found"])
            self.assertEqual(res_nf1["status"], "not_found")
            first_calls = len(calls)
            self.assertGreaterEqual(first_calls, 1)

            calls.clear()
            res_nf2 = asyncio.run(ls.resolve_track_lyrics(
                artist="Unknown",
                title="No Lyrics Song",
                video_id="yt_nf_01",
                online_enabled=True,
                db=db,
                http_client=fake_cli_404,
            ))
            self.assertTrue(res_nf2["cached"])
            self.assertEqual(len(calls), 0, "Le cache négatif doit bloquer les appels répétés")

            # force_refresh=True contourne le cache négatif
            res_nf_force = asyncio.run(ls.resolve_track_lyrics(
                artist="Unknown",
                title="No Lyrics Song",
                video_id="yt_nf_01",
                force_refresh=True,
                online_enabled=True,
                db=db,
                http_client=fake_cli_ok,
            ))
            self.assertTrue(res_nf_force["found"])
            self.assertGreaterEqual(len(calls), 1)
        finally:
            db.close_all_connections()

    # ------------------------------------------------------------------
    # 6. Offset individuel persistant (tracks.lyrics_offset_ms), isolation & maintenance cache
    # ------------------------------------------------------------------
    def test_06_per_track_offset_isolation_and_maintenance(self):
        import asyncio
        from backend.db import SoundStashDB

        db = SoundStashDB(self.root / "offset_test.db")
        try:
            t1 = self.root / "01 Track A.mp3"
            t2 = self.root / "02 Track B.mp3"
            t1.write_bytes(b"FAKE1")
            t2.write_bytes(b"FAKE2")
            (self.root / "01 Track A.lrc").write_text("[00:05.00]Line A\n", encoding="utf-8")
            (self.root / "02 Track B.lrc").write_text("[00:05.00]Line B\n", encoding="utf-8")

            db.upsert_tracks_batch([
                {"path": str(t1), "title": "Track A", "artist": "Band", "album": "LP", "duration": 180.0},
                {"path": str(t2), "title": "Track B", "artist": "Band", "album": "LP", "duration": 200.0},
            ])

            k1 = ls.build_lyrics_track_key(path=str(t1))
            k2 = ls.build_lyrics_track_key(path=str(t2))

            # Modifier l'offset uniquement sur Track A -> Track B doit rester à 0
            saved = db.set_track_lyrics_offset(k1, 350, str(t1))
            self.assertEqual(saved, 350)
            self.assertEqual(db.get_track_lyrics_offset(k1, str(t1)), 350)
            self.assertEqual(db.get_track_lyrics_offset(k2, str(t2)), 0)

            # Une ré-indexation (upsert_tracks_batch) NE DOIT PAS écraser tracks.lyrics_offset_ms
            db.upsert_tracks_batch([
                {"path": str(t1), "title": "Track A (Remastered)", "artist": "Band", "album": "LP", "duration": 180.0},
            ])
            self.assertEqual(db.get_track_lyrics_offset(k1, str(t1)), 350)

            # Résolution des 2 pistes -> chacune récupère son propre offset
            r1 = asyncio.run(ls.resolve_track_lyrics(path=str(t1), title="Track A", artist="Band", online_enabled=False, db=db))
            r2 = asyncio.run(ls.resolve_track_lyrics(path=str(t2), title="Track B", artist="Band", online_enabled=False, db=db))
            self.assertEqual(r1["offset_ms"], 350)
            self.assertEqual(r2["offset_ms"], 0)

            stats = db.get_lyrics_cache_stats()
            self.assertEqual(stats["count"], 2)
            self.assertEqual(stats["offsets_count"], 1)

            # Réinitialisation de tous les décalages + vidage du cache
            db.reset_all_lyrics_offsets()
            self.assertEqual(db.get_track_lyrics_offset(k1, str(t1)), 0)
            cleared = db.clear_lyrics_cache()
            self.assertEqual(cleared, 2)
            self.assertEqual(db.get_lyrics_cache_stats()["count"], 0)
        finally:
            db.close_all_connections()


if __name__ == "__main__":
    unittest.main(verbosity=2)
