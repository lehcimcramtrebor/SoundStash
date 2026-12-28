"""
Tests de non-régression dédiés — Persistance réelle des tags dans l'Éditeur (v8.0.2)
Valide de manière 100 % isolée (tempfile.TemporaryDirectory, 0 écriture sur les données utilisateur) :
  1. Sas temporaire (temp_downloads, cas Ska-P - Eurosis) : création de vrais fichiers audio via ffmpeg,
     appel de POST /api/album/retag avec nouvelles valeurs (album, artist, year, genre, album_type,
     title, track_artist) — y compris lorsque custom_tracks transporte encore l'ancien genre de la
     colonne experte masquée — puis relecture directe depuis le disque (ffprobe, kid3-cli, parseur
     binaire extract_audio_tags_fast, et mutagen si installé) ET via les endpoints de lecture du Sas
     (GET /api/albums, GET /api/library/albums?source=temp, GET /api/album/info).
  2. Persistance multi-formats réels (.m4a, .mp3, .flac, .ogg, .opus) et dossier 1 piste dans
     temp_downloads (non-écrasement du custom_album par 'Singles & Rips' et vidage explicite de year).
  3. Persistance en mode Ma Collection (library_dir) : renommage/déplacement Artiste/Album, mise à jour
     SQLite/LibraryIndexer, .album_type='concert' et notification WS library_updated.
  4. Fichier temporairement verrouillé sous Windows (WinError 32 / FILE_SHARE_READ, pré-écoute active) :
     retour d'erreur explicite (success=False, locked=True, error_code='FILE_LOCKED') jamais silencieux,
     et garde-fou HTTP 403 hors des racines médias autorisées.
"""

import asyncio
import ctypes
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import FFMPEG_PATH, FFPROBE_PATH, config
from backend.library_indexer import extract_audio_tags_fast, library_indexer
from backend.routers.library_collection_router import get_library_albums
from backend.routers.workshop_albums_router import get_album_details, list_albums, retag_album
from backend.schemas import RetagRequest
from backend.tagger_pkg.album_info import invalidate_album_cache
from backend.tagger_pkg.audio_metadata import get_track_metadata

try:
    import mutagen  # type: ignore
except ImportError:
    mutagen = None


def _generate_real_audio(
    target_path: Path,
    codec_args: list[str],
    initial_tags: dict[str, str],
) -> Path:
    """Génère un véritable fichier audio encodé via ffmpeg avec métadonnées initiales."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    meta_flags: list[str] = []
    for k, v in initial_tags.items():
        meta_flags.extend(["-metadata", f"{k}={v}"])
    cmd = [
        str(FFMPEG_PATH),
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.25",
        *meta_flags,
        *codec_args,
        str(target_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg failed for {target_path.name}: {res.stderr[-400:]}")
    return target_path


def _read_ffprobe_tags(file_path: Path) -> dict[str, str]:
    """Relit directement les tags du conteneur audio sur disque via ffprobe (indépendant de Kid3)."""
    cmd = [
        str(FFPROBE_PATH),
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(file_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15)
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed for {file_path.name}: {res.stderr}")
    payload = json.loads(res.stdout or "{}")
    merged: dict[str, str] = {}
    for stream in payload.get("streams") or []:
        for k, v in (stream.get("tags") or {}).items():
            merged[k.lower()] = str(v)
    for k, v in ((payload.get("format") or {}).get("tags") or {}).items():
        merged[k.lower()] = str(v)
    return merged


class TestEditorTagPersistence(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_tag_persist_")
        self.base = Path(self._tmpdir.name)
        self.temp_dir = self.base / "temp_downloads"
        self.lib_dir = self.base / "MasterLibrary"
        self.export_dir = self.base / "FallbackExport"
        self.cache_dir = self.base / "config_cache"
        for d in (self.temp_dir, self.lib_dir, self.export_dir, self.cache_dir):
            d.mkdir(parents=True, exist_ok=True)

        self._orig_temp_dir = config.temp_download_dir
        self._orig_lib_dir = config.library_dir
        self._orig_export_dir = config.export_dir
        self._orig_cache_file = library_indexer.cache_file
        self._orig_albums = list(library_indexer.albums)
        self._orig_last_scanned = library_indexer.last_scanned_at

        config.temp_download_dir = str(self.temp_dir)
        config.library_dir = str(self.lib_dir)
        config.export_dir = str(self.export_dir)
        library_indexer.cache_file = self.cache_dir / ".library_cache.json"
        library_indexer.albums = []
        library_indexer._rebuild_index()
        invalidate_album_cache(None)

    def tearDown(self):
        config.temp_download_dir = self._orig_temp_dir
        config.library_dir = self._orig_lib_dir
        config.export_dir = self._orig_export_dir
        library_indexer.cache_file = self._orig_cache_file
        library_indexer.albums = self._orig_albums
        library_indexer.last_scanned_at = self._orig_last_scanned
        library_indexer._rebuild_index()
        invalidate_album_cache(None)
        self._tmpdir.cleanup()

    def _assert_disk_tags(
        self,
        file_path: Path,
        *,
        album: str,
        album_artist: str,
        track_artist: str,
        year: str,
        genre: str,
        title: str,
    ) -> None:
        # 1. Relecture indépendante via ffprobe
        probe_tags = _read_ffprobe_tags(file_path)
        self.assertEqual(probe_tags.get("album"), album, f"ffprobe album mismatch on {file_path.name}: {probe_tags}")
        self.assertEqual(probe_tags.get("artist"), track_artist, f"ffprobe artist mismatch on {file_path.name}: {probe_tags}")
        probe_alb_art = probe_tags.get("album_artist") or probe_tags.get("albumartist")
        self.assertEqual(probe_alb_art, album_artist, f"ffprobe album_artist mismatch on {file_path.name}: {probe_tags}")
        probe_year = (probe_tags.get("date") or probe_tags.get("year") or "")[:4]
        self.assertEqual(probe_year, year, f"ffprobe year mismatch on {file_path.name}: {probe_tags}")
        self.assertEqual(probe_tags.get("genre"), genre, f"ffprobe genre mismatch on {file_path.name}: {probe_tags}")
        self.assertEqual(probe_tags.get("title"), title, f"ffprobe title mismatch on {file_path.name}: {probe_tags}")

        # 2. Relecture via kid3-cli
        kid3_meta = get_track_metadata(file_path)
        self.assertEqual(kid3_meta["album"], album)
        self.assertEqual(kid3_meta["album_artist"], album_artist)
        self.assertEqual(kid3_meta["artist"], track_artist)
        self.assertEqual(kid3_meta["year"], year)
        self.assertEqual(kid3_meta["genre"], genre)
        self.assertEqual(kid3_meta["title"], title)

        # 3. Relecture via le parseur binaire rapide pur Python (MP4/ID3v2/FLAC/OGG/OPUS)
        fast_meta = extract_audio_tags_fast(file_path)
        self.assertEqual(fast_meta["album"], album, f"fast_meta album mismatch on {file_path.name}: {fast_meta}")
        self.assertEqual(fast_meta["artist"], album_artist, f"fast_meta artist mismatch on {file_path.name}: {fast_meta}")
        self.assertEqual(fast_meta["year"], year, f"fast_meta year mismatch on {file_path.name}: {fast_meta}")
        self.assertEqual(fast_meta["genre"], genre, f"fast_meta genre mismatch on {file_path.name}: {fast_meta}")
        self.assertEqual(fast_meta["title"], title, f"fast_meta title mismatch on {file_path.name}: {fast_meta}")

        # 4. Relecture via Mutagen si présent dans l'environnement Python
        if mutagen is not None:
            m_audio = mutagen.File(str(file_path), easy=True)
            self.assertIsNotNone(m_audio)
            self.assertEqual((m_audio.get("album") or [""])[0], album)
            self.assertEqual((m_audio.get("artist") or [""])[0], track_artist)
            self.assertEqual((m_audio.get("genre") or [""])[0], genre)
            self.assertEqual((m_audio.get("title") or [""])[0], title)

    # ------------------------------------------------------------------
    # 1. Sas temporaire (temp_downloads) : persistance bout en bout (Ska-P - Eurosis)
    # ------------------------------------------------------------------
    def test_01_temp_downloads_retag_persists_on_disk_and_sas_endpoints(self):
        src_dir = self.temp_dir / "Ska P - Old Eurosis"
        _generate_real_audio(
            src_dir / "01 Circo Iberico.m4a",
            ["-c:a", "aac", "-b:a", "128k"],
            {
                "title": "Circo Iberico Raw",
                "artist": "Ska P",
                "album_artist": "Ska P",
                "album": "Old Eurosis",
                "date": "2024",
                "genre": "Alternative et rock latino",
                "track": "1/2",
            },
        )
        _generate_real_audio(
            src_dir / "02 Villancico.m4a",
            ["-c:a", "aac", "-b:a", "128k"],
            {
                "title": "Villancico Raw",
                "artist": "Ska P",
                "album_artist": "Ska P",
                "album": "Old Eurosis",
                "date": "2024",
                "genre": "Alternative et rock latino",
                "track": "2/2",
            },
        )
        # Sidecar .album_meta.json initial avec anciennes valeurs qui ne doivent PAS écraser la sauvegarde
        (src_dir / ".album_meta.json").write_text(
            json.dumps(
                {
                    "title": "Old Eurosis",
                    "artist": "Ska P",
                    "year": "2024",
                    "genre": "Alternative et rock latino",
                    "total_tracks": 2,
                    "tracks": [
                        {"track_number": 1, "title": "Circo Iberico Raw", "artist": "Ska P"},
                        {"track_number": 2, "title": "Villancico Raw", "artist": "Ska P"},
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        temp_ws_calls = []
        lib_ws_calls = []
        req = RetagRequest(
            album_dir=str(src_dir),
            custom_album="Eurosis",
            custom_artist="Ska-P",
            custom_year="1998",
            custom_genre="Ska Punk",
            rename_files=True,
            clean_titles=True,
            custom_album_type="album",
            # Reproduit fidèlement le cas où la colonne experte masquée portait encore l'ancien genre
            custom_tracks=[
                {
                    "filename": "01 Circo Iberico.m4a",
                    "title": "Circo Ibérico",
                    "artist": "Ska-P",
                    "genre": "Alternative et rock latino",
                    "track_genre_custom": False,
                    "track_number": "01",
                },
                {
                    "filename": "02 Villancico.m4a",
                    "title": "Villancico",
                    "artist": "Ska-P feat. Invité",
                    "genre": "Alternative et rock latino",
                    "track_genre_custom": False,
                    "track_number": "02",
                },
            ],
        )

        with mock.patch("backend.routers.workshop_albums_router.dispatch_temp_updated", side_effect=lambda: temp_ws_calls.append(1)), \
             mock.patch("backend.routers.workshop_albums_router.dispatch_library_updated", side_effect=lambda: lib_ws_calls.append(1)):
            res = asyncio.run(retag_album(req))

        self.assertTrue(res.get("success"), f"retag_album failed: {res}")
        self.assertEqual(temp_ws_calls, [1], "Un retag dans temp_downloads doit émettre temp_updated")
        self.assertEqual(lib_ws_calls, [], "Un retag dans temp_downloads ne doit jamais invalider library_updated")

        new_dir = Path(res["album_dir"])
        self.assertTrue(new_dir.is_dir())
        self.assertEqual(new_dir.name, "Ska-P - Eurosis")

        t1_path = new_dir / "01 Circo Ibérico.m4a"
        t2_path = new_dir / "02 Villancico.m4a"
        self.assertTrue(t1_path.is_file())
        self.assertTrue(t2_path.is_file())

        # Relecture directe depuis le disque
        self._assert_disk_tags(
            t1_path,
            album="Eurosis",
            album_artist="Ska-P",
            track_artist="Ska-P",
            year="1998",
            genre="Ska Punk",
            title="Circo Ibérico",
        )
        self._assert_disk_tags(
            t2_path,
            album="Eurosis",
            album_artist="Ska-P",
            track_artist="Ska-P feat. Invité",
            year="1998",
            genre="Ska Punk",
            title="Villancico",
        )

        # Relecture via les 3 endpoints du Sas & Éditeur
        sas_res = asyncio.run(list_albums())
        matching_sas = [a for a in sas_res["temp_albums"] if Path(a["path"]).resolve() == new_dir.resolve()]
        self.assertEqual(len(matching_sas), 1)
        self.assertEqual(matching_sas[0]["title"], "Eurosis")
        self.assertEqual(matching_sas[0]["artist"], "Ska-P")
        self.assertEqual(matching_sas[0]["year"], "1998")
        self.assertEqual(matching_sas[0]["genre"], "Ska Punk")
        self.assertEqual(matching_sas[0]["album_type"], "album")

        with mock.patch("backend.routers.library_collection_router.TEMP_DOWNLOAD_DIR", self.temp_dir):
            batch_temp = asyncio.run(get_library_albums(source="temp"))
        self.assertEqual(len(batch_temp["albums"]), 1)
        self.assertEqual(batch_temp["albums"][0]["title"], "Eurosis")
        self.assertEqual(batch_temp["albums"][0]["artist"], "Ska-P")
        self.assertEqual(batch_temp["albums"][0]["year"], "1998")
        self.assertEqual(batch_temp["albums"][0]["genre"], "Ska Punk")

        info_reload = asyncio.run(get_album_details(path=str(new_dir), force=True))
        self.assertEqual(info_reload["album_name"], "Eurosis")
        self.assertEqual(info_reload["album_artist"], "Ska-P")
        self.assertEqual(info_reload["year"], "1998")
        self.assertEqual(info_reload["genre"], "Ska Punk")
        self.assertEqual(info_reload["album_type"], "album")
        self.assertEqual(info_reload["tracks"][0]["title"], "Circo Ibérico")
        self.assertEqual(info_reload["tracks"][1]["artist"], "Ska-P feat. Invité")
        self.assertEqual(info_reload["tracks"][0]["genre"], "Ska Punk")
        self.assertEqual(info_reload["tracks"][1]["genre"], "Ska Punk")

    # ------------------------------------------------------------------
    # 2. Multi-formats (.mp3, .m4a, .flac, .ogg, .opus) & dossier 1 piste dans temp_downloads
    # ------------------------------------------------------------------
    def test_02_multiformat_and_single_track_album_persistence(self):
        # 2A. Dossier 1 piste unique avec vrai nom d'album : ne doit PAS être écrasé par 'Singles & Rips'
        one_trk_dir = self.temp_dir / "Raw Solo Folder"
        _generate_real_audio(
            one_trk_dir / "01 Solo.mp3",
            ["-c:a", "libmp3lame", "-b:a", "128k"],
            {"title": "Old Solo", "artist": "Old Art", "album": "Old Alb", "date": "2020", "genre": "Pop"},
        )
        res_one = asyncio.run(
            retag_album(
                RetagRequest(
                    album_dir=str(one_trk_dir),
                    custom_album="El Vals Del Obrero",
                    custom_artist="Ska-P",
                    custom_year="1996",
                    custom_genre="Ska Punk",
                    custom_album_type="album",
                    custom_tracks=[
                        {
                            "filename": "01 Solo.mp3",
                            "title": "El Gato López",
                            "artist": "Ska-P feat. Collaborateur",
                            "track_number": "01",
                        }
                    ],
                )
            )
        )
        self.assertTrue(res_one.get("success"), f"1-track retag failed: {res_one}")
        one_new_dir = Path(res_one["album_dir"])
        one_mp3 = one_new_dir / "01 El Gato López.mp3"
        self.assertTrue(one_mp3.is_file())
        self._assert_disk_tags(
            one_mp3,
            album="El Vals Del Obrero",
            album_artist="Ska-P",
            track_artist="Ska-P feat. Collaborateur",
            year="1996",
            genre="Ska Punk",
            title="El Gato López",
        )

        # 2B. Tous les formats audio supportés (.mp3, .m4a, .flac, .ogg, .opus)
        multi_dir = self.temp_dir / "MultiFormat Test"
        specs = [
            ("01 One.mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]),
            ("02 Two.m4a", ["-c:a", "aac", "-b:a", "128k"]),
            ("03 Three.flac", ["-c:a", "flac"]),
            ("04 Four.ogg", ["-c:a", "libvorbis", "-b:a", "128k"]),
            ("05 Five.opus", ["-c:a", "libopus", "-b:a", "96k"]),
        ]
        for fname, cargs in specs:
            _generate_real_audio(
                multi_dir / fname,
                cargs,
                {"title": "Init", "artist": "InitArt", "album": "InitAlb", "date": "2001", "genre": "Rock"},
            )

        res_multi = asyncio.run(
            retag_album(
                RetagRequest(
                    album_dir=str(multi_dir),
                    custom_album="Planeta Eskoria",
                    custom_artist="Ska-P",
                    custom_year="2000",
                    custom_genre="Ska Punk",
                    custom_album_type="album",
                    custom_tracks=[
                        {
                            "filename": fname,
                            "title": f"Piste {idx}",
                            "artist": f"Ska-P Invité {idx}",
                            "track_number": f"{idx:02d}",
                        }
                        for idx, (fname, _) in enumerate(specs, start=1)
                    ],
                )
            )
        )
        self.assertTrue(res_multi.get("success"), f"multiformat retag failed: {res_multi}")
        multi_new_dir = Path(res_multi["album_dir"])
        for idx, (orig_name, _) in enumerate(specs, start=1):
            ext = Path(orig_name).suffix
            final_fp = multi_new_dir / f"{idx:02d} Piste {idx}{ext}"
            self.assertTrue(final_fp.is_file(), f"Missing renamed file: {final_fp}")
            self._assert_disk_tags(
                final_fp,
                album="Planeta Eskoria",
                album_artist="Ska-P",
                track_artist=f"Ska-P Invité {idx}",
                year="2000",
                genre="Ska Punk",
                title=f"Piste {idx}",
            )

    # ------------------------------------------------------------------
    # 3. Mode Ma Collection (library_dir) : écriture disque, déplacement & indexation
    # ------------------------------------------------------------------
    def test_03_collection_mode_retag_updates_hierarchy_and_indexer(self):
        col_alb = self.lib_dir / "Ska P" / "Incontrolable Raw"
        _generate_real_audio(
            col_alb / "01 Estampida.flac",
            ["-c:a", "flac"],
            {"title": "Estampida Old", "artist": "Ska P", "album": "Incontrolable Raw", "date": "2024", "genre": "Rock"},
        )
        library_indexer.add_or_update_album(col_alb)

        lib_ws_calls = []
        with mock.patch("backend.routers.workshop_albums_router.dispatch_library_updated", side_effect=lambda: lib_ws_calls.append(1)):
            res_col = asyncio.run(
                retag_album(
                    RetagRequest(
                        album_dir=str(col_alb),
                        custom_album="Incontrolable",
                        custom_artist="Ska-P",
                        custom_year="2003",
                        custom_genre="Ska Punk",
                        custom_album_type="concert",
                        custom_tracks=[
                            {
                                "filename": "01 Estampida.flac",
                                "title": "Estampida (Live)",
                                "artist": "Ska-P",
                                "track_number": "01",
                            }
                        ],
                    )
                )
            )

        self.assertTrue(res_col.get("success"), f"collection retag failed: {res_col}")
        self.assertEqual(lib_ws_calls, [1])
        expected_dir = self.lib_dir / "Ska-P" / "Incontrolable"
        self.assertEqual(Path(res_col["album_dir"]).resolve(), expected_dir.resolve())
        self.assertTrue((expected_dir / ".album_type").is_file())
        self.assertEqual((expected_dir / ".album_type").read_text(encoding="utf-8").strip(), "concert")

        flac_fp = expected_dir / "01 Estampida (Live).flac"
        self.assertTrue(flac_fp.is_file())
        self._assert_disk_tags(
            flac_fp,
            album="Incontrolable",
            album_artist="Ska-P",
            track_artist="Ska-P",
            year="2003",
            genre="Ska Punk",
            title="Estampida (Live)",
        )

        col_list = asyncio.run(get_library_albums(source="library"))
        matched = [a for a in col_list["albums"] if Path(a["path"]).resolve() == expected_dir.resolve()]
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0]["artist"], "Ska-P")
        self.assertEqual(matched[0]["title"], "Incontrolable")
        self.assertEqual(matched[0]["year"], "2003")
        self.assertEqual(matched[0]["genre"], "Ska Punk")
        self.assertEqual(matched[0]["album_type"], "concert")

    # ------------------------------------------------------------------
    # 4. Fichier verrouillé sous Windows (FILE_LOCKED explicite) & garde-fou 403
    # ------------------------------------------------------------------
    def test_04_windows_locked_file_returns_explicit_error_and_path_guard(self):
        lock_dir = self.temp_dir / "Locked Album"
        locked_m4a = _generate_real_audio(
            lock_dir / "01 Locked.m4a",
            ["-c:a", "aac", "-b:a", "128k"],
            {"title": "Original Title", "artist": "Original Artist", "album": "Original Album", "genre": "Rock"},
        )

        # Verrouillage Win32 FILE_SHARE_READ (simule une pré-écoute Windows bloquant toute écriture)
        GENERIC_READ = 0x80000000
        FILE_SHARE_READ = 0x00000001
        OPEN_EXISTING = 3
        handle = ctypes.windll.kernel32.CreateFileW(
            str(locked_m4a), GENERIC_READ, FILE_SHARE_READ, None, OPEN_EXISTING, 0, None
        )
        self.assertNotIn(handle, (0, -1, 0xFFFFFFFFFFFFFFFF))
        try:
            res_locked = asyncio.run(
                retag_album(
                    RetagRequest(
                        album_dir=str(lock_dir),
                        custom_album="Should Not Write",
                        custom_artist="Ska-P",
                        custom_genre="Ska Punk",
                    )
                )
            )
            self.assertFalse(res_locked.get("success"))
            self.assertTrue(res_locked.get("locked"))
            self.assertEqual(res_locked.get("error_code"), "FILE_LOCKED")
            self.assertIn("01 Locked.m4a", res_locked.get("message", ""))
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)

        # Dès libération du verrou, la sauvegarde réussit réellement
        res_unlocked = asyncio.run(
            retag_album(
                RetagRequest(
                    album_dir=str(lock_dir),
                    custom_album="Unlocked Eurosis",
                    custom_artist="Ska-P",
                    custom_year="1998",
                    custom_genre="Ska Punk",
                    custom_album_type="album",
                    custom_tracks=[
                        {"filename": "01 Locked.m4a", "title": "Circo Ibérico", "artist": "Ska-P", "track_number": "01"}
                    ],
                )
            )
        )
        self.assertTrue(res_unlocked.get("success"), f"unlocked retag failed: {res_unlocked}")

        # Garde-fou de confinement : un dossier hors des racines autorisées est rejeté en HTTP 403
        outside_dir = self.base / "OutsideForbidden"
        outside_dir.mkdir(parents=True, exist_ok=True)
        (outside_dir / "01.m4a").write_bytes(b"x")
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(retag_album(RetagRequest(album_dir=str(outside_dir), custom_album="X")))
        self.assertEqual(ctx.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main(verbosity=2)
