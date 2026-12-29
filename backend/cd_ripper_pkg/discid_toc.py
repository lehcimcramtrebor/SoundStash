"""Pure, I/O-free CD TOC analysis, MusicBrainz DiscID calculation, and CD-Text decoding."""

from __future__ import annotations

import base64
import hashlib
from dataclasses import dataclass, field
from typing import Literal, Sequence

from .win32_ioctl import FullToc, RawToc

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

FRAMES_PER_SECOND = 75
FRAMES_PER_MINUTE = 4500
PREGAP_FRAMES = 150
LEADOUT_TRACK_NUMBER = 0xAA
FULL_TOC_POINT_LEADOUT = 0xA2
CD_EXTRA_SESSION_GAP_FRAMES = 11400  # 152 s = 90s Lead-Out + 60s Lead-In + 2s Pregap

DiscType = Literal["audio_cd", "enhanced_cd", "mixed_mode_cd", "data_disc_only"]

# CD-Text pack type IDs (MMC-3 / Red Book)
CDTEXT_PACK_TITLE = 0x80
CDTEXT_PACK_PERFORMER = 0x81
CDTEXT_PACK_SONGWRITER = 0x82
CDTEXT_PACK_COMPOSER = 0x83
CDTEXT_PACK_ARRANGER = 0x84
CDTEXT_PACK_MESSAGE = 0x85
CDTEXT_PACK_DISC_ID = 0x86
CDTEXT_PACK_GENRE = 0x87
CDTEXT_PACK_SIZE_INFO = 0x8F
CDTEXT_PACK_SIZE = 18

# Standard MMC CD-Text Genre Code table
CDTEXT_GENRE_CODES: dict[int, str] = {
    0: "",
    1: "Not Defined",
    2: "Adult Contemporary",
    3: "Alternative Rock",
    4: "Childrens Music",
    5: "Classic",
    6: "Christian Contemporary",
    7: "Country",
    8: "Dance",
    9: "Easy Listening",
    10: "Erotic",
    11: "Folk",
    12: "Gospel",
    13: "Hip Hop",
    14: "Jazz",
    15: "Latin",
    16: "Musical",
    17: "New Age",
    18: "Opera",
    19: "Operetta",
    20: "Pop Music",
    21: "Rap",
    22: "Reggae",
    23: "Rock Music",
    24: "Rhythm and Blues",
    25: "Sound Effects",
    26: "Spoken Word",
    27: "World Music",
}


# ---------------------------------------------------------------------------
# Coordinate Conversions (MSF <-> MusicBrainz Frame <-> LBA)
# ---------------------------------------------------------------------------


def msf_to_mb_frame(minutes: int, seconds: int, frames: int) -> int:
    """Convert Red Book MSF address to MusicBrainz absolute frame offset."""
    return (minutes * FRAMES_PER_MINUTE) + (seconds * FRAMES_PER_SECOND) + frames


def mb_frame_to_lba(mb_frame: int) -> int:
    """Convert MusicBrainz absolute frame offset to 0-based LBA."""
    return mb_frame - PREGAP_FRAMES


def msf_to_lba(minutes: int, seconds: int, frames: int) -> int:
    """Convert Red Book MSF address directly to 0-based LBA."""
    return msf_to_mb_frame(minutes, seconds, frames) - PREGAP_FRAMES


def lba_to_msf(lba: int) -> tuple[int, int, int]:
    """Convert 0-based LBA to Red Book (minutes, seconds, frames)."""
    mb_frame = lba + PREGAP_FRAMES
    if mb_frame < 0:
        raise ValueError(f"Invalid LBA {lba}: resulting frame offset is negative")
    minutes = mb_frame // FRAMES_PER_MINUTE
    rem = mb_frame % FRAMES_PER_MINUTE
    seconds = rem // FRAMES_PER_SECOND
    frames = rem % FRAMES_PER_SECOND
    return minutes, seconds, frames


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TocTrackInfo:
    """Normalized track entry with both MusicBrainz frame offsets and LBAs."""

    number: int
    is_data: bool
    control: int
    adr: int
    start_frame: int
    end_frame: int
    start_lba: int
    end_lba: int
    length_sectors: int
    duration_seconds: float


@dataclass(frozen=True)
class DiscTocAnalysis:
    """Complete analysis of a CD TOC including DiscID and fuzzy TOC string."""

    disc_type: DiscType
    first_track: int
    last_track: int
    leadout_frame: int
    leadout_lba: int
    tracks: tuple[TocTrackInfo, ...]
    audio_tracks: tuple[TocTrackInfo, ...]
    data_tracks: tuple[TocTrackInfo, ...]
    discid: str | None
    toc_string: str | None
    total_audio_seconds: float


@dataclass(frozen=True)
class CdTextInfo:
    """Decoded CD-Text metadata extracted from 18-byte binary packs."""

    album_title: str = ""
    album_artist: str = ""
    genre: str = ""
    genre_code: int | None = None
    track_titles: dict[int, str] = field(default_factory=dict)
    track_artists: dict[int, str] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# MusicBrainz DiscID & Fuzzy TOC String
# ---------------------------------------------------------------------------


def build_discid_hash_input(
    first_track: int,
    last_track: int,
    leadout_frame: int,
    track_offsets: Sequence[int],
) -> str:
    """Build the exact 804-character uppercase ASCII hex string hashed for DiscID."""
    if not (1 <= first_track <= 99):
        raise ValueError(f"first_track out of range (1..99): {first_track}")
    if not (first_track <= last_track <= 99):
        raise ValueError(
            f"last_track out of range ({first_track}..99): {last_track}"
        )
    expected_count = last_track - first_track + 1
    if len(track_offsets) != expected_count:
        raise ValueError(
            f"Expected {expected_count} track offsets for tracks "
            f"{first_track}..{last_track}, got {len(track_offsets)}"
        )

    slots = [0] * 100
    slots[0] = leadout_frame
    for idx, offset in enumerate(track_offsets):
        track_num = first_track + idx
        slots[track_num] = offset

    parts = [f"{first_track:02X}", f"{last_track:02X}"]
    parts.extend(f"{val:08X}" for val in slots)
    result = "".join(parts)
    assert len(result) == 804
    return result


def compute_musicbrainz_discid(
    first_track: int,
    last_track: int,
    leadout_frame: int,
    track_offsets: Sequence[int],
) -> str:
    """Compute the bit-exact MusicBrainz DiscID.

    Algorithm:
    1. Build the 804-character uppercase ASCII hex TOC string.
    2. Compute SHA-1 digest (20 bytes).
    3. Base64-encode with MusicBrainz URL-safe substitutions:
       '+' -> '.', '/' -> '_', '=' -> '-'.
    """
    hash_input = build_discid_hash_input(
        first_track=first_track,
        last_track=last_track,
        leadout_frame=leadout_frame,
        track_offsets=track_offsets,
    )
    digest = hashlib.sha1(hash_input.encode("ascii")).digest()
    b64 = base64.b64encode(digest).decode("ascii")
    return b64.replace("+", ".").replace("/", "_").replace("=", "-")


def build_fuzzy_toc_string(
    first_track: int,
    last_track: int,
    leadout_frame: int,
    track_offsets: Sequence[int],
) -> str:
    """Build the MusicBrainz fuzzy TOC query string ('first last leadout off1 off2 ...')."""
    offsets_str = " ".join(str(offset) for offset in track_offsets)
    return f"{first_track} {last_track} {leadout_frame} {offsets_str}".strip()


# ---------------------------------------------------------------------------
# TOC Analysis
# ---------------------------------------------------------------------------


def _resolve_session1_leadout_frame(
    full_toc: FullToc | None,
    first_trailing_data_frame: int,
) -> int:
    """Resolve the exact audio Session 1 Lead-Out frame for CD-Extra discs.

    Uses FULL_TOC (Session 1, Point 0xA2) when available, falling back to
    ``first_trailing_data_frame - 11400`` per Blue Book / libdiscid convention.
    """
    if full_toc is not None:
        for entry in full_toc.entries:
            if (
                entry.session_number == 1
                and entry.point == FULL_TOC_POINT_LEADOUT
            ):
                return msf_to_mb_frame(*entry.msf)

    fallback = first_trailing_data_frame - CD_EXTRA_SESSION_GAP_FRAMES
    if fallback <= PREGAP_FRAMES:
        raise ValueError(
            f"Invalid fallback session 1 lead-out ({fallback}) derived from "
            f"data track frame {first_trailing_data_frame}"
        )
    return fallback


def analyze_toc(
    raw_toc: RawToc,
    full_toc: FullToc | None = None,
) -> DiscTocAnalysis:
    """Analyze a raw CD TOC (and optional FULL_TOC) into tracks, disc type, and DiscID."""
    if not raw_toc.tracks:
        raise ValueError("RawToc contains no track entries")

    leadout_entry = None
    numbered_entries = []
    for entry in raw_toc.tracks:
        if entry.track_number == LEADOUT_TRACK_NUMBER:
            leadout_entry = entry
        elif 1 <= entry.track_number <= 99:
            numbered_entries.append(entry)

    if leadout_entry is None:
        raise ValueError("RawToc is missing Lead-Out track (0xAA)")
    if not numbered_entries:
        raise ValueError("RawToc contains no numbered tracks (1..99)")

    numbered_entries.sort(key=lambda t: t.track_number)
    raw_leadout_frame = msf_to_mb_frame(
        leadout_entry.minutes, leadout_entry.seconds, leadout_entry.frames
    )

    # Classify audio vs data tracks using Q-channel Control bit 2 (0x04)
    flags = [bool(t.control & 0x04) for t in numbered_entries]
    audio_count = sum(1 for is_data in flags if not is_data)
    data_count = sum(1 for is_data in flags if is_data)

    if audio_count == 0:
        disc_type: DiscType = "data_disc_only"
    elif data_count == 0:
        disc_type = "audio_cd"
    else:
        # Check if all data tracks are strictly trailing after audio tracks (CD-Extra)
        first_data_idx = flags.index(True)
        if first_data_idx > 0 and all(flags[first_data_idx:]):
            disc_type = "enhanced_cd"
        else:
            disc_type = "mixed_mode_cd"

    # Compute start frames for all numbered tracks
    start_frames = [
        msf_to_mb_frame(t.minutes, t.seconds, t.frames) for t in numbered_entries
    ]

    # Resolve Session 1 Lead-Out if this is a multi-session CD-Extra
    session1_leadout_frame: int | None = None
    first_trailing_data_idx: int | None = None
    if disc_type == "enhanced_cd":
        first_trailing_data_idx = flags.index(True)
        session1_leadout_frame = _resolve_session1_leadout_frame(
            full_toc=full_toc,
            first_trailing_data_frame=start_frames[first_trailing_data_idx],
        )

    # Build TocTrackInfo objects with exact end boundaries
    tracks: list[TocTrackInfo] = []
    for idx, entry in enumerate(numbered_entries):
        is_data = flags[idx]
        start_frame = start_frames[idx]

        if (
            disc_type == "enhanced_cd"
            and first_trailing_data_idx is not None
            and idx == first_trailing_data_idx - 1
            and session1_leadout_frame is not None
        ):
            # Bound last audio track to Session 1 Lead-Out
            end_frame = session1_leadout_frame
        elif idx + 1 < len(numbered_entries):
            end_frame = start_frames[idx + 1]
        else:
            end_frame = raw_leadout_frame

        start_lba = mb_frame_to_lba(start_frame)
        end_lba = mb_frame_to_lba(end_frame)
        length_sectors = max(0, end_lba - start_lba)
        duration_seconds = length_sectors / float(FRAMES_PER_SECOND)

        tracks.append(
            TocTrackInfo(
                number=entry.track_number,
                is_data=is_data,
                control=entry.control,
                adr=entry.adr,
                start_frame=start_frame,
                end_frame=end_frame,
                start_lba=start_lba,
                end_lba=end_lba,
                length_sectors=length_sectors,
                duration_seconds=duration_seconds,
            )
        )

    audio_tracks = tuple(t for t in tracks if not t.is_data)
    data_tracks = tuple(t for t in tracks if t.is_data)
    total_audio_seconds = sum(t.duration_seconds for t in audio_tracks)

    # Compute DiscID & fuzzy TOC string according to MusicBrainz / libdiscid rules
    if disc_type == "data_disc_only":
        effective_first = tracks[0].number
        effective_last = tracks[-1].number
        effective_leadout_frame = raw_leadout_frame
        discid = None
        toc_string = None
    elif disc_type == "enhanced_cd":
        assert session1_leadout_frame is not None
        effective_first = audio_tracks[0].number
        effective_last = audio_tracks[-1].number
        effective_leadout_frame = session1_leadout_frame
        offsets = [t.start_frame for t in audio_tracks]
        discid = compute_musicbrainz_discid(
            effective_first, effective_last, effective_leadout_frame, offsets
        )
        toc_string = build_fuzzy_toc_string(
            effective_first, effective_last, effective_leadout_frame, offsets
        )
    else:
        # audio_cd or mixed_mode_cd (single session: all tracks in session 1 included in DiscID)
        effective_first = tracks[0].number
        effective_last = tracks[-1].number
        effective_leadout_frame = raw_leadout_frame
        offsets = [t.start_frame for t in tracks]
        discid = compute_musicbrainz_discid(
            effective_first, effective_last, effective_leadout_frame, offsets
        )
        toc_string = build_fuzzy_toc_string(
            effective_first, effective_last, effective_leadout_frame, offsets
        )

    return DiscTocAnalysis(
        disc_type=disc_type,
        first_track=effective_first,
        last_track=effective_last,
        leadout_frame=effective_leadout_frame,
        leadout_lba=mb_frame_to_lba(effective_leadout_frame),
        tracks=tuple(tracks),
        audio_tracks=audio_tracks,
        data_tracks=data_tracks,
        discid=discid,
        toc_string=toc_string,
        total_audio_seconds=total_audio_seconds,
    )


# ---------------------------------------------------------------------------
# CD-Text Binary Pack Decoder (18-byte packs)
# ---------------------------------------------------------------------------


def _detect_cdtext_encoding(raw_packs: bytes, target_block: int) -> str:
    """Inspect 0x8F Size Information packs to determine character encoding."""
    pack_count = len(raw_packs) // CDTEXT_PACK_SIZE
    for i in range(pack_count):
        base = i * CDTEXT_PACK_SIZE
        pack_type = raw_packs[base]
        track_num = raw_packs[base + 1] & 0x7F
        block_num = (raw_packs[base + 3] >> 4) & 0x07
        if (
            pack_type == CDTEXT_PACK_SIZE_INFO
            and block_num == target_block
            and track_num == 0
        ):
            char_code = raw_packs[base + 4]
            if char_code == 0x00:
                return "iso-8859-1"
            if char_code == 0x01:
                return "ascii"
            if char_code == 0x80:
                return "shift_jis"
    return "iso-8859-1"


def decode_cdtext_packs(raw_packs: bytes, block: int = 0) -> CdTextInfo:
    """Decode raw CD-Text binary packs (18 bytes each) for a given language block.

    Supports pack types:
    - ``0x80``: Album title (track 0) and track titles (tracks 1..99)
    - ``0x81``: Album artist (track 0) and track artists (tracks 1..99)
    - ``0x87``: Genre code (2-byte big-endian) and optional genre description
    """
    if not raw_packs or len(raw_packs) < CDTEXT_PACK_SIZE:
        return CdTextInfo()

    encoding = _detect_cdtext_encoding(raw_packs, block)
    pack_count = len(raw_packs) // CDTEXT_PACK_SIZE

    # Buffers for text streams (0x80 titles, 0x81 performers)
    titles: dict[int, str] = {}
    artists: dict[int, str] = {}
    genre_bytes = bytearray()

    active_track: dict[int, int] = {}
    active_buf: dict[int, bytearray] = {
        CDTEXT_PACK_TITLE: bytearray(),
        CDTEXT_PACK_PERFORMER: bytearray(),
    }

    def _store_text(pack_type: int, track_num: int, raw_bytes: bytes) -> None:
        target = titles if pack_type == CDTEXT_PACK_TITLE else artists
        try:
            raw_text = raw_bytes.decode(encoding, errors="replace")
        except LookupError:
            raw_text = raw_bytes.decode("iso-8859-1", errors="replace")

        # MMC CD-Text shorthand: '\t' repeats previous track's value
        if raw_text == "\t" and track_num > 0 and (track_num - 1) in target:
            text = target[track_num - 1]
        else:
            text = raw_text.strip()
        if text:
            target[track_num] = text

    for i in range(pack_count):
        base = i * CDTEXT_PACK_SIZE
        pack_type = raw_packs[base]
        id2 = raw_packs[base + 1]
        id4 = raw_packs[base + 3]

        # Skip extension packs or non-matching language blocks
        if id2 & 0x80:
            continue
        pack_block = (id4 >> 4) & 0x07
        if pack_block != block:
            continue

        start_track = id2 & 0x7F
        dbcc = bool(id4 & 0x80)
        payload = raw_packs[base + 4 : base + 16]

        if pack_type == CDTEXT_PACK_GENRE:
            genre_bytes.extend(payload)
            continue

        if pack_type not in (CDTEXT_PACK_TITLE, CDTEXT_PACK_PERFORMER):
            continue

        buf = active_buf[pack_type]
        if not buf:
            active_track[pack_type] = start_track
        cur_track = active_track[pack_type]

        if dbcc:
            # Double-byte character mode: 2-byte units terminated by 0x00 0x00
            for pos in range(0, 12, 2):
                b0, b1 = payload[pos], payload[pos + 1]
                if b0 == 0 and b1 == 0:
                    if buf:
                        _store_text(pack_type, cur_track, bytes(buf))
                        buf.clear()
                    cur_track += 1
                    active_track[pack_type] = cur_track
                else:
                    buf.append(b0)
                    buf.append(b1)
        else:
            # Single-byte character mode: NUL-terminated strings
            for byte in payload:
                if byte == 0:
                    if buf:
                        _store_text(pack_type, cur_track, bytes(buf))
                        buf.clear()
                    cur_track += 1
                    active_track[pack_type] = cur_track
                else:
                    buf.append(byte)

    # Flush any trailing unterminated buffer
    for pack_type in (CDTEXT_PACK_TITLE, CDTEXT_PACK_PERFORMER):
        buf = active_buf[pack_type]
        if buf and pack_type in active_track:
            _store_text(pack_type, active_track[pack_type], bytes(buf))
            buf.clear()

    # Decode 0x87 Genre (2-byte big-endian code + optional NUL-terminated text)
    genre_code: int | None = None
    genre_str = ""
    if len(genre_bytes) >= 2:
        genre_code = (genre_bytes[0] << 8) | genre_bytes[1]
        desc_raw = bytes(genre_bytes[2:]).split(b"\x00", 1)[0]
        desc_text = desc_raw.decode(encoding, errors="replace").strip()
        if desc_text:
            genre_str = desc_text
        elif genre_code in CDTEXT_GENRE_CODES:
            genre_str = CDTEXT_GENRE_CODES[genre_code]

    album_title = titles.pop(0, "")
    album_artist = artists.pop(0, "")

    return CdTextInfo(
        album_title=album_title,
        album_artist=album_artist,
        genre=genre_str,
        genre_code=genre_code,
        track_titles=titles,
        track_artists=artists,
    )
