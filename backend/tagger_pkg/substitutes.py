"""Pistes manquantes : détails MusicBrainz, substituts en attente et intégration de piste de remplacement."""
import json
import re
import subprocess
import time
from pathlib import Path
from typing import Optional
from backend.config import FFMPEG_PATH, KID3_CLI_PATH, YT_DLP_PATH, config, get_effective_cookies_file
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.text_utils import clean_track_title, extract_core_album_title
from backend.tagger_pkg.musicbrainz import fetch_musicbrainz_release_tracks_sync
from backend.tagger_pkg.audio_metadata import _kid3_escape
from backend.tagger_pkg.album_info import get_album_info, invalidate_album_cache


def get_missing_tracks_details(album_dir: Path) -> dict:
    """
    Inspecte un dossier d'album incomplet, identifie les pistes manquantes,
    et tente de résoudre leurs titres/artistes attendus via MusicBrainz
    pour pré-remplir la recherche de substituts.
    """
    if not album_dir.exists() or not album_dir.is_dir():
        return {"success": False, "message": f"Dossier {album_dir} introuvable", "missing_tracks": []}

    info = get_album_info(album_dir)
    missing = info.get("missing_tracks", [])
    max_track = info.get("max_track", len(info.get("tracks", [])))
    album_name = info.get("album_name", "")
    album_artist = info.get("album_artist", "")
    cover_art = info.get("cover_art")

    # Vérifier si des métadonnées locales d'album existent (.album_meta.json)
    local_meta_tracks = {}
    meta_file = album_dir / ".album_meta.json"
    if meta_file.exists():
        try:
            with open(meta_file, "r", encoding="utf-8") as mf:
                local_meta = json.load(mf)
                for tr in local_meta.get("tracks", []):
                    tn = tr.get("track_number")
                    if tn:
                        local_meta_tracks[tn] = tr
        except Exception as e:
            logger.warning(f"Lecture .album_meta.json: {e}")

    # Vérifier si des substituts en attente sont déjà mémorisés (.reconstitute_pending.json)
    pending_substitutes = {}
    pending_file = album_dir / ".reconstitute_pending.json"
    if pending_file.exists():
        try:
            with open(pending_file, "r", encoding="utf-8") as pf:
                pending_substitutes = json.load(pf)
        except Exception as e:
            logger.warning(f"Lecture .reconstitute_pending.json: {e}")

    mb_tracks = fetch_musicbrainz_release_tracks_sync(album_name, album_artist, expected_track_count=max_track)

    core_album, is_ost = extract_core_album_title(album_name)
    clean_album = core_album if core_album else album_name
    is_va = album_artist.lower() in {"various artists", "various", "artiste inconnu", "divers artistes", "soundtrack", "ost"}

    missing_details = []
    for num in missing:
        mb_info = mb_tracks.get(num) if mb_tracks else None
        local_tr = local_meta_tracks.get(num)

        exp_title = (mb_info.get("title") if mb_info else None) or (local_tr.get("title") if local_tr else None) or f"Piste {num:02d}"
        exp_artist = (mb_info.get("artist") if mb_info else None) or (local_tr.get("artist") if local_tr else None) or (clean_album if is_va else album_artist)
        exp_duration = (mb_info.get("duration") if mb_info else None) or (local_tr.get("duration") if local_tr else None) or ""

        # Élaboration intelligente et chirurgicale de la requête de recherche YouTube
        if exp_title and not exp_title.startswith("Piste "):
            # Si nous avons le vrai titre identifié (ex: Gypsy Soul)
            if exp_artist and exp_artist.lower() not in {"various artists", "various", "artiste inconnu", "divers artistes"}:
                query = f"{exp_artist} {exp_title}".strip()
            else:
                query = f"{clean_album} {exp_title}".strip()
        else:
            # Si le titre n'est pas encore identifié
            if is_ost:
                query = f"{clean_album} soundtrack track {num}".strip()
            elif is_va:
                query = f"{clean_album} track {num}".strip()
            else:
                query = f"{album_artist} {clean_album} track {num}".strip()

        missing_details.append({
            "track_number": num,
            "expected_title": exp_title,
            "expected_artist": exp_artist,
            "expected_duration": exp_duration,
            "search_query": query
        })

    return {
        "success": True,
        "album_dir": str(album_dir.resolve()),
        "album_name": album_name,
        "album_artist": album_artist,
        "year": info.get("year", ""),
        "genre": info.get("genre", ""),
        "cover_art": cover_art,
        "total_tracks": max_track,
        "existing_count": len(info.get("tracks", [])),
        "missing_count": len(missing),
        "missing_tracks": missing_details,
        "pending_substitutes": pending_substitutes
    }


def save_pending_substitutes(album_dir: Path, substitutes: dict) -> dict:
    if not album_dir.exists() or not album_dir.is_dir():
        return {"success": False, "message": f"Dossier {album_dir} introuvable"}
    pending_file = album_dir / ".reconstitute_pending.json"
    try:
        with open(pending_file, "w", encoding="utf-8") as pf:
            json.dump(substitutes, pf, ensure_ascii=False, indent=2)
        invalidate_album_cache(album_dir)
        return {"success": True}
    except Exception as e:
        return {"success": False, "message": str(e)}


def clear_pending_substitutes(album_dir: Path) -> dict:
    pending_file = album_dir / ".reconstitute_pending.json"
    if pending_file.exists():
        try:
            pending_file.unlink()
        except Exception as e:
            logger.warning(f"Suppression .reconstitute_pending.json: {e}")
    invalidate_album_cache(album_dir)
    return {"success": True}


def integrate_substitute_track(
    album_dir: Path,
    track_number: int,
    total_tracks: int,
    video_id: str,
    title: str,
    artist: str,
    album_name: Optional[str] = None,
    album_artist: Optional[str] = None,
    year: Optional[str] = None,
    genre: Optional[str] = None
) -> dict:
    """
    Télécharge une piste de substitution individuelle via yt-dlp,
    lui applique la mention '[Piste substituée]' dans son tag de titre et nom de fichier,
    lui injecte les métadonnées globales de l'album cible via kid3-cli,
    et l'intègre au bon numéro de piste dans le dossier de l'album.
    """
    if not album_dir or not str(album_dir).strip():
        return {"success": False, "message": "Chemin d'album invalide ou vide"}

    p = Path(album_dir)
    if not p.exists() or not p.is_dir():
        return {"success": False, "message": f"Dossier {album_dir} introuvable"}
    album_dir = p

    info = get_album_info(album_dir)
    final_album = album_name or info.get("album_name") or "Album inconnu"
    final_album_artist = album_artist or info.get("album_artist") or "Various Artists"
    final_year = year or info.get("year") or ""
    final_genre = genre or info.get("genre") or ""

    clean_tit = clean_track_title(title)
    clean_tit = re.sub(r'\s*\[(Piste substituée|Substitut)\]\s*$', '', clean_tit, flags=re.IGNORECASE).strip()
    final_title = f"{clean_tit} [Piste substituée]"

    safe_title = re.sub(r'[\\/*?:"<>|]', "", final_title).strip()
    if not safe_title:
        safe_title = f"Piste {track_number:02d} [Piste substituée]"

    # Détection dynamique du format audio du reste de l'album pour cohérence parfaite
    existing_audio = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS and not f.name.startswith("__temp_sub")]
    if existing_audio:
        detected_ext = existing_audio[0].suffix.lstrip(".").lower()
    else:
        detected_ext = getattr(config, "default_format", "m4a").lower()

    fmt_map = {
        "m4a": "m4a",
        "mp3": "mp3",
        "flac": "flac",
        "opus": "opus",
        "ogg": "vorbis",
        "wav": "wav",
        "aac": "aac"
    }
    target_format = fmt_map.get(detected_ext, "m4a")
    effective_cookies = get_effective_cookies_file()

    raw_quality = (getattr(config, "default_quality", "auto") or "auto").lower()
    if target_format == "flac":
        eff_quality = "0"
    elif raw_quality in ["auto", "max", "best", ""]:
        if effective_cookies and getattr(config, "max_audio_quality_when_signed", True):
            eff_quality = "256K"
        else:
            eff_quality = "128K"
    elif "256" in raw_quality:
        eff_quality = "256K"
    elif "320" in raw_quality:
        eff_quality = "320K"
    else:
        eff_quality = "128K"

    # Pour AAC / M4A, prioriser le flux natif Premium 256k (itag 141 sans réencodage)
    if target_format in ["m4a", "aac"]:
        audio_format_selector = '141/ba[ext=m4a]/ba/b'
    else:
        audio_format_selector = 'ba/b'

    temp_stem = f"__temp_sub_{track_number}_{int(time.time())}"
    temp_tmpl = str(album_dir / f"{temp_stem}.%(ext)s")
    video_url = f"https://music.youtube.com/watch?v={video_id}"

    cmd_args = [
        YT_DLP_PATH,
        "-x",
        "-f", audio_format_selector,
        "--audio-format", target_format,
        "--audio-quality", eff_quality,
        "--windows-filenames",
        "--no-playlist",
        "--socket-timeout", "30",
        "--extractor-args", "youtube:player_client=android,web",
        "-o", temp_tmpl
    ]
    if Path(FFMPEG_PATH).exists():
        cmd_args += ["--ffmpeg-location", FFMPEG_PATH]
    if effective_cookies:
        cmd_args += ["--cookies", str(effective_cookies)]
    cmd_args.append(video_url)

    logger.info(f"Téléchargement du substitut #{track_number} ({video_id}) via yt-dlp...")
    def _cleanup_temp_sub():
        for leftover in album_dir.glob(f"{temp_stem}*"):
            try:
                leftover.unlink(missing_ok=True)
            except Exception:
                pass

    try:
        res = subprocess.run(cmd_args, capture_output=True, text=True, timeout=120)
        if res.returncode != 0:
            _cleanup_temp_sub()
            logger.error(f"yt-dlp error pour substitut #{track_number}: {res.stderr}")
            return {"success": False, "message": f"Erreur de téléchargement : {res.stderr[:200]}"}
    except Exception as e:
        _cleanup_temp_sub()
        logger.error(f"Exception lors du téléchargement du substitut #{track_number}: {e}")
        return {"success": False, "message": str(e)}

    downloaded_files = [f for f in album_dir.iterdir() if f.name.startswith(temp_stem) and f.suffix.lower() in AUDIO_EXTENSIONS]
    if not downloaded_files:
        return {"success": False, "message": "Fichier audio téléchargé introuvable après yt-dlp"}

    temp_audio = downloaded_files[0]
    ext = temp_audio.suffix
    dest_filename = f"{track_number:02d} {safe_title}{ext}"
    dest_path = album_dir / dest_filename

    tag_num_str = f"{track_number:02d}/{total_tracks:02d}"
    kid3_cmds = [
        KID3_CLI_PATH,
        "-c", f"select \"{temp_audio.name}\"",
        "-c", f"set title \"{_kid3_escape(final_title)}\"",
        "-c", f"set artist \"{_kid3_escape(artist)}\"",
        "-c", f"set album \"{_kid3_escape(final_album)}\"",
        "-c", f"set 'album artist' \"{_kid3_escape(final_album_artist)}\"",
        "-c", f"set 'track number' \"{tag_num_str}\"",
        "-c", f"set 'disc number' \"1/1\"",
        "-c", "set comment \"\""
    ]
    if final_year:
        kid3_cmds.extend(["-c", f"set year \"{_kid3_escape(final_year)}\""])
    if final_genre:
        kid3_cmds.extend(["-c", f"set genre \"{_kid3_escape(final_genre)}\""])

    target_cover = album_dir / "cover.jpg"
    if not target_cover.exists():
        target_cover = album_dir / "folder.jpg"
    if target_cover.exists():
        kid3_cmds.extend(["-c", f"set picture:\"{_kid3_escape(str(target_cover.resolve()))}\" \"\""])

    kid3_cmds.extend(["-c", "save"])

    try:
        subprocess.run(kid3_cmds, cwd=str(album_dir), capture_output=True, text=True, check=True, timeout=30)
    except Exception as e:
        logger.error(f"kid3-cli error on substitute track #{track_number}: {e}")

    if dest_path.exists() and dest_path.resolve() != temp_audio.resolve():
        try:
            dest_path.unlink()
        except Exception:
            pass
    try:
        temp_audio.rename(dest_path)
    except Exception as e:
        logger.error(f"Erreur renommage substitut {temp_audio.name} -> {dest_path.name}: {e}")
        dest_filename = temp_audio.name

    for img in album_dir.glob(f"{temp_stem}.*"):
        try:
            img.unlink()
        except Exception:
            pass

    invalidate_album_cache(album_dir)
    logger.info(f"Substitut #{track_number} intégré avec succès : {dest_filename}")
    return {
        "success": True,
        "track_number": track_number,
        "filename": dest_filename,
        "title": final_title,
        "artist": artist
    }
