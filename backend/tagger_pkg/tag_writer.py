"""Écriture des tags (Kid3) sur un album entier : tags génériques et genre."""
import json
import os
import subprocess
from pathlib import Path
from typing import Optional
from backend.config import KID3_CLI_PATH
from backend.library_indexer import library_indexer
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.fs_utils import check_writable_media_files
from backend.tagger_pkg.text_utils import extract_4digit_year
from backend.tagger_pkg.audio_metadata import _kid3_escape
from backend.tagger_pkg.album_info import invalidate_album_cache


def apply_tags_to_album(
    album_dir: Path | str,
    artist: Optional[str] = None,
    genre: Optional[str] = None,
    year: Optional[str] = None
) -> dict:
    """
    Applique les tags (artiste, genre, année) à tous les fichiers audio d'un album ou d'une playlist via kid3-cli
    sans toucher aux titres ni aux structures de fichiers.
    """
    if not album_dir or not str(album_dir).strip():
        return {"success": False, "message": "Chemin d'album invalide."}
    p = Path(album_dir)
    if not p.exists() or not p.is_dir():
        return {"success": False, "message": "Dossier d'album introuvable."}

    clean_art = str(artist).strip() if artist else None
    clean_g = str(genre).strip() if genre else None
    clean_y = extract_4digit_year(str(year).strip()) if year else None

    if not clean_art and not clean_g and not clean_y:
        return {"success": False, "message": "Aucun tag (artiste, genre ou année) spécifié."}

    audio_files = []
    for root, _, files in os.walk(p):
        for f in files:
            if Path(f).suffix.lower() in AUDIO_EXTENSIONS:
                audio_files.append(Path(root) / f)

    if not audio_files:
        return {"success": False, "message": "Aucun fichier audio trouvé dans cet album."}

    locked_files = check_writable_media_files(audio_files)
    if locked_files:
        logger.warning(
            f"FILE_LOCKED lors de apply_tags_to_album sur '{p}' : {locked_files}"
        )
        return {
            "success": False,
            "error_code": "FILE_LOCKED",
            "locked": True,
            "locked_files": locked_files,
            "message": (
                f"Impossible d'enregistrer les tags : le fichier « {locked_files[0]} » est temporairement "
                "verrouillé par la pré-écoute ou une autre application."
            ),
        }

    try:
        commands = []
        last_dir = None
        for af in audio_files:
            af_dir = af.parent.resolve()
            if af_dir != last_dir:
                commands.append(f"cd \"{af_dir}\"")
                last_dir = af_dir
            commands.append(f"select \"{af.name}\"")
            if clean_g:
                escaped_g = _kid3_escape(clean_g)
                commands.append(f"set genre \"{escaped_g}\"")
            if clean_y:
                escaped_y = _kid3_escape(clean_y)
                commands.append(f"set year \"{escaped_y}\"")
                commands.append(f"set date \"{escaped_y}\"")
            if clean_art:
                escaped_art = _kid3_escape(clean_art)
                commands.append(f"set artist \"{escaped_art}\"")
                commands.append(f"set 'album artist' \"{escaped_art}\"")
            commands.append("save")
        commands.append("exit")
        input_text = "\n".join(commands) + "\n"

        proc = subprocess.run(
            [KID3_CLI_PATH],
            input=input_text,
            cwd=str(p),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60
        )
        if proc.returncode != 0:
            logger.warning(f"kid3-cli set tags warning on {p.name}: {proc.stderr}")
    except Exception as e:
        logger.error(f"Erreur kid3-cli lors de l'application des tags sur {p.name} : {e}")
        return {"success": False, "message": str(e)}

    # Mettre à jour .album_meta.json si présent pour garder la cohérence complète
    meta_json = p / ".album_meta.json"
    if meta_json.is_file():
        try:
            with open(meta_json, "r", encoding="utf-8") as mf:
                md = json.load(mf)
            if clean_art:
                md["artist"] = clean_art
                md["album_artist"] = clean_art
            if clean_g:
                md["genre"] = clean_g
            if clean_y:
                md["year"] = clean_y
            with open(meta_json, "w", encoding="utf-8") as mf:
                json.dump(md, mf, indent=2, ensure_ascii=False)
        except Exception as e:
            logger.warning(f"Impossible de mettre à jour .album_meta.json dans {p.name}: {e}")

    invalidate_album_cache(p)
    if hasattr(library_indexer, "update_album_tags"):
        library_indexer.update_album_tags(p, artist=clean_art, genre=clean_g, year=clean_y)
    elif clean_g and hasattr(library_indexer, "update_album_genre"):
        library_indexer.update_album_genre(p, clean_g)

    return {
        "success": True,
        "album_dir": str(p),
        "artist": clean_art,
        "genre": clean_g,
        "year": clean_y,
        "tracks_updated": len(audio_files)
    }


def apply_genre_to_album(album_dir: Path | str, genre: str) -> dict:
    """
    Rétro-compatibilité : applique le tag de genre à tous les fichiers audio d'un album.
    """
    return apply_tags_to_album(album_dir, genre=genre)
