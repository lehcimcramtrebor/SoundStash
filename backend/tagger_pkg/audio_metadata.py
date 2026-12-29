"""Lecture des métadonnées audio (ffprobe + Kid3-CLI), lots Kid3 et échappement des commandes Kid3."""
import re
import struct
import subprocess
from pathlib import Path
from typing import Optional
from backend.config import FFPROBE_PATH, KID3_CLI_PATH
from backend.tagger_pkg.common import logger
from backend.tagger_pkg.text_utils import clean_artist_name, extract_4digit_year, extract_artist_and_title, is_empty_or_na, parse_track_filename


def get_audio_info_fast(filepath: Path | str) -> tuple[str, Optional[int], str]:
    """
    Extrait la durée ('M:SS' ou 'H:MM:SS'), le débit en kbps (int) et le format ('M4A', 'MP3', etc.).
    Lit l'en-tête MP4/M4A/AAC en Python pur (< 0.5ms) avec fallback ffprobe pour les autres formats.
    """
    p = Path(filepath)
    if not p.is_file():
        return "", None, ""
    
    ext = p.suffix.lower()
    fmt = ext.lstrip(".").upper() if ext else "AUDIO"
    sec: Optional[float] = None
    file_sz = 0
    try:
        file_sz = p.stat().st_size
    except Exception:
        pass

    if ext in {".m4a", ".mp4", ".aac"}:
        try:
            with open(p, "rb") as f:
                data = f.read(250000)
                idx = data.find(b"mvhd")
                if idx != -1:
                    version = data[idx + 4]
                    if version == 0:
                        timescale, duration = struct.unpack(">II", data[idx + 16 : idx + 24])
                        if timescale > 0:
                            sec = duration / timescale
                    elif version == 1:
                        timescale = struct.unpack(">I", data[idx + 24 : idx + 28])[0]
                        duration = struct.unpack(">Q", data[idx + 28 : idx + 36])[0]
                        if timescale > 0:
                            sec = duration / timescale
        except Exception:
            pass

    # Repli via ffprobe pour les autres formats (MP3, FLAC, OGG, WAV, etc.) ou si non trouvé
    if sec is None and Path(FFPROBE_PATH).exists():
        try:
            res = subprocess.run(
                [str(FFPROBE_PATH), "-v", "error", "-show_entries", "format=duration,bit_rate", "-of", "default=noprint_wrappers=1:nokey=1", str(p.resolve())],
                capture_output=True,
                text=True,
                timeout=4
            )
            raw_lines = [l.strip() for l in res.stdout.strip().splitlines() if l.strip()]
            if raw_lines:
                try:
                    sec = float(raw_lines[0])
                except ValueError:
                    pass
                if len(raw_lines) > 1 and raw_lines[1].isdigit():
                    br = int(int(raw_lines[1]) / 1000)
                    if br > 0:
                        m, s = divmod(int(sec), 60)
                        dur_str = f"{m // 60}:{m % 60:02d}:{s:02d}" if m >= 60 else f"{m}:{s:02d}"
                        return dur_str, br, fmt
        except Exception:
            pass

    dur_str = ""
    bitrate_kbps = None
    if sec is not None and sec > 0:
        m, s = divmod(int(sec), 60)
        dur_str = f"{m // 60}:{m % 60:02d}:{s:02d}" if m >= 60 else f"{m}:{s:02d}"
        if file_sz > 0:
            bitrate_kbps = int(round((file_sz * 8) / (sec * 1000)))

    return dur_str, bitrate_kbps, fmt


def get_audio_duration_fast(filepath: Path | str) -> str:
    """Extrait la durée d'un fichier audio en format 'M:SS' ou 'H:MM:SS'."""
    dur, _, _ = get_audio_info_fast(filepath)
    return dur


KID3_FIELD_MAP = {
    'titre': 'title', 'title': 'title',
    'artiste': 'artist', 'artist': 'artist',
    'album': 'album',
    'artiste de l\'album': 'album_artist', 'artiste de l’album': 'album_artist', 'album artist': 'album_artist',
    'numéro de piste': 'track_number', 'numero de piste': 'track_number', 'track number': 'track_number', 'track': 'track_number',
    'numéro de disque': 'disc_number', 'numero de disque': 'disc_number', 'disc number': 'disc_number', 'discnumber': 'disc_number', 'disc': 'disc_number', 'disque': 'disc_number', 'tpos': 'disc_number',
    'genre': 'genre',
    'date': 'year', 'année': 'year', 'annee': 'year', 'year': 'year',
    'commentaire': 'comment', 'comment': 'comment'
}


def _finalize_track_metadata(file_path: Path, raw_fields: dict) -> dict:
    """Normalise et nettoie les métadonnées brutes extraites d'un fichier audio."""
    num, fallback_title = parse_track_filename(file_path.name)
    title = raw_fields.get("title", "")
    if is_empty_or_na(title):
        title = fallback_title

    track_number = raw_fields.get("track_number", "")
    if not track_number and num:
        track_number = str(num)

    # Découpage intelligent Artiste / Titre si l'artiste est NA ou si le titre contient 'Artiste - Titre'
    cur_artist = "" if is_empty_or_na(raw_fields.get("artist")) else clean_artist_name(raw_fields.get("artist", ""))
    art, tit = extract_artist_and_title(title, existing_artist=cur_artist)
    artist = clean_artist_name(art)
    title = tit

    raw_album = raw_fields.get("album", "")
    album = raw_album
    if is_empty_or_na(album) or album in {"Extrait Vidéo", "Extrait Video"}:
        album = "Singles & Rips"

    album_artist = raw_fields.get("album_artist", "")
    if is_empty_or_na(album_artist):
        album_artist = artist
    else:
        album_artist = clean_artist_name(album_artist)

    year = raw_fields.get("year", "")
    if year:
        year = extract_4digit_year(year)

    from backend.library_indexer import _infer_disc_from_dir_name, _parse_disc_pair
    d_num, d_tot = _parse_disc_pair(raw_fields.get("disc_number"))
    if d_num is None:
        d_num = _infer_disc_from_dir_name(file_path.parent.name)
    disc_number = max(1, int(d_num)) if d_num is not None else 1
    disc_total = max(disc_number, int(d_tot)) if d_tot is not None else 1

    is_vid = file_path.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov"}

    dur_str, bitrate_val, fmt_val = get_audio_info_fast(file_path)

    return {
        "filename": file_path.name,
        "filepath": str(file_path.resolve()),
        "is_video": is_vid,
        "type": "video" if is_vid else "audio",
        "title": title,
        "artist": artist,
        "album": album,
        "raw_album": raw_album,
        "album_artist": album_artist,
        "year": year or "",
        "track_number": str(track_number) if track_number else "",
        "disc_number": disc_number,
        "disc_total": disc_total,
        "genre": raw_fields.get("genre", ""),
        "comment": raw_fields.get("comment", ""),
        "duration": dur_str,
        "bitrate": bitrate_val,
        "format": fmt_val
    }


def get_track_metadata(file_path: Path) -> dict:
    """Récupère les métadonnées d'un fichier audio via kid3-cli en parsant 'get all'."""
    if not file_path.exists():
        return {
            "filename": file_path.name,
            "filepath": str(file_path.resolve()),
            "title": "", "artist": "", "album": "", "raw_album": "",
            "album_artist": "", "year": "", "track_number": "",
            "genre": "", "comment": "", "duration": "", "bitrate": None, "format": ""
        }

    raw_fields = {}
    try:
        res = subprocess.run(
            [KID3_CLI_PATH, "-c", "get all", str(file_path.resolve())],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30
        )
        for line in res.stdout.splitlines():
            m = re.match(r'^\s{2}(.+?)\s{2,}(.+)$', line)
            if m:
                key = m.group(1).strip().lower()
                val = m.group(2).strip()
                if key in KID3_FIELD_MAP:
                    dest_field = KID3_FIELD_MAP[key]
                    raw_fields[dest_field] = val
    except subprocess.TimeoutExpired:
        logger.warning(f"Timeout (30s) pour kid3-cli get_all sur {file_path.name}")
    except Exception as e:
        logger.error(f"kid3-cli get_all sur {file_path.name}: {e}")

    return _finalize_track_metadata(file_path, raw_fields)


def parse_kid3_batch_stdout(stdout: str) -> dict[str, dict]:
    """Parse la sortie de kid3-cli issue d'une session batch multi-fichiers avec select."""
    results = {}
    current_name = None
    current_fields = {}

    for line in stdout.splitlines():
        m_name = re.match(r'^\s*Nom\s*:\s*(.+)$', line, re.IGNORECASE)
        if m_name:
            if current_name:
                results[current_name] = current_fields
            current_name = m_name.group(1).strip()
            current_fields = {}
            continue

        m_field = re.match(r'^\s{2}(.+?)\s{2,}(.+)$', line)
        if m_field and current_name is not None:
            key = m_field.group(1).strip().lower()
            val = m_field.group(2).strip()
            if key in KID3_FIELD_MAP:
                dest = KID3_FIELD_MAP[key]
                current_fields[dest] = val

    if current_name:
        results[current_name] = current_fields

    return results


def get_album_tracks_metadata_batch(audio_files: list[Path]) -> list[dict]:
    """
    Récupère les métadonnées de plusieurs fichiers audio en une seule session batch kid3-cli via stdin.
    Accélération spectaculaire (de ~8s à ~180ms pour 60 fichiers) par rapport à des appels individuels.
    Repli automatique par fichier en cas d'omission.
    """
    if not audio_files:
        return []
    if len(audio_files) == 1:
        return [get_track_metadata(audio_files[0])]

    # Regroupement par dossier parent (gère les albums multi-CDs avec sous-dossiers CD 1, CD 2...)
    by_parent: dict[Path, list[Path]] = {}
    for f in audio_files:
        by_parent.setdefault(f.parent, []).append(f)

    all_parsed: dict[str, dict] = {}
    try:
        for parent_dir, files in by_parent.items():
            cmds = [f'cd "{parent_dir.resolve()}"']
            for f in files:
                cmds.append('select none')
                cmds.append(f'select "{f.name}"')
                cmds.append('get all')
            cmds.append('exit')
            input_text = '\n'.join(cmds) + '\n'

            res = subprocess.run(
                [KID3_CLI_PATH],
                input=input_text,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30
            )
            parsed = parse_kid3_batch_stdout(res.stdout)
            for fn, fields in parsed.items():
                all_parsed[str((parent_dir / fn).resolve()).lower()] = fields
    except Exception as e:
        logger.warning(f"Erreur session batch kid3-cli ({e}), repli séquentiel...")
        return [get_track_metadata(f) for f in audio_files]

    tracks = []
    for f in audio_files:
        key = str(f.resolve()).lower()
        if key in all_parsed:
            tracks.append(_finalize_track_metadata(f, all_parsed[key]))
        else:
            # Repli individuel garanti si le fichier n'a pas été capturé dans le flux batch
            tracks.append(get_track_metadata(f))

    return tracks


def _kid3_escape(value: str) -> str:
    """Échappe les guillemets pour les commandes Kid3."""
    return str(value).replace('"', '\\"')
