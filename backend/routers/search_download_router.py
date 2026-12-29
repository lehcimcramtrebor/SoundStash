from fastapi import APIRouter
from backend.logger import get_logger
import asyncio
import json
import re
from typing import Optional
from fastapi import Query
from backend.config import YT_DLP_PATH
from backend.downloader import download_manager
from backend.tagger import clean_artist_name
from backend.ytm_client import (
    extract_ytm_browse_id,
    browse_ytm_innertube,
    search_ytm_innertube,
    search_ytm_continuation,
    browse_artist_discography,
    enrich_album_counts_batch,
    _is_valid_strict_video_id,
)
from backend.library_indexer import smart_matcher
from backend.schemas import DownloadRequest, SearchEnrichCountsRequest

logger = get_logger(__name__)
router = APIRouter()


def is_youtube_url(url: str) -> bool:
    """Vérifie strictement que l'URL appartient au domaine YouTube ou YouTube Music."""
    if not url:
        return False
    try:
        from urllib.parse import urlparse
        parsed = urlparse(url.strip())
        host = (parsed.hostname or "").lower()
        return (
            host == "youtube.com" or
            host.endswith(".youtube.com") or
            host == "youtu.be" or
            host.endswith(".youtu.be")
        )
    except Exception:
        return False


@router.post("/api/download")
async def trigger_download(req: DownloadRequest):
    is_ext = req.is_external if req.is_external is not None else (not is_youtube_url(req.url))

    res = download_manager.enqueue_download(
        url=req.url,
        title=req.title,
        audio_format=req.format,
        audio_quality=req.quality,
        auto_retag=req.auto_retag,
        naming_pattern=req.naming_pattern,
        clean_titles=req.clean_titles,
        is_playlist=req.is_playlist,
        custom_album=req.custom_album,
        custom_artist=clean_artist_name(req.custom_artist) if req.custom_artist else None,
        custom_year=req.custom_year,
        origin_album=req.origin_album,
        thumbnail_url=req.thumbnail_url,
        video_quality=req.video_quality,
        is_external=is_ext
    )
    return res


async def search_online_catalog(
    query: str,
    filter_type: str = "all",
    continuation: Optional[str] = None,
) -> dict:
    """
    Service réutilisable de recherche en ligne (YouTube Music Innertube + fallback yt-dlp).
    Utilisé par l'Atelier PC (/api/search) et par la Télécommande LAN (/api/online/search).
    """
    clean_q = (query or "").strip()
    clean_cont = (continuation or "").strip()
    if clean_cont:
        return await search_ytm_continuation(clean_cont, filter_type=filter_type, query=clean_q)
    if not clean_q:
        return {"results": [], "continuation": None}

    # 1. Essai prioritaire via l'API officielle YouTube Music Innertube
    innertube_res = await search_ytm_innertube(clean_q, filter_type)
    if innertube_res and innertube_res.get("results"):
        return innertube_res

    # 2. Fallback robuste via yt-dlp si Innertube n'a pas répondu
    search_query = clean_q
    if filter_type == "artist":
        search_query += " official artist"
    elif filter_type == "album":
        if "album" not in clean_q.lower():
            search_query += " album official"
    elif filter_type == "ep":
        if "ep" not in clean_q.lower():
            search_query += " EP official"
    elif filter_type == "single":
        if "single" not in clean_q.lower():
            search_query += " single official"
    elif filter_type == "playlist":
        if "playlist" not in clean_q.lower():
            search_query += " playlist"
    elif filter_type == "track":
        if "song" not in clean_q.lower() and "audio" not in clean_q.lower():
            search_query += " audio"
    elif filter_type == "video":
        if "clip" not in clean_q.lower() and "video" not in clean_q.lower():
            search_query += " clip officiel"

    cmd = [
        YT_DLP_PATH,
        "--flat-playlist",
        "--dump-single-json",
        "--skip-download",
        "--no-warnings",
        "--ignore-errors",
        f"ytsearch20:{search_query}"
    ]

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=35.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            raise

        if not stdout:
            err_msg = stderr.decode("utf-8", errors="ignore").strip() if stderr else "Aucun résultat trouvé."
            return {"results": [], "continuation": None, "error": err_msg}

        data = json.loads(stdout.decode("utf-8", errors="ignore"))
        entries = data.get("entries") or []

        results = []
        strict_vid_re = re.compile(r"^[A-Za-z0-9_-]{11}$")
        for item in entries:
            if not item:
                continue
            item_id = str(item.get("id") or "").strip()
            raw_url = str(item.get("url") or "").strip()
            raw_url_l = raw_url.lower()
            if (
                item.get("_type") == "channel"
                or item_id.startswith(("UC", "FE", "MPSP"))
                or "/channel/" in raw_url_l
                or "/@" in raw_url_l
                or "/user/" in raw_url_l
            ):
                continue

            title = item.get("title") or "Titre inconnu"
            uploader = clean_artist_name(item.get("uploader") or item.get("channel") or item.get("artist") or "Artiste inconnu")
            duration_sec = item.get("duration")
            duration_str = None
            if duration_sec and isinstance(duration_sec, (int, float)):
                hrs = int(duration_sec // 3600)
                mins = int((duration_sec % 3600) // 60)
                secs = int(duration_sec % 60)
                duration_str = f"{hrs}:{mins:02d}:{secs:02d}" if hrs > 0 else f"{mins}:{secs:02d}"

            if raw_url.startswith("http"):
                url = raw_url
            elif item_id:
                if item.get("_type") == "playlist" or item_id.startswith("PL") or item_id.startswith("OLAK"):
                    url = f"https://music.youtube.com/playlist?list={item_id}"
                else:
                    url = f"https://music.youtube.com/watch?v={item_id}"
            else:
                url = raw_url

            thumbs = item.get("thumbnails") or []
            thumb_url = thumbs[-1].get("url") if thumbs else (item.get("thumbnail") or f"https://i.ytimg.com/vi/{item_id}/hqdefault.jpg")

            title_lower = title.lower()
            is_clip = any(k in title_lower for k in ["clip", "video", "vidéo", "live"])

            # Détection concert / live / œuvre longue
            is_concert = False
            if (duration_sec and duration_sec >= 1200) or bool(re.search(
                r"\b(full\s+concert|live\s+at|live\s+in|concert\s+complet|live\s+tour|festival\s+live|live\s+session|live\s+show|en\s+concert)\b",
                title_lower
            )):
                is_concert = True

            item_type = "track"
            if item.get("_type") == "playlist" or "playlist" in url or item_id.startswith("PL") or item_id.startswith("OLAK") or item_id.startswith("MPREb_"):
                item_type = "album" if (item_id.startswith("OLAK") or item_id.startswith("MPREb_")) else "playlist"
            elif is_concert or is_clip or filter_type == "video":
                item_type = "video"
            elif filter_type in ("album", "ep", "single"):
                item_type = "album"
            elif filter_type == "track":
                item_type = "track"

            if item_type in ("track", "video") and (
                not strict_vid_re.fullmatch(item_id)
                or item_id.startswith(("UC", "PL", "VL", "OLAK", "MPREb_", "FE", "MPSP"))
            ):
                continue

            # Si filter_type spécifique, respecter le filtrage strict
            expected_type = "album" if filter_type in ("album", "ep", "single") else filter_type
            if filter_type != "all" and item_type != expected_type:
                continue

            results.append({
                "id": item_id,
                "video_id": item_id if item_type in ("track", "video") else None,
                "title": title,
                "artist": uploader,
                "duration": duration_str,
                "duration_sec": float(duration_sec) if isinstance(duration_sec, (int, float)) else None,
                "url": url,
                "thumbnail": thumb_url,
                "type": item_type,
                "is_concert": is_concert
            })

        return {"results": results, "continuation": None}
    except asyncio.TimeoutError:
        return {"results": [], "continuation": None, "error": "La recherche a expiré."}
    except Exception as e:
        return {"results": [], "continuation": None, "error": f"Erreur lors de la recherche : {str(e)}"}


@router.get("/api/search")
async def search_endpoint(query: str = Query(..., min_length=1), filter_type: str = "all"):
    return await search_online_catalog(query=query, filter_type=filter_type)


@router.get("/api/search/more")
async def search_more_endpoint(
    continuation: str = Query(..., min_length=1),
    filter_type: str = "all",
    query: str = Query("")
):
    """
    Charge le lot suivant de résultats de recherche (pagination continue Innertube).
    """
    clean_token = continuation.strip()
    if not clean_token:
        return {"results": [], "continuation": None}
    data = await search_ytm_continuation(clean_token, filter_type=filter_type, query=query)
    return data


@router.post("/api/search/enrich-counts")
async def enrich_search_counts_endpoint(req: SearchEnrichCountsRequest):
    """
    Résout en parallèle (max 20 éléments, concurrence bornée) le nombre de pistes,
    l'année et le sous-type d'albums/playlists visibles côté frontend sans bloquer /api/search.
    """
    raw_items = [it.model_dump() if hasattr(it, "model_dump") else it.dict() for it in (req.items or [])[:20]]
    counts = await enrich_album_counts_batch(raw_items, max_items=20, max_concurrent=6)
    return {"counts": counts}


@router.get("/api/artist/discography")
async def get_artist_discography(
    browse_id: str = Query(...),
    artist_name: str = Query(""),
    enrich: bool = Query(False)
):
    """
    Récupère la discographie officielle 100% authentique d'un artiste (albums, singles, EPs).
    Élimine 100% des albums hommages, reprises et tiers portant le nom de l'artiste dans le titre.
    """
    clean_id = browse_id.strip()
    if not clean_id:
        return {"results": [], "artist": artist_name, "error": "Identifiant d'artiste manquant", "official": True}
    try:
        res = await browse_artist_discography(clean_id, artist_name, enrich=enrich)
        return res
    except Exception as e:
        logger.error(f"Erreur chargement discographie artiste '{artist_name}' ({clean_id}): {e}", exc_info=True)
        return {"results": [], "artist": artist_name, "error": str(e), "official": True}


async def preview_online_album(url_or_id: str, enrich_owned: bool = True) -> dict:
    """
    Service réutilisable d'aperçu d'album / playlist en ligne (Innertube + fallback yt-dlp).
    Utilisé par /api/album/preview (Atelier PC) et /api/online/album (Télécommande LAN).
    """
    clean_url = (url_or_id or "").strip()
    if not clean_url:
        return {"success": False, "message": "Identifiant ou URL d'album manquant."}

    # 1. Essai prioritaire via YouTube Music Innertube pour playlists et albums
    browse_id = extract_ytm_browse_id(clean_url)
    if browse_id:
        try:
            ytm_data = await browse_ytm_innertube(browse_id)
            if ytm_data and ytm_data.get("tracks"):
                if enrich_owned:
                    match_counts = smart_matcher.enrich_preview_tracks(
                        ytm_data["tracks"],
                        album_artist=ytm_data.get("artist") or "",
                        album_title=ytm_data.get("title") or ""
                    )
                    ytm_data["owned_tracks_count"] = match_counts["owned_count"]
                    ytm_data["diff_duration_tracks_count"] = match_counts["different_duration_count"]
                    ytm_data["diff_version_tracks_count"] = match_counts["different_version_count"]
                    ytm_data["suspicious_artist_tracks_count"] = match_counts["suspicious_artist_count"]
                    ytm_data["missing_for_album_count"] = match_counts.get("missing_for_album_count", 0)
                    ytm_data["matched_album_name"] = match_counts.get("matched_album_name")
                    ytm_data["total_matched_tracks_count"] = match_counts["total_matched"]
                return ytm_data
        except Exception as e:
            logger.debug(f"Erreur InnerTube browse preview ({browse_id}): {e}")

    # 2. Fallback via yt-dlp pour les autres URLs (YouTube standard, etc.)
    target_url = clean_url
    if not target_url.startswith("http"):
        if target_url.startswith("MPREb_"):
            target_url = f"https://music.youtube.com/browse/{target_url}"
        else:
            lid = target_url[2:] if target_url.startswith("VL") else target_url
            target_url = f"https://music.youtube.com/playlist?list={lid}"

    cmd = [
        YT_DLP_PATH,
        "--flat-playlist",
        "--dump-single-json",
        "--skip-download",
        "--no-warnings",
        "--ignore-errors",
        "--yes-playlist",
        target_url
    ]

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=35.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            raise

        if not stdout:
            return {"success": False, "message": "Impossible de charger les informations de cet album."}

        data = json.loads(stdout.decode("utf-8", errors="ignore"))
        album_title = data.get("title") or "Album / Playlist"
        album_artist = clean_artist_name(data.get("uploader") or data.get("channel") or "Artiste inconnu")
        thumbs = data.get("thumbnails") or []
        album_thumb = thumbs[-1].get("url") if thumbs else (data.get("thumbnail") or "")

        entries = data.get("entries") or []
        if not entries and data.get("id"):
            entries = [data]

        tracks = []
        available_count = 0

        for idx, entry in enumerate(entries, start=1):
            if not entry:
                tracks.append({
                    "track_number": idx,
                    "title": f"Piste {idx:02d} (Indisponible)",
                    "artist": album_artist,
                    "duration": None,
                    "duration_sec": None,
                    "is_available": False,
                    "video_id": None
                })
                continue

            track_title = entry.get("title") or ""
            track_id = entry.get("id") or ""
            track_artist = clean_artist_name(entry.get("uploader") or entry.get("channel") or album_artist)
            duration_sec = entry.get("duration")

            is_unavailable = (
                not track_title or
                track_title.strip() in ["[Private video]", "[Deleted video]", "NA"] or
                entry.get("availability") in ["private", "unlisted_subscriber_only"] or
                not track_id or
                not _is_valid_strict_video_id(track_id)
            )

            is_available = not is_unavailable
            if is_available:
                available_count += 1

            dur_str = None
            if duration_sec and isinstance(duration_sec, (int, float)):
                mins = int(duration_sec // 60)
                secs = int(duration_sec % 60)
                dur_str = f"{mins}:{secs:02d}"

            tracks.append({
                "track_number": idx,
                "title": track_title or f"Piste {idx:02d}",
                "artist": track_artist,
                "album": entry.get("album") or album_title,
                "duration": dur_str,
                "duration_sec": float(duration_sec) if isinstance(duration_sec, (int, float)) else None,
                "is_available": is_available,
                "video_id": track_id if is_available else None
            })

        total_tracks = len(tracks)
        missing_count = total_tracks - available_count

        result_payload = {
            "success": True,
            "title": album_title,
            "artist": album_artist,
            "thumbnail": album_thumb,
            "total_tracks": total_tracks,
            "available_tracks": available_count,
            "missing_count": missing_count,
            "is_complete": missing_count == 0,
            "tracks": tracks
        }
        if enrich_owned:
            match_counts = smart_matcher.enrich_preview_tracks(
                tracks,
                album_artist=album_artist,
                album_title=album_title
            )
            result_payload["owned_tracks_count"] = match_counts["owned_count"]
            result_payload["diff_duration_tracks_count"] = match_counts["different_duration_count"]
            result_payload["diff_version_tracks_count"] = match_counts["different_version_count"]
            result_payload["suspicious_artist_tracks_count"] = match_counts["suspicious_artist_count"]
            result_payload["missing_for_album_count"] = match_counts.get("missing_for_album_count", 0)
            result_payload["matched_album_name"] = match_counts.get("matched_album_name")
            result_payload["total_matched_tracks_count"] = match_counts["total_matched"]
        return result_payload
    except Exception as e:
        return {"success": False, "message": str(e)}


@router.get("/api/album/preview")
async def preview_album_endpoint(url: str = Query(..., min_length=1)):
    """
    Inspecte un album ou une playlist pour :
    1. Obtenir la liste exacte des pistes officielles
    2. Détecter si certaines pistes sont grisées, supprimées ou indisponibles
    3. Préparer les IDs pour la pré-écoute
    """
    return await preview_online_album(url_or_id=url, enrich_owned=True)


@router.get("/api/queue")
async def get_queue_endpoint():
    return download_manager.get_queue_state()


@router.post("/api/queue/cancel-current")
@router.post("/api/cancel")
async def cancel_current_endpoint():
    canceled = download_manager.cancel_current()
    return {"success": canceled}


@router.post("/api/queue/cancel-all")
async def cancel_all_endpoint():
    canceled = download_manager.cancel_all()
    return {"success": canceled}


@router.delete("/api/queue/{task_id}")
async def remove_queue_item_endpoint(task_id: str):
    removed = download_manager.cancel_download(task_id)
    return {"success": removed}
