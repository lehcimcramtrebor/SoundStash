"""
Tests unitaires isolés — SoundStash v8.0 Lot 7 :
- Docteur de bibliothèque (doublons exacts + cache audio_hash SQLite, doublons probables
  NFD/±3s, faible bitrate hors FLAC, fichiers 0 octet/corrompus/manquants, quarantaine
  sécurisée et rejet path-traversal).
- Sauvegarde & Restauration portable `.zip` (round-trip complet config/playlists/stats/
  radios/usb_profiles/loudness, exclusion cookies/secrets, préservation library_dir,
  snapshot pré-restauration, anti Zip-Slip, anti zip-bomb, intégrité SHA-256).

100 % isolé en tempfile.TemporaryDirectory, zéro appel réseau, zéro pollution utilisateur.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import tempfile
import zipfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import AppConfig
from backend.db import SoundStashDB
from backend.library_doctor import quarantine_or_delete_tracks, scan_library_doctor
from backend.profile_backup import (
    BACKUP_FORMAT_VERSION,
    MANIFEST_FILENAME,
    MAX_FILES,
    MAX_UNCOMPRESSED_BYTES,
    ProfileBackupError,
    create_profile_backup,
    inspect_profile_backup,
    restore_profile_backup,
)


def _make_valid_mp3_bytes(payload: bytes) -> bytes:
    # En-tête ID3v2.3 minimal + trame MPEG synchro + charge utile
    return b"ID3\x03\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x64" + payload


def _make_valid_flac_bytes(payload: bytes) -> bytes:
    return b"fLaC\x80\x00\x00\x22" + payload


def _write_audio(path: Path, data: bytes) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    st = path.stat()
    return {
        "path": str(path),
        "folder_path": str(path.parent),
        "file_size": st.st_size,
        "mtime": st.st_mtime,
    }


def test_library_doctor_diagnostics_and_quarantine() -> None:
    with tempfile.TemporaryDirectory(prefix="ss_doctor_") as tmp:
        root = Path(tmp)
        lib = root / "Library"
        lib.mkdir()
        outside = root / "outside_secret.mp3"
        outside.write_bytes(_make_valid_mp3_bytes(b"SECRET" * 50))

        db = SoundStashDB(root / "doctor_test.db")
        try:
            # 1. Doublons exacts (contenu binaire identique)
            dup_blob = _make_valid_mp3_bytes(b"EXACT_DUP_PAYLOAD_" * 200)
            f_dup1 = _write_audio(lib / "ArtistA" / "Album1" / "01 Track.mp3", dup_blob)
            f_dup2 = _write_audio(lib / "ArtistA" / "Album1_Copy" / "01 Track copy.mp3", dup_blob)

            # 2. Doublons probables (accents/casse + durée ±3 s, formats différents)
            f_prob_flac = _write_audio(
                lib / "Edith Piaf" / "Best Of" / "01 La Vie en Rose.flac",
                _make_valid_flac_bytes(b"FLAC_DATA_" * 350),
            )
            f_prob_mp3 = _write_audio(
                lib / "Edith Piaf" / "Compilation" / "02 la vie en rose.mp3",
                _make_valid_mp3_bytes(b"MP3_DATA_" * 150),
            )
            # Même titre mais version live beaucoup plus longue (+135 s) -> ne doit PAS être groupée
            f_prob_live = _write_audio(
                lib / "Edith Piaf" / "Live Olympia" / "03 La Vie en Rose.mp3",
                _make_valid_mp3_bytes(b"LIVE_DATA_" * 180),
            )

            # 3. Faible bitrate (MP3 96 kbps détecté, FLAC ignoré, MP3 320 kbps ignoré)
            f_low_mp3 = _write_audio(
                lib / "LowArtist" / "Demo" / "01 Low.mp3",
                _make_valid_mp3_bytes(b"LOW_BITRATE_" * 120),
            )
            f_hi_mp3 = _write_audio(
                lib / "HiArtist" / "Studio" / "01 High.mp3",
                _make_valid_mp3_bytes(b"HIGH_BITRATE_" * 130),
            )
            f_flac_ign = _write_audio(
                lib / "LosslessArtist" / "Master" / "01 Master.flac",
                _make_valid_flac_bytes(b"LOSSLESS_DATA_" * 260),
            )

            # 4. Corrompus / 0 octet / manquants
            f_zero = _write_audio(lib / "Broken" / "Empty" / "01 Empty.mp3", b"")
            f_corrupt = _write_audio(lib / "Broken" / "Corrupt" / "02 Corrupt.mp3", b"GARBAGE_NOT_MP3_CONTENT")
            missing_path = lib / "Broken" / "Gone" / "03 Missing.mp3"

            tracks = [
                {**f_dup1, "title": "Exact Song", "artist": "ArtistA", "album": "Album1", "duration": 200.0, "bitrate": 320000},
                {**f_dup2, "title": "Exact Song", "artist": "ArtistA", "album": "Album1 Copy", "duration": 200.0, "bitrate": 320000},
                {**f_prob_flac, "title": "La Vie en Rose", "artist": "Édith Piaf", "album": "Best Of", "duration": 185.0, "bitrate": 950000},
                {**f_prob_mp3, "title": "la vie en rose", "artist": "Edith Piaf", "album": "Compilation", "duration": 187.4, "bitrate": 128000},
                {**f_prob_live, "title": "La Vie en Rose", "artist": "Edith Piaf", "album": "Live Olympia", "duration": 320.0, "bitrate": 192000},
                {**f_low_mp3, "title": "Low Bitrate Track", "artist": "LowArtist", "album": "Demo", "duration": 150.0, "bitrate": 96000},
                {**f_hi_mp3, "title": "High Bitrate Track", "artist": "HiArtist", "album": "Studio", "duration": 210.0, "bitrate": 320000},
                {**f_flac_ign, "title": "Master Track", "artist": "LosslessArtist", "album": "Master", "duration": 240.0, "bitrate": 64000},
                {**f_zero, "title": "Empty Track", "artist": "Broken", "album": "Empty", "duration": 0.0, "bitrate": 0},
                {**f_corrupt, "title": "Corrupt Track", "artist": "Broken", "album": "Corrupt", "duration": 10.0, "bitrate": 128000},
                {
                    "path": str(missing_path),
                    "folder_path": str(missing_path.parent),
                    "file_size": 12345,
                    "mtime": 1700000000.0,
                    "title": "Missing Track",
                    "artist": "Broken",
                    "album": "Gone",
                    "duration": 180.0,
                    "bitrate": 256000,
                },
            ]
            db.upsert_tracks_batch(tracks)

            # 1er scan : calcule les SHA-256 et les met en cache SQLite
            rep1 = scan_library_doctor(low_bitrate_kbps=128, deep_check=False, db=db, library_root=lib)
            assert len(rep1["exact_duplicates"]) == 1, f"Attendu 1 groupe doublon exact, eu {rep1['exact_duplicates']}"
            assert rep1["exact_duplicates"][0]["count"] == 2
            assert rep1["summary"]["hashes_computed"] == 2
            assert rep1["summary"]["hashes_from_cache"] == 0

            # Vérifier la mise en cache SQLite dans tracks.audio_hash
            db_tracks = {Path(t["path"]).name: t for t in db.get_tracks_for_doctor()}
            expected_sha = hashlib.sha256(dup_blob).hexdigest()
            assert db_tracks["01 Track.mp3"]["audio_hash"] == expected_sha
            assert db_tracks["01 Track copy.mp3"]["audio_hash"] == expected_sha

            # 2e scan : doit réutiliser le cache SQLite sans recalculer
            rep2 = scan_library_doctor(low_bitrate_kbps=128, deep_check=False, db=db, library_root=lib)
            assert rep2["summary"]["hashes_computed"] == 0
            assert rep2["summary"]["hashes_from_cache"] == 2

            # Doublons probables : Édith Piaf FLAC + MP3 uniquement (Live 320 s exclue)
            assert len(rep1["probable_duplicates"]) == 1, f"Probables inattendus: {rep1['probable_duplicates']}"
            prob_grp = rep1["probable_duplicates"][0]
            assert prob_grp["count"] == 2
            assert prob_grp["recommended_keep_path"].endswith(".flac")

            # Faible bitrate : uniquement 01 Low.mp3 (FLAC 64 kbps ignoré, MP3 320 kbps ignoré)
            low_paths = [x["path"] for x in rep1["low_bitrate"]]
            assert low_paths == [f_low_mp3["path"]], f"Faible bitrate inattendu : {low_paths}"

            # Corrompus / 0 octet / manquants : les 3 détectés
            corr_by_name = {Path(x["path"]).name: x["reason"] for x in rep1["corrupted"]}
            assert corr_by_name.get("01 Empty.mp3") == "empty_file"
            assert corr_by_name.get("03 Missing.mp3") == "missing"
            assert "02 Corrupt.mp3" in corr_by_name

            # Action quarantaine + rejet path-traversal hors bibliothèque
            res_q = quarantine_or_delete_tracks(
                paths=[
                    f_dup2["path"],
                    str(outside),
                    str(lib / ".." / "other_outside_traversal.mp3"),
                ],
                mode="quarantine",
                library_root=lib,
                db=db,
            )
            assert res_q["processed_count"] == 1
            assert res_q["rejected_count"] == 2
            assert not Path(f_dup2["path"]).exists(), "Le doublon mis en quarantaine doit avoir été déplacé"
            assert outside.is_file(), "Le fichier hors bibliothèque ne doit JAMAIS être touché"
            q_dest = Path(res_q["processed"][0]["destination"])
            assert q_dest.is_file() and ".soundstash_quarantine" in q_dest.parts
            assert db.get_db_stats()["tracks_count"] == len(tracks) - 1
        finally:
            db.close_all_connections()


def test_profile_backup_roundtrip_and_security() -> None:
    with tempfile.TemporaryDirectory(prefix="ss_backup_") as tmp:
        root = Path(tmp)

        # Profil SOURCE (PC A)
        src_dir = root / "pc_a"
        src_lib = src_dir / "MusicA"
        src_lib.mkdir(parents=True)
        src_cfg_file = src_dir / "config.json"
        src_pl_dir = src_dir / "playlists"
        src_pl_dir.mkdir(parents=True)
        src_stats = src_dir / "playback_stats.json"
        src_radios = src_dir / "radios.json"
        src_db = SoundStashDB(src_dir / "soundstash.db")

        # Profil CIBLE (PC B, avec sa propre bibliothèque existante)
        dst_dir = root / "pc_b"
        dst_lib = dst_dir / "MusicB"
        dst_lib.mkdir(parents=True)
        dst_cfg_file = dst_dir / "config.json"
        dst_pl_dir = dst_dir / "playlists"
        dst_pl_dir.mkdir(parents=True)
        dst_stats = dst_dir / "playback_stats.json"
        dst_radios = dst_dir / "radios.json"
        dst_backups = dst_dir / "backups"
        dst_db = SoundStashDB(dst_dir / "soundstash.db")

        try:
            # Préparer les données SOURCE (y compris secrets/cookies à exclure)
            src_cfg_raw = {
                "library_dir": str(src_lib),
                "default_format": "flac",
                "audio_lufs_enabled": True,
                "audio_lufs_target": -16.0,
                "language": "en",
                "cookies_file": str(src_dir / "cookies.txt"),
                "yt_auth_token": "SUPER_SECRET_TOKEN_123",
                "custom_headers": {"Authorization": "Bearer TOP_SECRET"},
            }
            src_cfg_file.write_text(json.dumps(src_cfg_raw, indent=2), encoding="utf-8")
            (src_pl_dir / "roadtrip.json").write_text(
                json.dumps({"id": "roadtrip", "name": "Roadtrip", "items": [{"title": "Track 1"}]}),
                encoding="utf-8",
            )
            src_stats.write_text(
                json.dumps({"@library/a/track1.mp3": {"path": "@library/a/track1.mp3", "play_count": 7}}),
                encoding="utf-8",
            )
            src_radios.write_text(
                json.dumps({"favorites": [{"name": "FIP", "url": "https://example.org/fip"}], "custom": []}),
                encoding="utf-8",
            )
            src_db.upsert_usb_profile(
                profile_id="usb_clio",
                name="Autoradio Clio",
                config_dict={"audio_format": "mp3", "audio_bitrate": "320k", "delete_orphans": False},
                last_sync_at="2026-12-20T10:00:00+00:00",
            )
            track_p = str(src_lib / "demo.mp3")
            src_db.upsert_tracks_batch([{"path": track_p, "title": "Demo", "artist": "Art"}])
            src_db.update_track_loudness(track_p, -15.2, 1.2)

            # 1. Export portable avec cache LUFS
            backup_zip = root / "export_pc_a.zip"
            exp = create_profile_backup(
                output_zip_path=backup_zip,
                include_loudness_cache=True,
                db=src_db,
                config_file=src_cfg_file,
                playlists_dir=src_pl_dir,
                stats_file=src_stats,
                radios_file=src_radios,
            )
            assert backup_zip.is_file()
            assert exp["counts"]["playlists"] == 1
            assert exp["counts"]["usb_profiles"] == 1
            assert exp["counts"]["radios"] == 1
            assert exp["counts"]["stats_tracks"] == 1
            assert exp["counts"]["loudness_entries"] == 1

            # Vérifier l'exclusion stricte des cookies / tokens / headers dans le ZIP
            with zipfile.ZipFile(backup_zip, "r") as zf:
                cfg_inside = json.loads(zf.read("config.json").decode("utf-8"))
                assert "cookies_file" not in cfg_inside
                assert "yt_auth_token" not in cfg_inside
                assert "custom_headers" not in cfg_inside
                raw_cfg_txt = zf.read("config.json").decode("utf-8")
                assert "SUPER_SECRET" not in raw_cfg_txt
                assert "TOP_SECRET" not in raw_cfg_txt
                assert "cookies.txt" not in raw_cfg_txt

            # 2. Inspection sans écriture
            insp = inspect_profile_backup(backup_zip)
            assert insp["valid"] is True
            assert insp["format_version"] == BACKUP_FORMAT_VERSION
            assert insp["counts"]["usb_profiles"] == 1
            assert insp["has_loudness_cache"] is True

            # 3. Préparer PC B (avec sa propre config et piste dans SQLite)
            dst_cfg_file.write_text(
                json.dumps({"library_dir": str(dst_lib), "default_format": "m4a", "language": "fr"}),
                encoding="utf-8",
            )
            dst_db.upsert_tracks_batch([{"path": track_p, "title": "Demo", "artist": "Art"}])
            dst_cfg_obj = AppConfig(library_dir=str(dst_lib))

            # Restauration avec preserve_library_path=True
            rest = restore_profile_backup(
                zip_path=backup_zip,
                preserve_library_path=True,
                cfg=dst_cfg_obj,
                db=dst_db,
                config_file=dst_cfg_file,
                playlists_dir=dst_pl_dir,
                stats_file=dst_stats,
                radios_file=dst_radios,
                backups_dir=dst_backups,
                reload_managers=False,
            )
            assert rest["status"] == "ok"
            assert rest["library_path_preserved"] is True
            assert Path(rest["snapshot_path"]).is_file(), "Le snapshot pre_restore doit exister"
            assert rest["restored"]["playlists"] == 1
            assert rest["restored"]["usb_profiles"] == 1
            assert rest["restored"]["loudness_entries"] == 1

            restored_cfg = json.loads(dst_cfg_file.read_text(encoding="utf-8"))
            assert restored_cfg["library_dir"] == str(dst_lib), "library_dir local doit être préservé"
            assert restored_cfg["default_format"] == "flac"
            assert restored_cfg["audio_lufs_target"] == -16.0
            assert (dst_pl_dir / "roadtrip.json").is_file()
            assert json.loads(dst_radios.read_text(encoding="utf-8"))["favorites"][0]["name"] == "FIP"
            assert json.loads(dst_stats.read_text(encoding="utf-8"))["@library/a/track1.mp3"]["play_count"] == 7
            profs_b = dst_db.list_usb_profiles()
            assert len(profs_b) == 1 and profs_b[0]["name"] == "Autoradio Clio"
            loud_b = dst_db.get_track_loudness(track_p)
            assert loud_b is not None and abs(loud_b["lufs"] - (-15.2)) < 0.01

            # 4. Vérifier la préservation automatique si archive library_dir n'existe plus (même avec preserve=False)
            src_lib.rmdir()
            rest2 = restore_profile_backup(
                zip_path=backup_zip,
                preserve_library_path=False,
                cfg=dst_cfg_obj,
                db=dst_db,
                config_file=dst_cfg_file,
                playlists_dir=dst_pl_dir,
                stats_file=dst_stats,
                radios_file=dst_radios,
                backups_dir=dst_backups,
                reload_managers=False,
            )
            assert rest2["library_path_preserved"] is True
            assert json.loads(dst_cfg_file.read_text(encoding="utf-8"))["library_dir"] == str(dst_lib)

            # 5. Sécurité — Rejet Zip Slip (../../evil.json)
            zip_slip = root / "evil_zipslip.zip"
            with zipfile.ZipFile(zip_slip, "w") as zf:
                zf.writestr("../../evil.json", '{"pwned": true}')
                zf.writestr(MANIFEST_FILENAME, json.dumps({"format_version": 1, "entries": {}}))
            try:
                restore_profile_backup(
                    zip_path=zip_slip,
                    cfg=dst_cfg_obj,
                    db=dst_db,
                    config_file=dst_cfg_file,
                    playlists_dir=dst_pl_dir,
                    stats_file=dst_stats,
                    radios_file=dst_radios,
                    backups_dir=dst_backups,
                )
                raise AssertionError("Zip Slip aurait dû être rejeté")
            except ProfileBackupError:
                pass
            assert not (root / "evil.json").exists()

            # 6. Sécurité — Rejet zip-bomb (nombre de fichiers > MAX_FILES)
            zip_many = root / "bomb_many_files.zip"
            with zipfile.ZipFile(zip_many, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr(MANIFEST_FILENAME, json.dumps({"format_version": 1, "entries": {}}))
                for i in range(MAX_FILES + 5):
                    zf.writestr(f"playlists/p_{i}.json", "{}")
            try:
                inspect_profile_backup(zip_many)
                raise AssertionError("Zip-bomb (trop de fichiers) aurait dû être rejetée")
            except ProfileBackupError:
                pass

            # 7. Sécurité — Rejet zip-bomb (taille décompressée > MAX_UNCOMPRESSED_BYTES)
            zip_big = root / "bomb_huge_size.zip"
            huge_chunk = b" " * (MAX_UNCOMPRESSED_BYTES + 1024 * 1024)
            with zipfile.ZipFile(zip_big, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("config.json", b"{" + huge_chunk + b"}")
                zf.writestr(MANIFEST_FILENAME, json.dumps({"format_version": 1, "entries": {"config.json": {"sha256": "0" * 64}}}))
            try:
                inspect_profile_backup(zip_big)
                raise AssertionError("Zip-bomb (taille excessive) aurait dû être rejetée")
            except ProfileBackupError:
                pass

            # 8. Sécurité — Rejet archive corrompue & SHA-256 altéré sans toucher aux données existantes
            bad_zip = root / "corrupt.zip"
            bad_zip.write_bytes(b"NOT_A_VALID_ZIP_FILE_BYTES")
            try:
                restore_profile_backup(
                    zip_path=bad_zip,
                    cfg=dst_cfg_obj,
                    db=dst_db,
                    config_file=dst_cfg_file,
                    playlists_dir=dst_pl_dir,
                    stats_file=dst_stats,
                    radios_file=dst_radios,
                    backups_dir=dst_backups,
                )
                raise AssertionError("Archive corrompue aurait dû être rejetée")
            except ProfileBackupError:
                pass

            # Altération d'un octet dans config.json sans mettre à jour le SHA-256 du manifeste
            tampered_zip = root / "tampered_sha.zip"
            with zipfile.ZipFile(backup_zip, "r") as zin, zipfile.ZipFile(tampered_zip, "w") as zout:
                for info in zin.infolist():
                    data = zin.read(info.filename)
                    if info.filename == "config.json":
                        data = data + b" "
                    zout.writestr(info.filename, data)
            try:
                inspect_profile_backup(tampered_zip)
                raise AssertionError("Empreinte SHA-256 altérée aurait dû être rejetée")
            except ProfileBackupError:
                pass

            # Vérifier que les données de PC B sont restées intactes après tous les rejets
            assert json.loads(dst_cfg_file.read_text(encoding="utf-8"))["default_format"] == "flac"
            assert len(dst_db.list_usb_profiles()) == 1
        finally:
            src_db.close_all_connections()
            dst_db.close_all_connections()


def main() -> int:
    tests = [
        ("Library Doctor diagnostics, hash cache & safe quarantine", test_library_doctor_diagnostics_and_quarantine),
        ("Profile Backup/Restore round-trip & security guards", test_profile_backup_roundtrip_and_security),
    ]
    for name, fn in tests:
        fn()
        print(f"PASS: {name}")
    print(f"\nALL {len(tests)}/{len(tests)} DOCTOR & BACKUP TESTS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
