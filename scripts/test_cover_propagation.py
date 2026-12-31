"""
Tests unitaires : propagation uniforme et idempotente de la jaquette album (cover.jpg)
dans chaque piste audio (MP3, FLAC, M4A), gestion .ogg, Singles & Rips, verrous Windows,
déplacements, imports Explorateur, export Sas et signature LibraryWatcher.

Exécution :
    python -m unittest scripts/test_cover_propagation.py
"""

import json
import logging
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import backend.collection_editor as ce
import backend.library_sync as ls
import backend.tagger_pkg.covers as covers
from backend.config import FFMPEG_PATH, KID3_CLI_PATH, config
from backend.library_indexer import IndexedAlbum, library_indexer
from backend.tagger_pkg.export import export_album


def _has_real_tools() -> bool:
    return bool(
        KID3_CLI_PATH
        and Path(KID3_CLI_PATH).exists()
        and FFMPEG_PATH
        and Path(FFMPEG_PATH).exists()
    )


def _create_audio(dest: Path, ext_args: list[str] | None = None, tags: dict | None = None) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    args = ext_args if ext_args is not None else (["-q:a", "9"] if dest.suffix.lower() == ".mp3" else [])
    subprocess.run(
        [
            str(FFMPEG_PATH),
            "-y",
            "-f", "lavfi",
            "-i", "anullsrc=r=44100:cl=stereo",
            "-t", "0.25",
            *args,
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


def _create_square_cover(dest: Path, color: tuple[int, int, int] = (220, 40, 80), size: int = 300) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (size, size), color).save(dest, "JPEG", quality=92)
    return dest


def _get_embedded_picture_count(audio_file: Path) -> int:
    res = subprocess.run(
        [str(KID3_CLI_PATH), "-c", "get all", str(audio_file.resolve())],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
    )
    return sum(
        1
        for line in res.stdout.splitlines()
        if any(tok in line for tok in ("Image:", "Picture:", "APIC", "covr", "METADATA_BLOCK_PICTURE"))
    )


class _ListLogHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord):
        self.records.append(record)


@unittest.skipUnless(_has_real_tools(), "kid3-cli ou ffmpeg introuvable")
class TestCoverPropagation(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="ss_cover_prop_test_")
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

    def test_01_square_cover_propagates_to_mp3_flac_m4a_and_replaces_without_stacking(self):
        """1 & 2. cover.jpg déjà 1:1 propagée dans MP3/FLAC/M4A + remplacement propre (pic_count == 1)."""
        alb = self.lib_dir / "Artiste A" / "Album 1x1"
        f_mp3 = _create_audio(alb / "01 Un.mp3", ["-q:a", "9"])
        f_flac = _create_audio(alb / "02 Deux.flac", [])
        f_m4a = _create_audio(alb / "03 Trois.m4a", ["-c:a", "aac"])
        cov = _create_square_cover(alb / "cover.jpg", (255, 0, 0), size=300)

        # Via normalize_cover_artwork (ne doit plus court-circuiter sur 1:1)
        covers.normalize_cover_artwork(cov, embed_in_tracks=True)
        for af in (f_mp3, f_flac, f_m4a):
            self.assertEqual(_get_embedded_picture_count(af), 1, f"Pochette absente sur {af.name}")

        # Changement de cover.jpg -> remplacement sans empilement
        _create_square_cover(cov, (0, 128, 255), size=300)
        res = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
        self.assertTrue(res["success"])
        self.assertEqual(len(res["updated"]), 3)
        for af in (f_mp3, f_flac, f_m4a):
            self.assertEqual(_get_embedded_picture_count(af), 1)

    def test_02_ogg_unsupported_logs_warning_and_excluded_from_state(self):
        """3. .ogg non supporté -> aucun faux succès, WARNING journalisé, exclu de .cover_embedded_state.json."""
        alb = self.lib_dir / "Artiste OGG" / "Album OGG"
        f_ogg = _create_audio(alb / "01 Track.ogg", ["-c:a", "libvorbis"])
        _create_square_cover(alb / "cover.jpg")

        handler = _ListLogHandler()
        covers.logger.addHandler(handler)
        try:
            res = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
            self.assertFalse(res["success"])
            self.assertIn(f_ogg.name, res["unsupported"])
            self.assertEqual(res["updated"], [])
            warn_msgs = [r.getMessage() for r in handler.records if r.levelno == logging.WARNING]
            self.assertTrue(any(".ogg" in m for m in warn_msgs))
            state_file = alb / covers.COVER_STATE_FILENAME
            self.assertFalse(state_file.exists())
        finally:
            covers.logger.removeHandler(handler)

    def test_03_singles_rips_and_playlist_preserved_unless_forced(self):
        """4. Singles & Rips et .playlist_meta.json préservés en force=False, mis à jour en force=True."""
        sr_dir = self.lib_dir / "Artiste SR" / "Singles & Rips"
        f_sr = _create_audio(sr_dir / "01 Single.mp3")
        _create_square_cover(sr_dir / "cover.jpg")

        res_auto = covers.sync_album_cover_to_tracks(sr_dir, force=False, skip_singles_rips=True, consolidate=False)
        self.assertEqual(res_auto["updated"], [])
        self.assertEqual(_get_embedded_picture_count(f_sr), 0)

        res_force = covers.sync_album_cover_to_tracks(sr_dir, force=True, skip_singles_rips=False, consolidate=False)
        self.assertEqual(res_force["updated"], [f_sr.name])
        self.assertEqual(_get_embedded_picture_count(f_sr), 1)

        pl_dir = self.lib_dir / "Various Artists" / "Ma Compilation [Playlist]"
        f_pl = _create_audio(pl_dir / "01 Titre.mp3")
        (pl_dir / ".playlist_meta.json").write_text('{"is_playlist": true}', encoding="utf-8")
        _create_square_cover(pl_dir / "cover.jpg")

        res_pl_auto = covers.sync_album_cover_to_tracks(pl_dir, force=False, skip_singles_rips=True, consolidate=False)
        self.assertEqual(res_pl_auto["updated"], [])
        self.assertEqual(_get_embedded_picture_count(f_pl), 0)

        res_pl_force = covers.sync_album_cover_to_tracks(pl_dir, force=True, skip_singles_rips=False, consolidate=False)
        self.assertEqual(res_pl_force["updated"], [f_pl.name])
        self.assertEqual(_get_embedded_picture_count(f_pl), 1)

    def test_04_idempotence_and_watcher_signature_unchanged_by_state_file(self):
        """5 & 10. 2e appel = 0 appel kid3-cli, mtime inchangé, et compute_signature() ignore .cover_embedded_state.json."""
        alb = self.lib_dir / "Artiste Idem" / "Album Idem"
        f1 = _create_audio(alb / "01 One.mp3")
        _create_square_cover(alb / "cover.jpg")

        res1 = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
        self.assertEqual(res1["updated"], [f1.name])
        mtime_after_1 = f1.stat().st_mtime_ns
        sig_with_state = ls.library_watcher.compute_signature(self.lib_dir)

        with patch.object(covers, "_run_kid3_embed_command") as mock_kid3:
            res2 = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
            mock_kid3.assert_not_called()
            self.assertEqual(res2["updated"], [])
            self.assertEqual(res2["skipped"], [f1.name])
            self.assertEqual(f1.stat().st_mtime_ns, mtime_after_1)

        # Supprimer le fichier d'état caché ne doit pas changer la signature LibraryWatcher
        (alb / covers.COVER_STATE_FILENAME).unlink()
        sig_without_state = ls.library_watcher.compute_signature(self.lib_dir)
        self.assertEqual(sig_with_state, sig_without_state)

    def test_05_move_track_embeds_cover_only_on_moved_file(self):
        """6. Déplacement de piste vers un album avec cover.jpg 1:1 -> piste déplacée reçoit la jaquette sans réécrire la piste existante."""
        dest_alb = self.lib_dir / "Helmicretro" / "Best of Helmic Creations"
        src_alb = self.lib_dir / "Autre Artiste" / "Source"
        existing = _create_audio(
            dest_alb / "01 Débordé.mp3",
            tags={"title": "Débordé", "artist": "Helmicretro", "album artist": "Helmicretro", "album": "Best of Helmic Creations", "track number": "01/01"},
        )
        _create_square_cover(dest_alb / "cover.jpg")
        covers.sync_album_cover_to_tracks(dest_alb, force=False, consolidate=False)
        existing_mtime_before = existing.stat().st_mtime_ns

        moving = _create_audio(
            src_alb / "01 Ré-Flex.mp3",
            tags={"title": "Ré-Flex", "artist": "Autre Artiste", "album": "Source", "track number": "01/01"},
        )
        self.assertEqual(_get_embedded_picture_count(moving), 0)

        with patch.object(library_indexer, "add_or_update_album"), \
             patch.object(library_indexer, "remove_album_by_path"), \
             patch.object(ce, "_refresh_watcher_and_fingerprint"), \
             patch.object(ce, "_normalize_album_disc_track_totals", return_value=True):
            res = ce.update_or_move_track(
                track_path=str(moving),
                title="Ré-Flex",
                artist="Helmicretro",
                album_artist="Helmicretro",
                album="Best of Helmic Creations",
                track_number=2,
            )
            self.assertTrue(res["success"])
            moved_dst = Path(res["new_path"])
            self.assertEqual(_get_embedded_picture_count(moved_dst), 1)
            # La piste existante n'a pas été réécrite par l'embarquement de pochette
            self.assertEqual(existing.stat().st_mtime_ns, existing_mtime_before)

    def test_06_imports_loose_new_level2_and_preserve_already_indexed(self):
        """7. _imports/, racine (heal_loose_tracks), nouveau dossier niveau 2 -> embarqués ; album déjà indexé -> non réécrit."""
        # A. _imports/
        imp_sub = self.lib_dir / "_imports" / "Album Import"
        _create_audio(
            imp_sub / "01 Track.mp3",
            tags={"title": "Track", "artist": "ImpArt", "album artist": "ImpArt", "album": "ImpAlb", "track number": "01/01"},
        )
        _create_square_cover(imp_sub / "cover.jpg")
        with patch.object(library_indexer, "add_or_update_album"):
            ls.heal_imports_folder(self.lib_dir)
        imp_dest = self.lib_dir / "ImpArt" / "ImpAlb" / "01 Track.mp3"
        self.assertTrue(imp_dest.is_file())
        self.assertEqual(_get_embedded_picture_count(imp_dest), 1)

        # B. Racine (heal_loose_tracks) rattachée à un album existant avec cover.jpg 1:1
        loose_src = _create_audio(
            self.lib_dir / "02 Loose.mp3",
            tags={"title": "Loose", "artist": "ImpArt", "album artist": "ImpArt", "album": "ImpAlb", "track number": "02/02"},
        )
        ls.heal_loose_tracks(self.lib_dir)
        loose_dest = self.lib_dir / "ImpArt" / "ImpAlb" / "02 Loose.mp3"
        self.assertTrue(loose_dest.is_file())
        self.assertEqual(_get_embedded_picture_count(loose_dest), 1)

        # C. Nouveau dossier niveau 2 complet hors index -> cover.jpg 1:1 embarquée
        new_l2 = self.lib_dir / "NewArt" / "NewAlb"
        f_new_l2 = _create_audio(
            new_l2 / "01 Fresh.mp3",
            tags={"title": "Fresh", "artist": "NewArt", "album artist": "NewArt", "album": "NewAlb", "track number": "01/01"},
        )
        _create_square_cover(new_l2 / "cover.jpg")

        # D. Album déjà indexé (sans .cover_embedded_state.json) -> NON réécrit
        old_l2 = self.lib_dir / "OldArt" / "OldAlb"
        f_old_l2 = _create_audio(
            old_l2 / "01 Legacy.mp3",
            tags={"title": "Legacy", "artist": "OldArt", "album artist": "OldArt", "album": "OldAlb", "track number": "01/01"},
        )
        _create_square_cover(old_l2 / "cover.jpg")
        old_mtime = f_old_l2.stat().st_mtime_ns
        library_indexer.albums = [
            IndexedAlbum(artist="OldArt", album="OldAlb", path=str(old_l2.resolve()), folder_name="OldAlb", track_count=1)
        ]

        ls.heal_untagged_new_albums(self.lib_dir)
        ls.heal_album_covers(self.lib_dir)

        self.assertEqual(_get_embedded_picture_count(f_new_l2), 1)
        self.assertEqual(f_old_l2.stat().st_mtime_ns, old_mtime)
        self.assertEqual(_get_embedded_picture_count(f_old_l2), 0)

    def test_07_export_album_embeds_square_cover(self):
        """8. export_album() avec cover.jpg déjà 1:1 -> embarquée dans les pistes exportées."""
        src_temp = self.temp_dir / "ExpArt - ExpAlb"
        _create_audio(
            src_temp / "01 Exported.mp3",
            tags={"title": "Exported", "artist": "ExpArt", "album artist": "ExpArt", "album": "ExpAlb", "track number": "01/01"},
        )
        _create_square_cover(src_temp / "cover.jpg")

        with patch.object(library_indexer, "add_or_update_album"):
            res = export_album(
                album_dir=src_temp,
                target_base_dir=self.lib_dir,
                delete_temp=False,
            )
        self.assertTrue(res["success"])
        exp_track = Path(res["export_dir"]) / "01 Exported.mp3"
        self.assertTrue(exp_track.is_file())
        self.assertEqual(_get_embedded_picture_count(exp_track), 1)

    def test_08_locked_file_strict_vs_non_strict(self):
        """9. Verrou fichier simulé : strict=True -> FILE_LOCKED + WARNING ; strict=False -> ignore verrouillé, traite l'autre."""
        alb = self.lib_dir / "LockArt" / "LockAlb"
        f_locked = _create_audio(alb / "01 Locked.mp3")
        f_free = _create_audio(alb / "02 Free.mp3")
        _create_square_cover(alb / "cover.jpg")

        handler = _ListLogHandler()
        covers.logger.addHandler(handler)
        try:
            with patch.object(covers, "check_writable_media_files", return_value=[f_locked.name]):
                res_strict = covers.sync_album_cover_to_tracks(alb, force=True, strict=True, consolidate=False)
                self.assertFalse(res_strict["success"])
                self.assertEqual(res_strict["error_code"], "FILE_LOCKED")
                self.assertIn(f_locked.name, res_strict["locked"])
                self.assertEqual(res_strict["updated"], [])

                res_soft = covers.sync_album_cover_to_tracks(alb, force=True, strict=False, consolidate=False)
                self.assertTrue(res_soft["success"])
                self.assertIn(f_locked.name, res_soft["locked"])
                self.assertEqual(res_soft["updated"], [f_free.name])
                self.assertEqual(_get_embedded_picture_count(f_free), 1)
                self.assertEqual(_get_embedded_picture_count(f_locked), 0)

                state = json.loads((alb / covers.COVER_STATE_FILENAME).read_text(encoding="utf-8"))
                self.assertIn(f_free.name, state["files"])
                self.assertNotIn(f_locked.name, state["files"])

            warn_msgs = [r.getMessage() for r in handler.records if r.levelno == logging.WARNING]
            self.assertTrue(any("FILE_LOCKED" in m for m in warn_msgs))
        finally:
            covers.logger.removeHandler(handler)

    def test_09_legacy_backfill_missing_matching_and_mixed_tracks(self):
        """Rattrapage anciens albums sans state : sans image, déjà conformes (0 réécriture) et mix (1 conforme + 1 sans + 1 différente)."""
        ls._cover_backfill_locked_until.clear()

        # Album 1 : pistes sans image -> rattrapé
        alb_missing = self.lib_dir / "LegacyA" / "Album Missing"
        f_m1 = _create_audio(alb_missing / "01 M1.mp3")
        f_m2 = _create_audio(alb_missing / "02 M2.flac", [])
        _create_square_cover(alb_missing / "cover.jpg", (200, 30, 60))

        # Album 2 : pistes déjà identiques à cover.jpg -> 0 réécriture (mtime_ns inchangés)
        alb_ok = self.lib_dir / "LegacyB" / "Album Already OK"
        f_ok1 = _create_audio(alb_ok / "01 OK1.mp3")
        cov_ok = _create_square_cover(alb_ok / "cover.jpg", (30, 180, 90))
        self.assertTrue(covers.embed_cover_with_kid3([f_ok1], cov_ok))
        ok1_mtime = f_ok1.stat().st_mtime_ns

        # Album 3 : mix (1 conforme + 1 sans image + 1 avec ancienne image différente)
        alb_mix = self.lib_dir / "LegacyC" / "Album Mixed"
        f_mix_ok = _create_audio(alb_mix / "01 Conforme.mp3")
        f_mix_none = _create_audio(alb_mix / "02 Sans.mp3")
        f_mix_diff = _create_audio(alb_mix / "03 Ancienne.mp3")
        cov_mix = _create_square_cover(alb_mix / "cover.jpg", (20, 90, 220))
        cov_old = _create_square_cover(self.root / "old_cover.jpg", (240, 220, 10))
        self.assertTrue(covers.embed_cover_with_kid3([f_mix_ok], cov_mix))
        self.assertTrue(covers.embed_cover_with_kid3([f_mix_diff], cov_old))
        mix_ok_mtime = f_mix_ok.stat().st_mtime_ns

        stats = ls.backfill_legacy_album_covers(self.lib_dir, max_writes=10, max_inspects=40, schedule_next=False)
        self.assertEqual(stats["albums_updated"], 2)  # alb_missing + alb_mix
        self.assertEqual(stats["tracks_embedded"], 4)  # 2 + 2
        self.assertEqual(stats["already_ok"], 1)       # alb_ok
        self.assertEqual(stats["remaining"], 0)

        # Vérifications disque & préservation mtime sur les pistes déjà conformes
        self.assertEqual(_get_embedded_picture_count(f_m1), 1)
        self.assertEqual(_get_embedded_picture_count(f_m2), 1)
        self.assertTrue((alb_missing / covers.COVER_STATE_FILENAME).is_file())

        self.assertEqual(f_ok1.stat().st_mtime_ns, ok1_mtime)
        self.assertTrue((alb_ok / covers.COVER_STATE_FILENAME).is_file())

        self.assertEqual(f_mix_ok.stat().st_mtime_ns, mix_ok_mtime)
        self.assertEqual(_get_embedded_picture_count(f_mix_none), 1)
        self.assertEqual(_get_embedded_picture_count(f_mix_diff), 1)
        self.assertEqual(
            covers.inspect_embedded_cover_state(f_mix_diff, covers._compute_file_sha1(cov_mix))[0],
            "matches",
        )

    def test_10_pseudo_compilation_distinct_covers_preserved_no_loop(self):
        """Pseudo-compilation (>= 2 pistes avec pochettes distinctes) -> préservée avec INFO, pas de rescan en boucle."""
        alb = self.lib_dir / "CompilArt" / "Best Singles"
        f1 = _create_audio(alb / "01 A.mp3")
        f2 = _create_audio(alb / "02 B.mp3")
        _create_square_cover(alb / "cover.jpg", (10, 10, 10))
        c1 = _create_square_cover(self.root / "c1.jpg", (255, 0, 0))
        c2 = _create_square_cover(self.root / "c2.jpg", (0, 255, 0))
        self.assertTrue(covers.embed_cover_with_kid3([f1], c1))
        self.assertTrue(covers.embed_cover_with_kid3([f2], c2))
        m1, m2 = f1.stat().st_mtime_ns, f2.stat().st_mtime_ns

        handler = _ListLogHandler()
        covers.logger.addHandler(handler)
        try:
            res1 = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
            self.assertEqual(res1["reason"], "distinct_track_covers")
            self.assertEqual(res1["updated"], [])
            self.assertEqual(f1.stat().st_mtime_ns, m1)
            self.assertEqual(f2.stat().st_mtime_ns, m2)
            info_msgs = [r.getMessage() for r in handler.records if r.levelno == logging.INFO]
            self.assertTrue(any("pochettes embarquées distinctes" in m for m in info_msgs))

            # 2e appel : court-circuité immédiatement via skip_reason (0 appel inspect/kid3)
            with patch.object(covers, "inspect_embedded_cover_state") as mock_insp:
                res2 = covers.sync_album_cover_to_tracks(alb, force=False, consolidate=False)
                mock_insp.assert_not_called()
                self.assertEqual(res2["reason"], "distinct_track_covers")
        finally:
            covers.logger.removeHandler(handler)

    def test_11_backfill_quota_multipass_and_stop_interruption(self):
        """Quota multi-passes (max_writes=1 sur 3 albums) + arrêt propre sur _sync_stop_requested."""
        ls._cover_backfill_locked_until.clear()
        for name in ("Alb1", "Alb2", "Alb3"):
            d = self.lib_dir / "QuotaArt" / name
            _create_audio(d / "01 Track.mp3")
            _create_square_cover(d / "cover.jpg", (100, 150, 200))

        # Passe 1 : quota = 1 -> 1 mis à jour, 2 restants
        s1 = ls.backfill_legacy_album_covers(self.lib_dir, max_writes=1, max_inspects=10, schedule_next=False)
        self.assertEqual(s1["albums_updated"], 1)
        self.assertEqual(s1["remaining"], 2)

        # Interruption _sync_stop_requested -> arrêt immédiat sans corrompre l'état
        ls._sync_stop_requested.set()
        try:
            s_stop = ls.backfill_legacy_album_covers(self.lib_dir, max_writes=10, max_inspects=10, schedule_next=False)
            self.assertTrue(s_stop["interrupted"])
            self.assertEqual(s_stop["albums_updated"], 0)
            self.assertEqual(s_stop["remaining"], 2)
        finally:
            ls._sync_stop_requested.clear()

        # Passe 2 : termine les 2 restants
        s2 = ls.backfill_legacy_album_covers(self.lib_dir, max_writes=10, max_inspects=10, schedule_next=False)
        self.assertEqual(s2["albums_updated"], 2)
        self.assertEqual(s2["remaining"], 0)

        # Passe 3 : plus rien à faire
        s3 = ls.backfill_legacy_album_covers(self.lib_dir, max_writes=10, max_inspects=10, schedule_next=False)
        self.assertEqual(s3["albums_updated"], 0)
        self.assertEqual(s3["remaining"], 0)


if __name__ == "__main__":
    unittest.main()
