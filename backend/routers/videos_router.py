from fastapi import APIRouter
from backend.logger import get_logger
import re
import subprocess
import time
from pathlib import Path
from fastapi import HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from backend.config import config, FFMPEG_PATH, KID3_CLI_PATH
from backend.tagger import clean_artist_name, invalidate_album_cache, sanitize_folder_name, _kid3_escape
from backend.library_indexer import library_indexer
from backend.video_indexer import video_indexer, generate_rip_audio_cover
from backend.video_categories import classify_video_category
from backend.video_sync import synchronize_videos, clean_video_title
from backend.schemas import ExtractAudioRequest
from backend.deps import _is_safe_audio_path

logger = get_logger(__name__)
router = APIRouter()


def send_video_range(file_path: Path, start: int, end: int, chunk_size: int = 1024 * 1024):
    with open(file_path, mode="rb") as file_like:
        file_like.seek(start)
        bytes_to_read = end - start + 1
        while bytes_to_read > 0:
            read_size = min(chunk_size, bytes_to_read)
            data = file_like.read(read_size)
            if not data:
                break
            bytes_to_read -= len(data)
            yield data


@router.get("/api/videos/catalog")
async def get_videos_catalog(force_refresh: bool = False):
    """Retourne le catalogue complet des clips et vidéos de la vidéothèque."""
    return video_indexer.scan_catalog(force_refresh=force_refresh)


def _resolve_video_file(path_str: str) -> Path:
    """Résout un chemin vidéo uniquement à l'intérieur des dossiers médias autorisés."""
    if not path_str or str(path_str).strip().lower() in ("undefined", "null", ""):
        return Path("__not_found__")
    clean_str = str(path_str).strip()
    p = Path(clean_str)
    if p.is_absolute():
        resolved = p.resolve()
        if resolved.exists() and _is_safe_audio_path(resolved, include_video=True):
            return resolved
        return Path("__not_found__")

    clean_rel = clean_str.lstrip("/\\")
    search_bases = [
        Path(config.temp_download_dir),
        video_indexer.get_video_dir(),
    ]
    if config.video_export_dir:
        search_bases.append(Path(config.video_export_dir))
    if getattr(config, "video_library_dir", None):
        search_bases.append(Path(config.video_library_dir))

    for base in search_bases:
        try:
            cand = (base / clean_rel).resolve()
            if cand.exists() and _is_safe_audio_path(cand, include_video=True):
                return cand
        except Exception:
            continue
    return Path("__not_found__")


@router.get("/api/videos/thumbnail")
async def get_video_thumbnail(path: str = Query(...)):
    """Sert ou génère à la volée la miniature 16:9 d'un fichier vidéo."""
    p = _resolve_video_file(path)
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail="Fichier vidéo introuvable")
    thumb = video_indexer.get_thumbnail_path(p)
    if thumb.exists():
        media_type = "image/svg+xml" if thumb.suffix.lower() == ".svg" else "image/jpeg"
        return FileResponse(str(thumb), media_type=media_type)
    return HTMLResponse("", status_code=204)


@router.get("/api/videos/stream")
async def stream_video(request: Request, path: str = Query(...)):
    """Streaming HTTP vidéo haute performance avec support des Range requests (206 Partial Content)."""
    p = _resolve_video_file(path)
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail="Fichier vidéo introuvable")

    file_size = p.stat().st_size
    range_header = request.headers.get("range")
    content_type = "video/mp4"
    if p.suffix.lower() == ".webm":
        content_type = "video/webm"
    elif p.suffix.lower() == ".mkv":
        content_type = "video/x-matroska"

    if range_header:
        parts = range_header.replace("bytes=", "").split("-")
        start = int(parts[0]) if parts[0] else 0
        end = int(parts[1]) if len(parts) > 1 and parts[1] else file_size - 1
        end = min(end, file_size - 1)
        content_length = end - start + 1

        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(content_length),
            "Content-Type": content_type,
        }
        return StreamingResponse(
            send_video_range(p, start, end),
            headers=headers,
            status_code=206
        )

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(file_size),
        "Content-Type": content_type,
    }
    return FileResponse(str(p), headers=headers, media_type=content_type)


@router.post("/api/videos/extract-audio")
async def extract_audio_from_video_endpoint(req: ExtractAudioRequest):
    """Extrait sans perte de qualité la piste sonore d'une vidéo en M4A vers la collection musicale."""
    p = _resolve_video_file(req.path)
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail="Fichier vidéo introuvable")

    # Protection stricte : l'extraction audio est interdite pour les concerts, lives complets et spectacles
    video_cat = classify_video_category(
        path=p,
        text=p.stem,
        mode="export",
    )
    if video_cat == "concert":
        raise HTTPException(
            status_code=400,
            detail="L'extraction audio n'a aucun sens pour des concerts ou lives complets de longue durée et n'est pas autorisée.",
        )
    if video_cat == "spectacle":
        raise HTTPException(
            status_code=400,
            detail="L'extraction audio n'est pas autorisée pour les spectacles (humour, stand-up, théâtre, galas).",
        )

    target_base = Path(config.library_dir or config.export_dir)
    v_dir = video_indexer.get_video_dir()
    
    # Résolution de l'artiste
    artist = (req.artist or "").strip()
    if not artist or artist.lower() in ("artiste inconnu", "artiste", "inconnu"):
        try:
            rel = p.relative_to(v_dir)
            artist = rel.parts[0] if len(rel.parts) > 1 else "Artiste Inconnu"
        except Exception:
            artist = "Artiste Inconnu"

    artist_clean = clean_artist_name(artist)

    # Résolution du titre
    raw_title = (req.title or "").strip()
    if not raw_title or raw_title.lower() in ("clip vidéo", "video", "clip"):
        raw_title = p.stem
    title_clean = clean_video_title(raw_title)

    # Nettoyage si le titre commence par "Artiste - "
    prefix = f"{artist_clean} - "
    if title_clean.lower().startswith(prefix.lower()):
        title_clean = title_clean[len(prefix):].strip()

    safe_artist_dir = sanitize_folder_name(artist_clean) or "Artiste Inconnu"
    safe_title_name = sanitize_folder_name(title_clean) or "Audio"

    dest_artist_dir = target_base / safe_artist_dir / "Singles & Rips"
    dest_artist_dir.mkdir(parents=True, exist_ok=True)
    out_audio = dest_artist_dir / f"{safe_title_name}.m4a"
    if out_audio.exists():
        out_audio = dest_artist_dir / f"{safe_title_name}_{int(time.time())}.m4a"

    cmd = [
        FFMPEG_PATH,
        "-y",
        "-i", str(p),
        "-vn",
        "-c:a", "aac",
        "-b:a", "256k",
        str(out_audio)
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        out_audio.unlink(missing_ok=True)
        raise HTTPException(status_code=504, detail="Délai dépassé lors de l'extraction audio ffmpeg (60s).")
    if res.returncode != 0 or not out_audio.exists():
        out_audio.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"Échec extraction ffmpeg: {res.stderr[:200]}")

    # Récupération / génération de la miniature représentative (anti-écran noir)
    thumb_path = video_indexer.get_thumbnail_path(p)
    has_thumb = thumb_path and thumb_path.exists() and thumb_path.suffix.lower() != ".svg"

    # Génération de la pochette collector 1:1 avec le macaron 'Hype Sticker'
    dest_cover = dest_artist_dir / "cover.jpg"
    if has_thumb:
        generate_rip_audio_cover(thumb_path, dest_cover, artist_name=artist_clean, subtitle="Single Vidéo")

    picture_to_embed = dest_cover if dest_cover.exists() else (thumb_path if has_thumb else None)

    if Path(KID3_CLI_PATH).exists():
        kid3_cmds = [
            str(KID3_CLI_PATH),
            "-c", f'set artist "{_kid3_escape(artist_clean)}"',
            "-c", f'set title "{_kid3_escape(title_clean)}"',
            "-c", 'set album "Singles & Rips"',
        ]
        if picture_to_embed and picture_to_embed.exists():
            kid3_cmds.extend(["-c", f'set picture:"{_kid3_escape(str(picture_to_embed.resolve()))}" ""'])
        kid3_cmds.extend(["-c", "save", str(out_audio.resolve())])
        try:
            subprocess.run(kid3_cmds, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        except Exception as e:
            logger.warning(f"Erreur taggage Kid3 lors de l'extraction audio: {e}")

    # Invalider le cache disque de l'album et actualiser l'indexeur immédiatement
    invalidate_album_cache(dest_artist_dir)
    library_indexer.add_or_update_album(dest_artist_dir)

    return {
        "success": True,
        "audio_path": str(out_audio),
        "message": f"Piste audio « {title_clean} » extraite avec succès dans « {artist_clean} / Singles & Rips » !"
    }


@router.post("/api/videos/synchronize")
async def synchronize_videos_endpoint():
    """Déclenche la normalisation et le rangement automatique des vidéos."""
    res = synchronize_videos()
    return res
