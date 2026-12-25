# -*- coding: utf-8 -*-
"""
Tests unitaires et d'intégration isolés pour l'exporteur USB / Autoradio (v7.4+) :
1. sanitize_car_filename() : accents, ligatures (œ/æ/ß), apostrophes/tirets typographiques, emojis, FAT32, troncature.
2. Profil Autoradio : racine directe, préfixe séquentiel 001 -, playlist hybride (audio + clip .mp4 extrait au bon rang),
   ré-encodage MP3 ID3v2.3 forcé même sur source .mp3 ID3v2.4, pochette JPEG baseline <= 500x500, fichier .m3u avec #EXTINF.
3. Conteneur AAC -> .m4a (ftyp) et conversion réelle PNG -> JPEG baseline cover.jpg.
4. Export incrémental + manifeste .soundstash_usb_manifest.json : skip des pistes à jour, purge des entrées obsolètes,
   préservation stricte à 100 % des fichiers personnels tiers (mon_doc.pdf).
5. Estimation réaliste selon bitrate cible + absence de repli silencieux sur C:, arrêt anticipé sur ENOSPC,
   et annulation réelle tuant le sous-processus actif et purgeant tout fichier temporaire .ss_tmp_*.
"""

import errno
import io
import json
import subprocess
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.config import FFMPEG_PATH
from backend import exporter as exp_mod
from backend.exporter import ExportManager, USB_MANIFEST_FILENAME, sanitize_car_filename


def _make_sine_wav(path: Path, duration_sec: float = 1.0, sample_rate: int = 44100):
    n_frames = int(duration_sec * sample_rate)
    # Silence/onde carrée ultra-rapide à générer sans numpy
    frame_block = (b"\x10\x08\xf0\xf7" * 256)
    raw = (frame_block * ((n_frames // 256) + 1))[: n_frames * 4]
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(raw)


def _extract_id3v23_apic_jpeg(mp3_bytes: bytes) -> bytes:
    """Extrait l'image JPEG de la trame APIC d'un tag ID3v2.3."""
    idx = mp3_bytes.find(b"APIC")
    if idx < 0:
        return b""
    size = int.from_bytes(mp3_bytes[idx + 4 : idx + 8], "big")
    payload = mp3_bytes[idx + 10 : idx + 10 + size]
    soi = payload.find(b"\xff\xd8\xff")
    return payload[soi:] if soi >= 0 else b""


def _is_progressive_jpeg(jpeg_bytes: bytes) -> bool:
    """Détecte un marqueur SOF2 (0xFFC2 = JPEG progressif) vs SOF0 (0xFFC0 = JPEG baseline)."""
    # Parcourt les segments JPEG jusqu'à SOS (0xFFDA)
    i = 0
    n = len(jpeg_bytes)
    if n < 4 or jpeg_bytes[:2] != b"\xff\xd8":
        return False
    i = 2
    while i + 3 < n:
        if jpeg_bytes[i] != 0xFF:
            i += 1
            continue
        while i < n and jpeg_bytes[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = jpeg_bytes[i]
        i += 1
        if marker in (0xD8, 0xD9) or (0xD0 <= marker <= 0xD7):
            continue
        if marker == 0xDA:  # Start of Scan
            break
        if i + 2 > n:
            break
        seg_len = int.from_bytes(jpeg_bytes[i : i + 2], "big")
        if marker == 0xC2:
            return True
        if marker == 0xC0:
            return False
        i += seg_len
    return False


def _wait_export_done(mgr: ExportManager, timeout: float = 25.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = mgr.get_status()
        if not st["is_running"]:
            return st
        time.sleep(0.05)
    raise TimeoutError("ExportManager n'a pas terminé dans le délai imparti.")


class TestUsbExporter(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="soundstash_usb_test_")
        self.base = Path(self._tmp.name)
        self.src_dir = self.base / "src"
        self.usb_dir = self.base / "usb_drive"
        self.src_dir.mkdir(parents=True, exist_ok=True)
        self.usb_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self._tmp.cleanup()

    def test_01_sanitize_car_filename_fat32_transliteration(self):
        cleaned = sanitize_car_filename("Cœur de Pirate — Œuvre d’art & Ça Plane (Édition Æther ß) 🚗🔥")
        self.assertEqual(
            cleaned,
            "Coeur de Pirate - Oeuvre d'art & Ca Plane (Edition Aether ss)",
        )
        self.assertTrue(all(32 <= ord(c) <= 126 for c in cleaned))

        fat_bad = sanitize_car_filename('AC/DC: "Back*In?Black" <Live>|...   ')
        self.assertNotIn("/", fat_bad)
        self.assertNotIn(":", fat_bad)
        self.assertNotIn("*", fat_bad)
        self.assertNotIn("?", fat_bad)
        self.assertNotIn('"', fat_bad)
        self.assertNotIn("<", fat_bad)
        self.assertNotIn(">", fat_bad)
        self.assertNotIn("|", fat_bad)
        self.assertFalse(fat_bad.endswith("."))
        self.assertFalse(fat_bad.endswith(" "))

        self.assertEqual(sanitize_car_filename("CON"), "_CON")
        self.assertEqual(sanitize_car_filename("🔥🔥🔥", fallback="Track"), "Track")

        long_name = sanitize_car_filename("A" * 140, max_len=80)
        self.assertEqual(len(long_name), 80)

    def test_02_autoradio_hybrid_playlist_id3v23_cover500_and_m3u(self):
        self.assertTrue(Path(FFMPEG_PATH).is_file(), f"FFmpeg introuvable: {FFMPEG_PATH}")

        alb_dir = self.src_dir / "Daft Punk" / "Découverte"
        alb_dir.mkdir(parents=True, exist_ok=True)

        # Pochette PNG haute résolution 1200x1200 RGBA
        png_cover = alb_dir / "cover.png"
        Image.new("RGBA", (1200, 1200), (220, 40, 60, 255)).save(png_cover, format="PNG")

        # Piste 1 : source MP3 volontairement en ID3v2.4 (doit être ré-encodée en ID3v2.3 + cover JPEG <=500x500)
        wav1 = alb_dir / "raw1.wav"
        _make_sine_wav(wav1, duration_sec=0.8)
        mp3_v24 = alb_dir / "01 Cœur d’Or.mp3"
        subprocess.run(
            [
                str(FFMPEG_PATH), "-y", "-i", str(wav1),
                "-c:a", "libmp3lame", "-b:a", "192k",
                "-metadata", "title=OldV24", "-id3v2_version", "4",
                str(mp3_v24),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        wav1.unlink()
        self.assertEqual(mp3_v24.read_bytes()[:5], b"ID3\x04\x00")

        # Piste 2 : clip vidéo .mp4 hybride (1s vidéo + audio AAC)
        clip_mp4 = self.src_dir / "Videos" / "Autour du Monde.mp4"
        clip_mp4.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [
                str(FFMPEG_PATH), "-y",
                "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.8",
                "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
                "-shortest", "-c:v", "mpeg4", "-c:a", "aac", "-b:a", "128k",
                str(clip_mp4),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        # Piste 3 : fichier WAV
        wav3 = alb_dir / "03 Épilogue — Final.wav"
        _make_sine_wav(wav3, duration_sec=0.8)

        fake_playlist = {
            "id": "pl_car_test",
            "name": "Roadtrip Été 🚗",
            "is_smart": False,
            "items": [
                {"type": "audio", "path": str(mp3_v24), "title": "Cœur d’Or", "artist": "Daft Punk", "duration": 48},
                {"type": "video", "path": str(clip_mp4), "title": "Autour du Monde (Clip)", "artist": "Daft Punk", "duration": 62},
                {"type": "audio", "path": str(wav3), "title": "Épilogue — Final", "artist": "Daft Punk", "duration": 55},
            ],
        }

        mgr = ExportManager()
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=fake_playlist):
            res = mgr.start_export({
                "export_name": "Export Voiture",
                "destination_dir": str(self.usb_dir),
                "profile": "autoradio",
                "car_safe": True,
                "incremental": True,
                "normalize_volume": False,
                "items": [{"type": "playlist", "id": "pl_car_test", "playlist_id": "pl_car_test", "path": "playlist:pl_car_test"}],
            })
            self.assertTrue(res["success"])
            st = _wait_export_done(mgr)

        self.assertEqual(st["status"], "completed", f"Erreurs export: {st['errors']}")
        self.assertEqual(st["audio_exported_count"], 3)
        self.assertEqual(st["errors_count"], 0)

        # Écriture directe à la racine (pas de sous-dossier Audio/ ni Export SoundStash/)
        self.assertFalse((self.usb_dir / "Audio").exists())
        expected_f1 = self.usb_dir / "001 - Daft Punk - Coeur d'Or.mp3"
        expected_f2 = self.usb_dir / "002 - Daft Punk - Autour du Monde (Clip).mp3"
        expected_f3 = self.usb_dir / "003 - Daft Punk - Epilogue - Final.mp3"
        self.assertTrue(expected_f1.is_file())
        self.assertTrue(expected_f2.is_file())
        self.assertTrue(expected_f3.is_file())

        # Vérification ID3v2.3 forcé sur la piste 1 (source MP3 ID3v2.4) + pochette JPEG baseline <= 500x500
        mp3_out_bytes = expected_f1.read_bytes()
        self.assertEqual(mp3_out_bytes[:5], b"ID3\x03\x00", "Le MP3 source ID3v2.4 aurait dû être ré-écrit en ID3v2.3")
        apic_jpg = _extract_id3v23_apic_jpeg(mp3_out_bytes)
        self.assertTrue(len(apic_jpg) > 500, "Pochette APIC absente du MP3 exporté")
        self.assertFalse(_is_progressive_jpeg(apic_jpg), "La pochette embarquée doit être en JPEG baseline (SOF0)")
        with Image.open(io.BytesIO(apic_jpg)) as cov_im:
            self.assertEqual(cov_im.format, "JPEG")
            self.assertLessEqual(cov_im.width, 500)
            self.assertLessEqual(cov_im.height, 500)

        # Vérification du fichier .m3u ASCII/FAT32 à la racine avec #EXTINF et l'ordre exact
        m3u_file = self.usb_dir / "Roadtrip Ete.m3u"
        self.assertTrue(m3u_file.is_file())
        m3u_content = m3u_file.read_text(encoding="utf-8")
        self.assertIn("#EXTM3U", m3u_content)
        self.assertIn("#EXTINF:48,Daft Punk - Coeur d'Or", m3u_content)
        track_lines = [ln.strip() for ln in m3u_content.splitlines() if ln.strip() and not ln.startswith("#")]
        self.assertEqual(
            track_lines,
            [
                "001 - Daft Punk - Coeur d'Or.mp3",
                "002 - Daft Punk - Autour du Monde (Clip).mp3",
                "003 - Daft Punk - Epilogue - Final.mp3",
            ],
        )

    def test_03_aac_generates_m4a_container_and_converts_png_cover_to_real_jpeg(self):
        alb_dir = self.src_dir / "Justice" / "Cross"
        alb_dir.mkdir(parents=True, exist_ok=True)
        Image.new("RGBA", (900, 900), (20, 120, 220, 200)).save(alb_dir / "cover.png", format="PNG")
        wav_p = alb_dir / "01 Genesis.wav"
        _make_sine_wav(wav_p, duration_sec=0.7)

        dest_aac = self.base / "out_m4a"
        mgr = ExportManager()
        res = mgr.start_export({
            "export_name": "Test M4A",
            "destination_dir": str(dest_aac),
            "profile": "custom",
            "audio_mode": "convert",
            "audio_format": "aac",
            "audio_bitrate": "192k",
            "folder_structure": "artist_album_track",
            "car_safe": False,
            "copy_cover_art": True,
            "generate_playlist": True,
            "items": [{"type": "album", "path": str(alb_dir), "title": "Cross", "artist": "Justice"}],
        })
        self.assertTrue(res["success"])
        st = _wait_export_done(mgr)
        self.assertEqual(st["status"], "completed", f"Erreurs: {st['errors']}")

        m4a_files = list(dest_aac.rglob("*.m4a"))
        aac_files = list(dest_aac.rglob("*.aac"))
        self.assertEqual(len(m4a_files), 1)
        self.assertEqual(len(aac_files), 0, "Aucun fichier .aac ADTS brut ne doit être généré")
        self.assertIn(b"ftyp", m4a_files[0].read_bytes()[:32])

        cover_jpg = m4a_files[0].parent / "cover.jpg"
        self.assertTrue(cover_jpg.is_file())
        self.assertEqual(cover_jpg.read_bytes()[:2], b"\xff\xd8", "cover.jpg ne doit pas être un PNG renommé")
        with Image.open(cover_jpg) as im:
            self.assertEqual(im.format, "JPEG")
            self.assertFalse(_is_progressive_jpeg(cover_jpg.read_bytes()))

    def test_04_incremental_manifest_skips_purges_obsolete_and_preserves_foreign_files(self):
        usb_inc = self.base / "usb_incremental"
        usb_inc.mkdir(parents=True, exist_ok=True)

        # Fichiers personnels étrangers déjà présents sur la clé USB
        foreign_pdf = usb_inc / "mon_doc.pdf"
        foreign_pdf.write_bytes(b"%PDF-1.4 document personnel intouchable")
        foreign_photo_dir = usb_inc / "Photos_Perso"
        foreign_photo_dir.mkdir()
        foreign_photo = foreign_photo_dir / "famille.jpg"
        foreign_photo.write_bytes(b"\xff\xd8\xff\xe0personal")

        t1 = self.src_dir / "01 Alpha.wav"
        t2 = self.src_dir / "02 Beta.wav"
        _make_sine_wav(t1, duration_sec=0.5)
        _make_sine_wav(t2, duration_sec=0.5)

        pl_v1 = {
            "id": "pl_inc",
            "name": "Ma Cle",
            "items": [
                {"type": "audio", "path": str(t1), "title": "Alpha", "artist": "Air", "duration": 30},
                {"type": "audio", "path": str(t2), "title": "Beta", "artist": "Air", "duration": 30},
            ],
        }

        mgr = ExportManager()
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_v1):
            mgr.start_export({
                "destination_dir": str(usb_inc),
                "profile": "autoradio",
                "car_safe": True,
                "incremental": True,
                "items": [{"type": "playlist", "id": "pl_inc", "playlist_id": "pl_inc", "path": "playlist:pl_inc"}],
            })
            st1 = _wait_export_done(mgr)

        self.assertEqual(st1["status"], "completed")
        self.assertEqual(st1["skipped_count"], 0)
        self.assertTrue((usb_inc / USB_MANIFEST_FILENAME).is_file())
        self.assertTrue((usb_inc / "001 - Air - Alpha.mp3").is_file())
        self.assertTrue((usb_inc / "002 - Air - Beta.mp3").is_file())

        # Passe 2 identique : 100 % des pistes sautées (0 appel FFmpeg)
        with (
            mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_v1),
            mock.patch.object(mgr, "_convert_audio_ffmpeg", side_effect=AssertionError("FFmpeg ne devait pas tourner")) as ff_spy,
        ):
            mgr.start_export({
                "destination_dir": str(usb_inc),
                "profile": "autoradio",
                "car_safe": True,
                "incremental": True,
                "items": [{"type": "playlist", "id": "pl_inc", "playlist_id": "pl_inc", "path": "playlist:pl_inc"}],
            })
            st2 = _wait_export_done(mgr)
            self.assertEqual(ff_spy.call_count, 0)

        self.assertEqual(st2["status"], "completed")
        self.assertEqual(st2["skipped_count"], 2)

        # Passe 3 : Alpha retirée -> Beta devient 001 ; anciens 001 Alpha & 002 Beta purgés, mon_doc.pdf intact !
        pl_v2 = {
            "id": "pl_inc",
            "name": "Ma Cle",
            "items": [
                {"type": "audio", "path": str(t2), "title": "Beta", "artist": "Air", "duration": 30},
            ],
        }
        with mock.patch("backend.playlist_manager.playlist_manager.get_playlist", return_value=pl_v2):
            mgr.start_export({
                "destination_dir": str(usb_inc),
                "profile": "autoradio",
                "car_safe": True,
                "incremental": True,
                "items": [{"type": "playlist", "id": "pl_inc", "playlist_id": "pl_inc", "path": "playlist:pl_inc"}],
            })
            st3 = _wait_export_done(mgr)

        self.assertEqual(st3["status"], "completed")
        self.assertTrue((usb_inc / "001 - Air - Beta.mp3").is_file())
        self.assertFalse((usb_inc / "001 - Air - Alpha.mp3").exists())
        self.assertFalse((usb_inc / "002 - Air - Beta.mp3").exists())
        # Fichiers personnels tiers 100 % intacts
        self.assertEqual(foreign_pdf.read_bytes(), b"%PDF-1.4 document personnel intouchable")
        self.assertTrue(foreign_photo.is_file())

    def test_05_realistic_estimate_enospc_abort_and_real_cancel_cleanup(self):
        # 5A. Estimation réaliste selon bitrate cible + lecteur invalide sans fallback sur C:
        big_wav = self.src_dir / "BigLossless.wav"
        # Simule ~20 Mo WAV (~113 s CD PCM)
        with open(big_wav, "wb") as f:
            f.write(b"\x00" * (20 * 1024 * 1024))

        mgr = ExportManager()
        items_est = [{"type": "track", "path": str(big_wav), "title": "Big", "artist": "Test", "duration": 180}]

        est_copy = mgr.estimate_selection(items_est, destination_dir=str(self.usb_dir), audio_mode="copy", car_safe=False)
        est_mp3_128 = mgr.estimate_selection(
            items_est, destination_dir=str(self.usb_dir), audio_mode="convert", audio_format="mp3", audio_bitrate="128k", car_safe=True
        )
        self.assertGreaterEqual(est_copy["estimated_size_bytes"], 20 * 1024 * 1024)
        # 180s @ 128 kbps = ~2.88 Mo (+ ~45 Ko tags/cover), soit > 5x plus petit que le WAV 20 Mo
        self.assertLess(est_mp3_128["estimated_size_bytes"], 4 * 1024 * 1024)
        self.assertTrue(est_mp3_128["destination_valid"])

        if sys.platform == "win32":
            est_bad = mgr.estimate_selection(items_est, destination_dir="B:\\UnpluggedUsbFolder", audio_mode="copy")
            if not Path("B:\\").exists():
                self.assertFalse(est_bad["destination_valid"])
                self.assertFalse(est_bad["has_enough_space"])
                self.assertEqual(est_bad["destination_free_bytes"], 0)

        # 5B. Arrêt anticipé immédiat sur ENOSPC (clé pleine)
        tracks_enospc = []
        for i in range(1, 6):
            p = self.src_dir / f"enospc_{i}.wav"
            _make_sine_wav(p, duration_sec=0.3)
            tracks_enospc.append({"type": "track", "path": str(p), "title": f"T{i}", "artist": "Art"})

        usb_full = self.base / "usb_full"
        usb_full.mkdir()
        call_counter = {"n": 0}

        def _fake_enospc(*args, **kwargs):
            call_counter["n"] += 1
            raise OSError(errno.ENOSPC, "No space left on device")

        with mock.patch.object(mgr, "_convert_audio_ffmpeg", side_effect=_fake_enospc):
            mgr.start_export({
                "destination_dir": str(usb_full),
                "profile": "autoradio",
                "workers": 1,
                "items": tracks_enospc,
            })
            st_full = _wait_export_done(mgr)

        self.assertEqual(st_full["status"], "error")
        self.assertIn("Espace disque insuffisant", st_full["last_error_message"])
        self.assertEqual(call_counter["n"], 1, "L'export devait s'arrêter dès la 1re erreur ENOSPC")
        self.assertEqual(list(usb_full.glob(".ss_tmp_*")), [])

        # 5C. Annulation réelle : tue le sous-processus Popen en cours et supprime le fichier .ss_tmp_*
        usb_cancel = self.base / "usb_cancel"
        usb_cancel.mkdir()
        slow_script = (
            "import sys, time, pathlib; "
            "pathlib.Path(sys.argv[-1]).write_bytes(b'partial_corrupt_mp3'); "
            "time.sleep(20)"
        )

        orig_popen = subprocess.Popen

        def _slow_ffmpeg_popen(cmd, *args, **kwargs):
            if cmd and Path(str(cmd[0])).name.lower().startswith("ffmpeg"):
                dest_arg = cmd[-1]
                return orig_popen([sys.executable, "-c", slow_script, dest_arg], *args, **kwargs)
            return orig_popen(cmd, *args, **kwargs)

        with mock.patch.object(exp_mod.subprocess, "Popen", side_effect=_slow_ffmpeg_popen):
            mgr.start_export({
                "destination_dir": str(usb_cancel),
                "profile": "autoradio",
                "workers": 1,
                "items": tracks_enospc[:2],
            })
            # Attendre que le sous-processus lent soit effectivement démarré
            t_wait = time.time()
            while time.time() - t_wait < 3.0:
                with mgr._procs_lock:
                    if len(mgr._active_procs) > 0:
                        break
                time.sleep(0.03)
            t0 = time.time()
            cancelled_ok = mgr.cancel_export()
            self.assertTrue(cancelled_ok)
            st_cancel = _wait_export_done(mgr, timeout=6.0)
            elapsed_cancel = time.time() - t0

        self.assertEqual(st_cancel["status"], "cancelled")
        self.assertLess(elapsed_cancel, 4.0, "Le sous-processus FFmpeg n'a pas été tué immédiatement")
        self.assertEqual(list(usb_cancel.glob(".ss_tmp_*")), [], "Fichier temporaire .ss_tmp_* orphelin non purgé")
        self.assertEqual(list(usb_cancel.glob("*.mp3")), [], "Aucun MP3 partiel ne doit subsister après annulation")


if __name__ == "__main__":
    unittest.main(verbosity=2)
