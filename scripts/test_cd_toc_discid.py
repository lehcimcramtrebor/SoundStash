"""Unit tests for SoundStash CD Ripper Lot 1 (Win32 IOCTL, TOC, DiscID, CD-Text)."""

from __future__ import annotations

import ctypes
import sys
import unittest
from pathlib import Path

# Ensure repository root is importable when executed as a script
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.cd_ripper_pkg import (
    CD_EXTRA_SESSION_GAP_FRAMES,
    CDROM_READ_TOC_EX,
    CDROM_TOC,
    CDROM_TOC_FULL_TOC_DATA_BLOCK,
    CDTEXT_PACK_GENRE,
    CDTEXT_PACK_PERFORMER,
    CDTEXT_PACK_TITLE,
    DISK_OFFSET_SECTOR_SIZE,
    IOCTL_CDROM_RAW_READ,
    IOCTL_CDROM_READ_TOC,
    IOCTL_CDROM_READ_TOC_EX,
    IOCTL_STORAGE_EJECT_MEDIA,
    LEADOUT_TRACK_NUMBER,
    MAX_SECTORS_CDDA,
    MAX_SECTORS_RAW_WITH_C2,
    RAW_READ_INFO,
    SECTOR_SIZE_CDDA,
    SECTOR_SIZE_RAW_WITH_C2,
    TRACK_DATA,
    TRACK_MODE_CDDA,
    TRACK_MODE_RAW_WITH_C2,
    CdDriveTransport,
    DriveInfo,
    FullToc,
    FullTocEntry,
    RawToc,
    RawTocTrack,
    Win32CdDriveTransport,
    analyze_toc,
    build_discid_hash_input,
    build_fuzzy_toc_string,
    compute_musicbrainz_discid,
    decode_cdtext_packs,
    lba_to_msf,
    mb_frame_to_lba,
    msf_to_lba,
    msf_to_mb_frame,
    normalize_drive_letter,
    validate_raw_read_params,
)


def _make_raw_track(track_number: int, mb_frame: int, control: int = 0x00) -> RawTocTrack:
    m, s, f = lba_to_msf(mb_frame - 150)
    return RawTocTrack(
        track_number=track_number,
        control=control,
        adr=1,
        minutes=m,
        seconds=s,
        frames=f,
    )


def _build_cdtext_packs(
    pack_type: int,
    entries: list[tuple[int, bytes]],
    block: int = 0,
) -> bytes:
    """Build valid 18-byte CD-Text packs from (track_number, raw_bytes) entries."""
    # Concatenate NUL-terminated payload and slice into 12-byte packs
    stream = bytearray()
    track_for_byte: list[int] = []
    for track_num, raw in entries:
        data = raw + b"\x00"
        stream.extend(data)
        track_for_byte.extend([track_num] * len(data))

    packs = bytearray()
    seq = 0
    for offset in range(0, len(stream), 12):
        chunk = bytes(stream[offset : offset + 12]).ljust(12, b"\x00")
        start_track = track_for_byte[offset]
        id4 = (block & 0x07) << 4
        pack = bytes([pack_type, start_track & 0x7F, seq & 0xFF, id4]) + chunk + b"\x00\x00"
        packs.extend(pack)
        seq += 1
    return bytes(packs)


class TestWin32IoctlStructuresAndHelpers(unittest.TestCase):
    """Verify ctypes struct binary sizes, IOCTL constants, and parameter caps."""

    def test_ctypes_struct_sizes(self) -> None:
        self.assertEqual(ctypes.sizeof(TRACK_DATA), 8)
        self.assertEqual(ctypes.sizeof(CDROM_TOC), 804)
        self.assertEqual(ctypes.sizeof(CDROM_READ_TOC_EX), 4)
        self.assertEqual(ctypes.sizeof(CDROM_TOC_FULL_TOC_DATA_BLOCK), 11)
        self.assertEqual(ctypes.sizeof(RAW_READ_INFO), 16)

    def test_ioctl_codes(self) -> None:
        self.assertEqual(IOCTL_CDROM_READ_TOC, 0x00024000)
        self.assertEqual(IOCTL_CDROM_RAW_READ, 0x0002403E)
        self.assertEqual(IOCTL_CDROM_READ_TOC_EX, 0x00024054)
        self.assertEqual(IOCTL_STORAGE_EJECT_MEDIA, 0x002D4808)

    def test_raw_read_validation_and_disk_offset(self) -> None:
        sec_size, offset = validate_raw_read_params(100, MAX_SECTORS_CDDA, TRACK_MODE_CDDA)
        self.assertEqual(sec_size, SECTOR_SIZE_CDDA)
        self.assertEqual(offset, 100 * DISK_OFFSET_SECTOR_SIZE)

        sec_size_c2, offset_c2 = validate_raw_read_params(
            250, MAX_SECTORS_RAW_WITH_C2, TRACK_MODE_RAW_WITH_C2
        )
        self.assertEqual(sec_size_c2, SECTOR_SIZE_RAW_WITH_C2)
        self.assertEqual(offset_c2, 250 * DISK_OFFSET_SECTOR_SIZE)

        with self.assertRaises(ValueError):
            validate_raw_read_params(0, MAX_SECTORS_CDDA + 1, TRACK_MODE_CDDA)
        with self.assertRaises(ValueError):
            validate_raw_read_params(0, MAX_SECTORS_RAW_WITH_C2 + 1, TRACK_MODE_RAW_WITH_C2)
        with self.assertRaises(ValueError):
            validate_raw_read_params(-1, 1, TRACK_MODE_CDDA)
        with self.assertRaises(ValueError):
            validate_raw_read_params(0, 0, TRACK_MODE_CDDA)

    def test_normalize_drive_letter(self) -> None:
        self.assertEqual(normalize_drive_letter("e"), ("E:", "\\\\.\\E:", "E:\\"))
        self.assertEqual(normalize_drive_letter("D:"), ("D:", "\\\\.\\D:", "D:\\"))
        self.assertEqual(normalize_drive_letter("F:\\"), ("F:", "\\\\.\\F:", "F:\\"))
        self.assertEqual(normalize_drive_letter("\\\\.\\g:"), ("G:", "\\\\.\\G:", "G:\\"))
        with self.assertRaises(ValueError):
            normalize_drive_letter("CD0")

    def test_win32_transport_conforms_and_list_drives_safe(self) -> None:
        transport = Win32CdDriveTransport()
        self.assertIsInstance(transport, CdDriveTransport)
        drives = transport.list_drives()
        self.assertIsInstance(drives, list)
        for drv in drives:
            self.assertIsInstance(drv, DriveInfo)
            self.assertTrue(drv.device_path.startswith("\\\\.\\"))


class TestMsfAndDiscId(unittest.TestCase):
    """Verify MSF/LBA math and bit-exact MusicBrainz DiscID vectors."""

    def test_msf_lba_conversions(self) -> None:
        self.assertEqual(msf_to_mb_frame(0, 2, 0), 150)
        self.assertEqual(mb_frame_to_lba(150), 0)
        self.assertEqual(msf_to_lba(0, 2, 0), 0)
        self.assertEqual(lba_to_msf(0), (0, 2, 0))
        self.assertEqual(msf_to_mb_frame(45, 12, 33), 45 * 4500 + 12 * 75 + 33)
        self.assertEqual(lba_to_msf(msf_to_lba(45, 12, 33)), (45, 12, 33))

    def test_official_musicbrainz_discid_vector(self) -> None:
        # Official MusicBrainz DiscID documentation vector
        first_track = 1
        last_track = 6
        leadout = 95462
        offsets = [150, 15363, 32314, 46592, 63414, 80489]

        hash_input = build_discid_hash_input(first_track, last_track, leadout, offsets)
        self.assertEqual(len(hash_input), 804)
        self.assertTrue(hash_input.startswith("0106000174E600000096"))

        discid = compute_musicbrainz_discid(first_track, last_track, leadout, offsets)
        self.assertEqual(discid, "49HHV7Eb8UKF3aQiNmu1GR8vKTY-")

        toc_str = build_fuzzy_toc_string(first_track, last_track, leadout, offsets)
        self.assertEqual(toc_str, "1 6 95462 150 15363 32314 46592 63414 80489")

    def test_single_track_audio_cd(self) -> None:
        raw_toc = RawToc(
            first_track=1,
            last_track=1,
            tracks=(
                _make_raw_track(1, 150, control=0x00),
                _make_raw_track(LEADOUT_TRACK_NUMBER, 18150, control=0x00),
            ),
        )
        analysis = analyze_toc(raw_toc)
        self.assertEqual(analysis.disc_type, "audio_cd")
        self.assertEqual(analysis.first_track, 1)
        self.assertEqual(analysis.last_track, 1)
        self.assertEqual(len(analysis.audio_tracks), 1)
        self.assertEqual(len(analysis.data_tracks), 0)
        self.assertEqual(analysis.audio_tracks[0].start_lba, 0)
        self.assertEqual(analysis.audio_tracks[0].end_lba, 18000)
        self.assertEqual(analysis.audio_tracks[0].length_sectors, 18000)
        self.assertAlmostEqual(analysis.total_audio_seconds, 240.0, places=4)
        self.assertEqual(
            analysis.discid,
            compute_musicbrainz_discid(1, 1, 18150, [150]),
        )
        self.assertEqual(analysis.toc_string, "1 1 18150 150")

    def test_fifteen_track_album(self) -> None:
        offsets = [
            150,
            17510,
            33275,
            45910,
            57805,
            78310,
            94650,
            109580,
            132010,
            149160,
            165115,
            177710,
            203325,
            215555,
            235590,
        ]
        leadout = 258725
        tracks = tuple(_make_raw_track(i + 1, off, control=0x00) for i, off in enumerate(offsets))
        tracks += (_make_raw_track(LEADOUT_TRACK_NUMBER, leadout, control=0x00),)
        raw_toc = RawToc(first_track=1, last_track=15, tracks=tracks)

        analysis = analyze_toc(raw_toc)
        self.assertEqual(analysis.disc_type, "audio_cd")
        self.assertEqual(len(analysis.audio_tracks), 15)
        self.assertEqual(len(analysis.data_tracks), 0)
        self.assertEqual(analysis.leadout_frame, leadout)
        self.assertEqual(analysis.leadout_lba, leadout - 150)
        self.assertEqual(analysis.audio_tracks[-1].end_lba, leadout - 150)
        self.assertIsNotNone(analysis.discid)
        self.assertEqual(len(analysis.discid or ""), 28)
        self.assertNotIn("+", analysis.discid or "")
        self.assertNotIn("/", analysis.discid or "")
        self.assertNotIn("=", analysis.discid or "")
        self.assertEqual(
            analysis.toc_string,
            "1 15 258725 " + " ".join(str(o) for o in offsets),
        )


class TestMultiSessionAndMixedDiscs(unittest.TestCase):
    """Verify CD-Extra, Mixed-Mode CD, and pure data disc handling."""

    def test_enhanced_cd_with_full_toc_session1_leadout(self) -> None:
        # Tracks 1..3 audio, Track 4 data in Session 2
        audio_offsets = [150, 15150, 30150]
        session1_leadout_frame = 45200  # Exact Session 1 Lead-Out from FULL_TOC
        data_track_start_frame = 56650  # Slightly different from +11400 to prove FULL_TOC wins
        disc_leadout_frame = 90000

        raw_toc = RawToc(
            first_track=1,
            last_track=4,
            tracks=(
                _make_raw_track(1, audio_offsets[0], control=0x00),
                _make_raw_track(2, audio_offsets[1], control=0x00),
                _make_raw_track(3, audio_offsets[2], control=0x00),
                _make_raw_track(4, data_track_start_frame, control=0x04),
                _make_raw_track(LEADOUT_TRACK_NUMBER, disc_leadout_frame, control=0x04),
            ),
        )
        full_toc = FullToc(
            first_session=1,
            last_session=2,
            entries=(
                FullTocEntry(
                    session_number=1,
                    control=0x00,
                    adr=1,
                    point=0xA2,
                    msf_extra=(0, 0, 0),
                    msf=lba_to_msf(session1_leadout_frame - 150),
                ),
                FullTocEntry(
                    session_number=2,
                    control=0x04,
                    adr=1,
                    point=0xA2,
                    msf_extra=(0, 0, 0),
                    msf=lba_to_msf(disc_leadout_frame - 150),
                ),
            ),
        )

        analysis = analyze_toc(raw_toc, full_toc=full_toc)
        self.assertEqual(analysis.disc_type, "enhanced_cd")
        self.assertEqual(len(analysis.audio_tracks), 3)
        self.assertEqual(len(analysis.data_tracks), 1)
        self.assertEqual(analysis.first_track, 1)
        self.assertEqual(analysis.last_track, 3)
        self.assertEqual(analysis.leadout_frame, session1_leadout_frame)
        self.assertEqual(analysis.leadout_lba, session1_leadout_frame - 150)
        self.assertEqual(analysis.audio_tracks[-1].end_lba, session1_leadout_frame - 150)
        self.assertEqual(
            analysis.discid,
            compute_musicbrainz_discid(1, 3, session1_leadout_frame, audio_offsets),
        )
        self.assertEqual(analysis.toc_string, "1 3 45200 150 15150 30150")

    def test_enhanced_cd_fallback_without_full_toc(self) -> None:
        audio_offsets = [150, 20150]
        data_track_start_frame = 51400
        expected_s1_leadout = data_track_start_frame - CD_EXTRA_SESSION_GAP_FRAMES  # 40000
        raw_toc = RawToc(
            first_track=1,
            last_track=3,
            tracks=(
                _make_raw_track(1, audio_offsets[0], control=0x00),
                _make_raw_track(2, audio_offsets[1], control=0x00),
                _make_raw_track(3, data_track_start_frame, control=0x04),
                _make_raw_track(LEADOUT_TRACK_NUMBER, 80000, control=0x04),
            ),
        )

        analysis = analyze_toc(raw_toc, full_toc=None)
        self.assertEqual(analysis.disc_type, "enhanced_cd")
        self.assertEqual(analysis.leadout_frame, expected_s1_leadout)
        self.assertEqual(analysis.audio_tracks[-1].end_lba, expected_s1_leadout - 150)
        self.assertEqual(
            analysis.discid,
            compute_musicbrainz_discid(1, 2, expected_s1_leadout, audio_offsets),
        )

    def test_mixed_mode_cd_track1_data(self) -> None:
        # Classic 1990s PC game CD: Track 1 = Data, Tracks 2..4 = Audio
        raw_toc = RawToc(
            first_track=1,
            last_track=4,
            tracks=(
                _make_raw_track(1, 150, control=0x04),
                _make_raw_track(2, 30150, control=0x00),
                _make_raw_track(3, 45150, control=0x00),
                _make_raw_track(4, 60150, control=0x00),
                _make_raw_track(LEADOUT_TRACK_NUMBER, 75150, control=0x00),
            ),
        )

        analysis = analyze_toc(raw_toc)
        self.assertEqual(analysis.disc_type, "mixed_mode_cd")
        self.assertEqual([t.number for t in analysis.data_tracks], [1])
        self.assertEqual([t.number for t in analysis.audio_tracks], [2, 3, 4])
        self.assertEqual(analysis.audio_tracks[0].start_lba, 30000)
        self.assertEqual(analysis.audio_tracks[-1].end_lba, 75000)
        self.assertEqual(
            analysis.discid,
            compute_musicbrainz_discid(1, 4, 75150, [150, 30150, 45150, 60150]),
        )

    def test_data_disc_only(self) -> None:
        raw_toc = RawToc(
            first_track=1,
            last_track=1,
            tracks=(
                _make_raw_track(1, 150, control=0x04),
                _make_raw_track(LEADOUT_TRACK_NUMBER, 200150, control=0x04),
            ),
        )

        analysis = analyze_toc(raw_toc)
        self.assertEqual(analysis.disc_type, "data_disc_only")
        self.assertEqual(analysis.audio_tracks, ())
        self.assertEqual(len(analysis.data_tracks), 1)
        self.assertIsNone(analysis.discid)
        self.assertIsNone(analysis.toc_string)
        self.assertEqual(analysis.total_audio_seconds, 0.0)


class TestCdTextDecoder(unittest.TestCase):
    """Verify binary 18-byte CD-Text pack decoding (0x80, 0x81, 0x87)."""

    def test_decode_titles_artists_and_genre(self) -> None:
        title_packs = _build_cdtext_packs(
            CDTEXT_PACK_TITLE,
            [
                (0, b"Random Access Memories"),
                (1, b"Give Life Back to Music"),
                (2, b"The Game of Love"),
                (3, b"Giorgio by Moroder"),
            ],
        )
        artist_packs = _build_cdtext_packs(
            CDTEXT_PACK_PERFORMER,
            [
                (0, b"Daft Punk"),
                (1, b"Daft Punk"),
                (2, b"\t"),  # Repeat previous track's artist
                (3, b"Daft Punk feat. Giorgio Moroder"),
            ],
        )
        # Genre pack 0x87: 2-byte big-endian genre code (0x0014 = Pop Music) + custom text
        genre_payload = bytes([0x00, 0x14]) + b"Electronic\x00"
        genre_pack = (
            bytes([CDTEXT_PACK_GENRE, 0x00, 0x00, 0x00])
            + genre_payload.ljust(12, b"\x00")
            + b"\x00\x00"
        )

        info = decode_cdtext_packs(title_packs + artist_packs + genre_pack)
        self.assertEqual(info.album_title, "Random Access Memories")
        self.assertEqual(info.album_artist, "Daft Punk")
        self.assertEqual(info.genre_code, 20)
        self.assertEqual(info.genre, "Electronic")
        self.assertEqual(
            info.track_titles,
            {
                1: "Give Life Back to Music",
                2: "The Game of Love",
                3: "Giorgio by Moroder",
            },
        )
        self.assertEqual(
            info.track_artists,
            {
                1: "Daft Punk",
                2: "Daft Punk",
                3: "Daft Punk feat. Giorgio Moroder",
            },
        )

    def test_decode_genre_code_fallback_and_empty_input(self) -> None:
        # Genre pack with code 23 (Rock Music) and no text description
        genre_pack = (
            bytes([CDTEXT_PACK_GENRE, 0x00, 0x00, 0x00])
            + bytes([0x00, 0x17]).ljust(12, b"\x00")
            + b"\x00\x00"
        )
        info = decode_cdtext_packs(genre_pack)
        self.assertEqual(info.genre_code, 23)
        self.assertEqual(info.genre, "Rock Music")

        empty = decode_cdtext_packs(b"")
        self.assertEqual(empty.album_title, "")
        self.assertEqual(empty.album_artist, "")
        self.assertEqual(empty.track_titles, {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
