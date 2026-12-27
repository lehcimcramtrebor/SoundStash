"""
Service de lecture des paroles locales 100 % hors-ligne pour SoundStash v8.0.

Priorité de résolution pour une piste locale :
1. Fichier sidecar `.lrc` portant le même nom de base dans le même dossier
   (multi-encodages utf-8-sig / utf-8 / cp1252 / latin-1, taille plafonnée à 512 Ko).
2. Tags embarqués via `mutagen` (avec repli binaire stdlib si mutagen absent) :
   - MP3 / ID3 : `SYLT` (synchronisé) puis `USLT` (texte ou LRC embarqué)
   - FLAC / OGG / Opus : `LYRICS` / `UNSYNCEDLYRICS`
   - MP4 / M4A : atome `©lyr`
"""

from __future__ import annotations

import re
import struct
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from backend.logger import get_logger

logger = get_logger(__name__)

MAX_LRC_BYTES = 512 * 1024  # 512 Ko max pour éviter tout abus mémoire
LRC_ENCODINGS = ("utf-8-sig", "utf-8", "cp1252", "latin-1")

_TIMESTAMP_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_OFFSET_RE = re.compile(r"^\s*\[offset\s*:\s*([+-]?\d+)\s*\]\s*$", re.IGNORECASE)
_META_TAG_RE = re.compile(
    r"^\s*\[(?:ar|ti|al|au|by|length|re|ve|id|offset)\s*:[^\]]*\]\s*$",
    re.IGNORECASE,
)


def _empty_lyrics_response() -> Dict[str, Any]:
    return {
        "found": False,
        "synced": False,
        "source": "none",
        "lines": [],
        "plain_text": "",
    }


def _decode_bytes_safe(raw: bytes) -> str:
    for enc in LRC_ENCODINGS:
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1", errors="replace")


def _parse_timestamp_seconds(minutes_s: str, seconds_s: str, frac_s: Optional[str]) -> float:
    minutes = int(minutes_s)
    seconds = int(seconds_s)
    frac = 0.0
    if frac_s:
        if len(frac_s) == 1:
            frac = int(frac_s) / 10.0
        elif len(frac_s) == 2:
            frac = int(frac_s) / 100.0
        else:
            frac = int(frac_s[:3]) / 1000.0
    return minutes * 60.0 + seconds + frac


def parse_lrc(text: str) -> Dict[str, Any]:
    """
    Parse un texte au format LRC :
    - Supporte [mm:ss.xx], [mm:ss.xxx] et [mm:ss].
    - Supporte plusieurs timestamps par ligne ([00:12.00][01:24.50]Refrain).
    - Applique [offset:±ms] sans jamais descendre sous 0.0 s.
    - Ignore proprement les en-têtes de métadonnées ([ar:], [ti:], [al:], [by:], [length:]...).
    """
    if not text or not isinstance(text, str):
        return {"synced": False, "lines": [], "plain_text": ""}

    offset_sec = 0.0
    raw_lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    # Passe 1 : détecter [offset:±ms]
    for line in raw_lines:
        m_off = _OFFSET_RE.match(line)
        if m_off:
            try:
                offset_sec = int(m_off.group(1)) / 1000.0
            except ValueError:
                pass

    # Passe 2 : extraire les lignes synchronisées ou le texte brut
    timed_entries: List[Tuple[float, int, str]] = []
    plain_fallback_lines: List[str] = []

    for seq_idx, raw_line in enumerate(raw_lines):
        stripped = raw_line.strip()
        if not stripped:
            continue
        if _META_TAG_RE.match(stripped):
            continue

        matches = list(_TIMESTAMP_RE.finditer(raw_line))
        if matches:
            lyric_text = _TIMESTAMP_RE.sub("", raw_line).strip()
            for m in matches:
                t_sec = _parse_timestamp_seconds(m.group(1), m.group(2), m.group(3))
                adjusted = max(0.0, round(t_sec + offset_sec, 3))
                timed_entries.append((adjusted, seq_idx, lyric_text))
        else:
            plain_fallback_lines.append(stripped)

    if timed_entries:
        timed_entries.sort(key=lambda item: (item[0], item[1]))
        lines = [{"time": t, "text": txt} for t, _, txt in timed_entries]
        non_empty_texts = [item["text"] for item in lines if item["text"]]
        return {
            "synced": True,
            "lines": lines,
            "plain_text": "\n".join(non_empty_texts),
        }

    plain_text = "\n".join(plain_fallback_lines).strip()
    return {
        "synced": False,
        "lines": [],
        "plain_text": plain_text,
    }


def _find_sidecar_lrc(audio_path: Path) -> Optional[Path]:
    """Recherche un fichier `.lrc` portant le même nom de base dans le même dossier."""
    direct = audio_path.with_suffix(".lrc")
    if direct.is_file():
        return direct
    parent = audio_path.parent
    if not parent.is_dir():
        return None
    target_stem = audio_path.stem.lower()
    try:
        for child in parent.iterdir():
            if child.is_file() and child.suffix.lower() == ".lrc" and child.stem.lower() == target_stem:
                return child
    except OSError:
        return None
    return None


def _read_sidecar_lrc(lrc_path: Path) -> Optional[Dict[str, Any]]:
    try:
        size = lrc_path.stat().st_size
        if size <= 0:
            return None
        with open(lrc_path, "rb") as f:
            raw = f.read(MAX_LRC_BYTES)
        text = _decode_bytes_safe(raw)
        parsed = parse_lrc(text)
        if parsed["synced"] and parsed["lines"]:
            return {
                "found": True,
                "synced": True,
                "source": "lrc_file",
                "lines": parsed["lines"],
                "plain_text": parsed["plain_text"],
            }
        if parsed["plain_text"]:
            return {
                "found": True,
                "synced": False,
                "source": "lrc_file",
                "lines": [],
                "plain_text": parsed["plain_text"],
            }
    except Exception as exc:
        logger.debug(f"[Lyrics] Impossible de lire le sidecar LRC {lrc_path.name}: {exc}")
    return None


def _build_from_text_tag(text: str, source: str) -> Optional[Dict[str, Any]]:
    if not text or not str(text).strip():
        return None
    cleaned = str(text).replace("\x00", "").strip()
    if not cleaned:
        return None
    parsed = parse_lrc(cleaned)
    if parsed["synced"] and parsed["lines"]:
        return {
            "found": True,
            "synced": True,
            "source": source,
            "lines": parsed["lines"],
            "plain_text": parsed["plain_text"],
        }
    return {
        "found": True,
        "synced": False,
        "source": source,
        "lines": [],
        "plain_text": parsed["plain_text"] or cleaned,
    }


def _extract_embedded_via_mutagen(audio_path: Path) -> Optional[Dict[str, Any]]:
    """Extrait les paroles embarquées via mutagen (ID3 SYLT/USLT, FLAC/OGG/Opus, MP4 ©lyr)."""
    try:
        import mutagen  # type: ignore
    except ImportError:
        return None

    try:
        audio = mutagen.File(str(audio_path))
    except Exception as exc:
        logger.debug(f"[Lyrics] Mutagen illisible pour {audio_path.name}: {exc}")
        return None

    if audio is None or getattr(audio, "tags", None) is None:
        return None

    tags = audio.tags

    # 1. MP3 / ID3 : SYLT prioritaire puis USLT
    try:
        sylt_frames = tags.getall("SYLT") if hasattr(tags, "getall") else []
        for frame in sylt_frames:
            raw_entries = getattr(frame, "text", None) or []
            fmt = getattr(frame, "format", 2)  # 2 = ms (standard ID3v2)
            lines: List[Dict[str, Any]] = []
            for entry in raw_entries:
                if not isinstance(entry, (tuple, list)) or len(entry) < 2:
                    continue
                txt, ts = entry[0], entry[1]
                txt_str = str(txt or "").strip()
                try:
                    ts_num = float(ts)
                except (ValueError, TypeError):
                    continue
                t_sec = round(max(0.0, ts_num / 1000.0 if fmt == 2 else ts_num), 3)
                lines.append({"time": t_sec, "text": txt_str})
            if lines:
                lines.sort(key=lambda x: x["time"])
                plain = "\n".join(x["text"] for x in lines if x["text"])
                return {
                    "found": True,
                    "synced": True,
                    "source": "embedded_sylt",
                    "lines": lines,
                    "plain_text": plain,
                }

        uslt_frames = tags.getall("USLT") if hasattr(tags, "getall") else []
        for frame in uslt_frames:
            res = _build_from_text_tag(getattr(frame, "text", ""), "embedded_uslt")
            if res:
                return res
    except Exception:
        pass

    # 2. MP4 / M4A : atome ©lyr
    try:
        if "\xa9lyr" in tags:
            val = tags["\xa9lyr"]
            text = "\n".join(str(x) for x in val) if isinstance(val, (list, tuple)) else str(val)
            res = _build_from_text_tag(text, "embedded_tag")
            if res:
                return res
    except Exception:
        pass

    # 3. FLAC / OGG / Opus (Vorbis Comments) : LYRICS / UNSYNCEDLYRICS
    try:
        for key in list(tags.keys()):
            k_low = str(key).strip().lower()
            if k_low in ("lyrics", "unsyncedlyrics", "unsynced lyrics"):
                val = tags[key]
                text = "\n".join(str(x) for x in val) if isinstance(val, (list, tuple)) else str(val)
                res = _build_from_text_tag(text, "embedded_tag")
                if res:
                    return res
    except Exception:
        pass

    return None


def _decode_id3_text_bytes(encoding_byte: int, payload: bytes) -> str:
    if encoding_byte == 0:
        return payload.decode("latin-1", errors="replace")
    if encoding_byte == 1:
        return payload.decode("utf-16", errors="replace")
    if encoding_byte == 2:
        return payload.decode("utf-16-be", errors="replace")
    return payload.decode("utf-8", errors="replace")


def _extract_embedded_fallback_stdlib(audio_path: Path) -> Optional[Dict[str, Any]]:
    """
    Repli léger 100 % bibliothèque standard pour lire les tags de paroles
    (ID3v2 USLT, FLAC Vorbis LYRICS/UNSYNCEDLYRICS, MP4 ©lyr) si mutagen est absent.
    """
    ext = audio_path.suffix.lower()
    try:
        with open(audio_path, "rb") as f:
            head = f.read(16)
            f.seek(0)

            # ID3v2 (MP3)
            if head.startswith(b"ID3") and len(head) >= 10:
                ver_major = head[3]
                tag_size = (
                    ((head[6] & 0x7F) << 21)
                    | ((head[7] & 0x7F) << 14)
                    | ((head[8] & 0x7F) << 7)
                    | (head[9] & 0x7F)
                )
                blob = f.read(min(tag_size + 10, 2 * 1024 * 1024))
                pos = 10
                while pos + 10 <= len(blob):
                    frame_id = blob[pos : pos + 4]
                    if frame_id == b"\x00\x00\x00\x00":
                        break
                    if ver_major == 4:
                        fsize = (
                            ((blob[pos + 4] & 0x7F) << 21)
                            | ((blob[pos + 5] & 0x7F) << 14)
                            | ((blob[pos + 6] & 0x7F) << 7)
                            | (blob[pos + 7] & 0x7F)
                        )
                    else:
                        fsize = struct.unpack(">I", blob[pos + 4 : pos + 8])[0]
                    if fsize <= 0 or pos + 10 + fsize > len(blob):
                        break
                    fdata = blob[pos + 10 : pos + 10 + fsize]
                    pos += 10 + fsize

                    if frame_id == b"USLT" and len(fdata) > 5:
                        enc = fdata[0]
                        rest = fdata[4:]  # skip lang (3 bytes)
                        sep = b"\x00\x00" if enc in (1, 2) else b"\x00"
                        idx = rest.find(sep)
                        lyrics_bytes = rest[idx + len(sep) :] if idx != -1 else rest
                        res = _build_from_text_tag(_decode_id3_text_bytes(enc, lyrics_bytes), "embedded_uslt")
                        if res:
                            return res

            # FLAC Vorbis Comments
            elif head.startswith(b"fLaC"):
                f.seek(4)
                while True:
                    hdr = f.read(4)
                    if len(hdr) < 4:
                        break
                    is_last = bool(hdr[0] & 0x80)
                    btype = hdr[0] & 0x7F
                    blen = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]
                    if btype == 4 and blen <= 2 * 1024 * 1024:
                        vdata = f.read(blen)
                        if len(vdata) >= 8:
                            vlen = struct.unpack("<I", vdata[0:4])[0]
                            off = 4 + vlen
                            if off + 4 <= len(vdata):
                                count = struct.unpack("<I", vdata[off : off + 4])[0]
                                off += 4
                                for _ in range(count):
                                    if off + 4 > len(vdata):
                                        break
                                    clen = struct.unpack("<I", vdata[off : off + 4])[0]
                                    off += 4
                                    comment = vdata[off : off + clen].decode("utf-8", errors="replace")
                                    off += clen
                                    if "=" in comment:
                                        k, v = comment.split("=", 1)
                                        if k.strip().lower() in ("lyrics", "unsyncedlyrics", "unsynced lyrics"):
                                            res = _build_from_text_tag(v, "embedded_tag")
                                            if res:
                                                return res
                        break
                    else:
                        f.seek(blen, 1)
                    if is_last:
                        break

            # MP4 / M4A : recherche de l'atome ©lyr
            elif ext in (".m4a", ".mp4", ".m4b", ".aac") or b"ftyp" in head:
                blob = f.read(min(audio_path.stat().st_size, 2 * 1024 * 1024))
                marker = b"\xa9lyr"
                idx = blob.find(marker)
                if idx != -1:
                    data_idx = blob.find(b"data", idx, idx + 128)
                    if data_idx != -1 and data_idx >= 4:
                        dsize = struct.unpack(">I", blob[data_idx - 4 : data_idx])[0]
                        if dsize > 16 and data_idx - 4 + dsize <= len(blob):
                            raw_txt = blob[data_idx + 12 : data_idx - 4 + dsize]
                            res = _build_from_text_tag(raw_txt.decode("utf-8", errors="replace"), "embedded_tag")
                            if res:
                                return res
    except Exception as exc:
        logger.debug(f"[Lyrics] Repli binaire ignoré pour {audio_path.name}: {exc}")
    return None


def get_track_lyrics(filepath: Path | str) -> Dict[str, Any]:
    """
    Résout les paroles locales d'une piste audio :
    1. Sidecar `.lrc` dans le même dossier (prioritaire).
    2. Tags embarqués via `mutagen` (SYLT -> USLT -> ©lyr -> LYRICS/UNSYNCEDLYRICS),
       avec repli stdlib si `mutagen` n'est pas disponible.
    """
    if not filepath:
        return _empty_lyrics_response()

    p = Path(filepath)
    if not p.is_file():
        return _empty_lyrics_response()

    # 1. Priorité au fichier sidecar .lrc
    lrc_file = _find_sidecar_lrc(p)
    if lrc_file is not None:
        sidecar_res = _read_sidecar_lrc(lrc_file)
        if sidecar_res is not None:
            return sidecar_res

    # 2. Tags embarqués via mutagen
    mutagen_res = _extract_embedded_via_mutagen(p)
    if mutagen_res is not None:
        return mutagen_res

    # 3. Repli stdlib si mutagen absent ou non pris en charge
    stdlib_res = _extract_embedded_fallback_stdlib(p)
    if stdlib_res is not None:
        return stdlib_res

    return _empty_lyrics_response()
