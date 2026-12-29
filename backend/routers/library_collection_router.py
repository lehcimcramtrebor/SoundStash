from fastapi import APIRouter
from backend.logger import get_logger
import asyncio
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Optional
from fastapi import HTTPException, Query
from backend.config import config, TEMP_DOWNLOAD_DIR, DEFAULT_VIDEO_EXPORT_DIR, save_config
from backend.deps import sync_portable_storage_managers
from backend.downloader import download_manager
from backend.tagger import get_album_info, AUDIO_EXTENSIONS, clean_artist_name, parse_track_filename, invalidate_album_cache, sanitize_folder_name, classify_album_type
from backend.library_indexer import library_indexer, smart_matcher, DISC_SUBFOLDER_RE, COVER_NAMES, extract_album_tags_priority
from backend.library_curator import find_missing_albums_for_artist, audit_collection_health, apply_harmonization_fixes
from backend.library_sync import synchronize_collection
from backend.video_indexer import video_indexer, VIDEO_EXTENSIONS
from backend.library_migrator import check_migration_needed, execute_migration
from backend.playback_stats import playback_stats
from backend.cover_restorer import repair_album_cover, start_restoration_task, get_restoration_status, cancel_restoration
from backend.ws_manager import dispatch_library_updated, dispatch_cover_restoration
from backend.schemas import BatchGenreRequest, BatchTagsRequest, CheckMigrationRequest, CollectionDeleteRequest, CollectionRenameArtistRequest, CollectionRenameGenreRequest, CollectionReorderTracksRequest, CollectionUpdateAlbumRequest, CollectionUpdateTrackRequest, DetectYearRequest, ExecuteMigrationRequest, HarmonizeRequest, LibraryScanRequest, MatchSearchRequest, ResolveExportDestinationRequest, RestoreCoversRequest, TrashItemRequest
from backend.deps import _build_cover_url, RESERVED_TEMP_SCAN_EXCLUDES, _collect_album_media_files

logger = get_logger(__name__)
router = APIRouter()


@router.get("/api/library/info")
async def get_library_info():
    """Retourne les métriques globales et l'état d'indexation de la collection."""
    return library_indexer.get_stats()


@router.post("/api/library/scan")
async def scan_library_endpoint(req: Optional[LibraryScanRequest] = None):
    """Déclenche une réindexation asynchrone complète de la collection."""
    target_dir = None
    if req and req.library_dir and req.library_dir.strip():
        clean_dir = req.library_dir.strip()
        if os.path.isdir(clean_dir):
            prev_lib = config.library_dir
            config.library_dir = clean_dir
            save_config(config)
            if clean_dir != prev_lib:
                sync_portable_storage_managers(config)
            target_dir = clean_dir
        else:
            return {
                "status": "error",
                "error": f"Le dossier spécifié n'existe pas : {clean_dir}",
                "albums_count": 0,
                "artists_count": 0,
                "duration_seconds": 0
            }
    loop = asyncio.get_event_loop()
    result = await loop.run_in_executor(None, library_indexer.scan, True, target_dir)
    dispatch_library_updated()
    return result


@router.post("/api/library/match-search")
async def match_search_endpoint(req: MatchSearchRequest):
    """
    Associe chaque résultat de recherche ou d'album à son statut exact en direct :
    'downloading', 'queued', 'temp', 'exported', 'owned_library' ou None.
    """
    queue_state = download_manager.get_queue_state()
    current_item = queue_state.get("current")
    queued_items = queue_state.get("queue", [])

    results = []
    for item in req.items:
        match_info = smart_matcher.match_item(
            title=item.title,
            artist=item.artist or "",
            item_type=item.type or "album",
            url=item.url,
            current_downloading_item=current_item,
            queued_items=queued_items,
            subtype=item.subtype,
            track_count=item.track_count
        )
        results.append({
            "id": item.id,
            "title": item.title,
            "status": match_info.get("status"),
            "label": match_info.get("label"),
            "badge_class": match_info.get("badge_class"),
            "local_path": match_info.get("local_path"),
            "matched_album": match_info.get("matched_album")
        })
    return {"matches": results}


@router.get("/api/library/artists")
async def get_library_artists():
    """Retourne la liste des artistes répertoriés dans la collection avec leurs albums."""
    return {"artists": library_indexer.list_artists()}


@router.get("/api/library/tag-suggestions")
async def get_library_tag_suggestions_endpoint():
    """
    Retourne les référentiels de tags de la collection musicale maître fusionnés
    avec les albums présents dans le Sas temporaire pour l'autocomplétion.
    """
    base = (
        library_indexer.get_tag_suggestions()
        if hasattr(library_indexer, "get_tag_suggestions")
        else {
            "artists": [],
            "albums": [],
            "genres": [],
            "years": [],
            "artist_albums_map": {},
            "album_details": {},
            "total_collection_albums": 0,
        }
    )

    artists_seen = {a.strip().lower(): a for a in (base.get("artists") or []) if isinstance(a, str) and a.strip()}
    albums_seen = {a.strip().lower(): a for a in (base.get("albums") or []) if isinstance(a, str) and a.strip()}
    genres_seen = {g.strip().lower(): g for g in (base.get("genres") or []) if isinstance(g, str) and g.strip()}

    temp_dirs = []
    if config.temp_download_dir and os.path.isdir(config.temp_download_dir):
        temp_dirs.append(Path(config.temp_download_dir))
    if Path(TEMP_DOWNLOAD_DIR).exists() and Path(TEMP_DOWNLOAD_DIR).resolve() not in [d.resolve() for d in temp_dirs]:
        temp_dirs.append(Path(TEMP_DOWNLOAD_DIR))

    for t_dir in temp_dirs:
        try:
            for item in t_dir.iterdir():
                if not item.is_dir() or item.name.startswith(".") or item.name.lower() in RESERVED_TEMP_SCAN_EXCLUDES:
                    continue
                audio_files = _collect_album_media_files(item, AUDIO_EXTENSIONS)
                if not audio_files:
                    continue
                tags_meta = extract_album_tags_priority(item, audio_files)
                art = (tags_meta.get("artist") or "").strip()
                alb = (tags_meta.get("album") or "").strip()
                gnr = (tags_meta.get("genre") or "").strip()
                if art and art.lower() not in {"inconnu", "unknown", "artiste inconnu"} and art.lower() not in artists_seen:
                    artists_seen[art.lower()] = art
                if alb and alb.lower() not in {"inconnu", "unknown", "sans titre"} and alb.lower() not in albums_seen:
                    albums_seen[alb.lower()] = alb
                if gnr and gnr.lower() not in genres_seen:
                    genres_seen[gnr.lower()] = gnr
                meta_path = item / ".album_meta.json"
                if meta_path.is_file():
                    try:
                        with open(meta_path, "r", encoding="utf-8") as mf:
                            md = json.load(mf)
                        if isinstance(md, dict) and isinstance(md.get("tracks"), list):
                            for tr in md["tracks"]:
                                if isinstance(tr, dict):
                                    ta = str(tr.get("artist") or "").strip()
                                    if ta and ta.lower() not in {"inconnu", "unknown", "artiste inconnu"} and ta.lower() not in artists_seen:
                                        artists_seen[ta.lower()] = ta
                    except Exception:
                        pass
        except Exception:
            pass

    return {
        **base,
        "artists": sorted(artists_seen.values(), key=lambda s: s.lower()),
        "albums": sorted(albums_seen.values(), key=lambda s: s.lower()),
        "genres": sorted(genres_seen.values(), key=lambda s: s.lower()),
    }


@router.get("/api/library/albums")
async def get_library_albums(source: str = Query("library")):
    """
    Retourne la liste complète des albums avec métadonnées unifiées.
    source='library' : collection musicale principale
    source='temp' : dossier temporaire de téléchargement
    source='all' : collection + temporaire combinés
    """
    albums_data = []
    is_lib_configured = bool(config.library_dir and os.path.isdir(config.library_dir))
    seen_paths = set()

    if source in ("temp", "all"):
        temp_dirs = []
        if config.temp_download_dir and os.path.isdir(config.temp_download_dir):
            temp_dirs.append(Path(config.temp_download_dir))
        if Path(TEMP_DOWNLOAD_DIR).exists() and Path(TEMP_DOWNLOAD_DIR).resolve() not in [d.resolve() for d in temp_dirs]:
            temp_dirs.append(Path(TEMP_DOWNLOAD_DIR))

        for t_dir in temp_dirs:
            if not t_dir.exists():
                continue
            for item in t_dir.iterdir():
                if item.is_dir() and not item.name.startswith(".") and item.name.lower() not in RESERVED_TEMP_SCAN_EXCLUDES:
                    p_str = str(item.resolve())
                    if p_str in seen_paths:
                        continue
                    audio_files = _collect_album_media_files(item, AUDIO_EXTENSIONS)
                    if not audio_files:
                        for sub in item.iterdir():
                            if sub.is_dir() and not sub.name.startswith("."):
                                sub_audio = _collect_album_media_files(sub, AUDIO_EXTENSIONS)
                                if sub_audio:
                                    sub_p_str = str(sub.resolve())
                                    if sub_p_str not in seen_paths:
                                        seen_paths.add(sub_p_str)
                                        has_cov = any(cf.name.lower() in COVER_NAMES for cf in sub.iterdir() if cf.is_file())
                                        sub_tags = extract_album_tags_priority(sub, sub_audio)
                                        sub_art = sub_tags.get("artist") or item.name
                                        sub_alb = sub_tags.get("album") or sub.name
                                        albums_data.append({
                                            "title": sub_alb,
                                            "artist": sub_art,
                                            "path": sub_p_str,
                                            "tracks_count": len(sub_audio),
                                            "has_cover": has_cov,
                                            "cover_url": _build_cover_url(sub_p_str),
                                            "year": sub_tags.get("year"),
                                            "genre": sub_tags.get("genre"),
                                            "source": "temp"
                                        })
                    else:
                        seen_paths.add(p_str)
                        has_cov = any(cf.name.lower() in COVER_NAMES for cf in item.iterdir() if cf.is_file())
                        tags_meta = extract_album_tags_priority(item, audio_files)
                        folder_name = item.name
                        folder_art = "Artiste inconnu"
                        folder_alb = folder_name
                        if " - " in folder_name:
                            parts = folder_name.split(" - ", 1)
                            folder_art = parts[0].strip()
                            folder_alb = parts[1].strip()

                        art_name = tags_meta.get("artist") or folder_art
                        alb_title = tags_meta.get("album") or folder_alb
                        inf_year = tags_meta.get("year")
                        inf_genre = tags_meta.get("genre")

                        albums_data.append({
                            "title": alb_title,
                            "artist": art_name,
                            "path": p_str,
                            "tracks_count": len(audio_files),
                            "has_cover": has_cov,
                            "cover_url": _build_cover_url(p_str),
                            "year": inf_year,
                            "genre": inf_genre,
                            "is_flac": bool(audio_files) and all(f.suffix.lower() == ".flac" for f in audio_files),
                            "source": "temp"
                        })

    def _classify_type(title: str, path: str, track_count: int) -> str:
        return classify_album_type(title=title, path=path, track_count=track_count)

    v_dir_path = None
    try:
        from backend.video_indexer import video_indexer
        v_dir_obj = video_indexer.get_video_dir()
        if v_dir_obj and v_dir_obj.exists():
            v_dir_path = v_dir_obj.resolve()
    except Exception:
        pass

    if source in ("library", "all"):
        for alb in library_indexer.albums:
            alb_resolved = Path(alb.path).resolve()
            alb_p_str = str(alb_resolved)
            if alb_p_str in seen_paths:
                continue

            # Exclure de la collection musicale tout élément vidéo ou situé dans la vidéothèque
            p_lower = alb_p_str.lower()
            if p_lower.endswith((".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v")):
                continue
            if v_dir_path and alb_resolved.is_relative_to(v_dir_path):
                continue
            try:
                p_p = Path(alb.path)
                if p_p.is_dir():
                    media_files = [f for f in p_p.iterdir() if f.is_file() and not f.name.startswith(".")]
                    if media_files and all(f.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"} for f in media_files):
                        continue
            except Exception:
                pass

            seen_paths.add(alb_p_str)
            alb_title = getattr(alb, "album", "") or getattr(alb, "title", "")
            alb_tracks = getattr(alb, "track_count", 0)
            alb_is_flac = bool(getattr(alb, "is_flac", False))
            if not alb_is_flac and getattr(alb, "tracks", None):
                alb_is_flac = all((t.filename or t.path or "").lower().endswith(".flac") for t in alb.tracks)
            albums_data.append({
                "title": alb_title,
                "artist": alb.artist,
                "path": alb.path,
                "tracks_count": alb_tracks,
                "has_cover": bool(alb.cover_file),
                "cover_url": _build_cover_url(alb.path, getattr(alb, "cover_file", None), getattr(alb, "mtime", None)),
                "mtime": getattr(alb, "mtime", 0.0),
                "year": getattr(alb, "year", None),
                "genre": getattr(alb, "genre", None),
                "album_type": _classify_type(alb_title, alb.path, alb_tracks),
                "is_flac": alb_is_flac,
                "source": getattr(alb, "source", "library")
            })

    for item in albums_data:
        if "album_type" not in item:
            item["album_type"] = _classify_type(item.get("title", ""), item.get("path", ""), item.get("tracks_count", 0))

    if source == "library":
        albums_data = [a for a in albums_data if a.get("album_type") not in ("video", "clip")]

    albums_data.sort(key=lambda a: ((a["artist"] or "").lower(), (a["title"] or "").lower()))
    return {
        "albums": albums_data,
        "source": source,
        "library_configured": is_lib_configured,
        "total": len(albums_data),
        "library_albums_count": len(library_indexer.albums)
    }


@router.post("/api/albums/batch-genre")
async def batch_genre_endpoint(req: BatchGenreRequest):
    """
    Applique un tag de genre à une liste d'albums (ou playlists) par lot ou à l'unité.
    """
    clean_genre = (req.genre or "").strip()
    if not clean_genre:
        raise HTTPException(status_code=400, detail="Le genre ne peut pas être vide.")
    if not req.albums:
        raise HTTPException(status_code=400, detail="Aucun album fourni.")

    from backend.tagger import apply_genre_to_album

    updated_count = 0
    total_tracks_updated = 0
    errors = []

    for alb_path in req.albums:
        res = apply_genre_to_album(alb_path, clean_genre)
        if res.get("success"):
            updated_count += 1
            total_tracks_updated += res.get("tracks_updated", 0)
            try:
                library_indexer.add_or_update_album(alb_path)
            except Exception:
                pass
        else:
            errors.append({"album": alb_path, "error": res.get("message", "Erreur inconnue")})

    if updated_count > 0:
        try:
            dispatch_library_updated()
        except Exception:
            pass

    return {
        "success": True,
        "genre": clean_genre,
        "updated_albums_count": updated_count,
        "total_tracks_updated": total_tracks_updated,
        "errors": errors
    }


@router.post("/api/albums/batch-tags")
async def batch_tags_endpoint(req: BatchTagsRequest):
    """
    Applique les tags communs (artiste, genre, année) à une liste d'albums (ou playlists) par lot ou à l'unité.
    """
    clean_artist = (req.artist or "").strip() if req.artist else None
    clean_genre = (req.genre or "").strip() if req.genre else None
    clean_year = (req.year or "").strip() if req.year else None

    if not clean_artist and not clean_genre and not clean_year:
        raise HTTPException(status_code=400, detail="Au moins un tag (artiste, genre ou année) doit être renseigné.")
    if not req.albums:
        raise HTTPException(status_code=400, detail="Aucun album fourni.")

    from backend.tagger import apply_tags_to_album, invalidate_album_cache

    updated_count = 0
    total_tracks_updated = 0
    errors = []

    for alb_path in req.albums:
        res = apply_tags_to_album(alb_path, artist=clean_artist, genre=clean_genre, year=clean_year)
        if res.get("success"):
            updated_count += 1
            total_tracks_updated += res.get("tracks_updated", 0)
            try:
                invalidate_album_cache(alb_path)
                library_indexer.add_or_update_album(alb_path)
            except Exception:
                pass
        else:
            errors.append({"album": alb_path, "error": res.get("message", "Erreur inconnue")})

    if updated_count > 0:
        try:
            dispatch_library_updated()
        except Exception:
            pass

    return {
        "success": True,
        "artist": clean_artist,
        "genre": clean_genre,
        "year": clean_year,
        "updated_albums_count": updated_count,
        "total_tracks_updated": total_tracks_updated,
        "errors": errors
    }


@router.post("/api/album/detect-year")
async def detect_album_year_endpoint(req: DetectYearRequest):
    """
    Détecte automatiquement l'année officielle originale de sortie d'un album via iTunes et MusicBrainz.
    """
    if not req.album or not req.album.strip():
        raise HTTPException(status_code=400, detail="Nom d'album requis.")

    from backend.tagger import detect_original_release_year
    detected_year = detect_original_release_year(req.album, req.artist)
    if not detected_year:
        return {"success": False, "message": "Aucune année officielle trouvée."}

    return {
        "success": True,
        "album": req.album,
        "artist": req.artist,
        "year": detected_year
    }


@router.get("/api/library/catalog")
async def get_library_catalog(source: str = Query("library")):
    """
    Retourne l'intégralité du catalogue (albums et tous leurs morceaux)
    scanné de façon ultra-rapide (< 40ms) pour la vue 'Tout'.
    """
    is_lib_configured = bool(config.library_dir and os.path.isdir(config.library_dir))
    albums_catalog = []

    if source == "temp" or (source == "library" and not is_lib_configured):
        temp_dirs = []
        if config.temp_download_dir and os.path.isdir(config.temp_download_dir):
            temp_dirs.append(Path(config.temp_download_dir))
        if Path(TEMP_DOWNLOAD_DIR).exists() and Path(TEMP_DOWNLOAD_DIR).resolve() not in [d.resolve() for d in temp_dirs]:
            temp_dirs.append(Path(TEMP_DOWNLOAD_DIR))

        seen_paths = set()
        for t_dir in temp_dirs:
            for item in t_dir.iterdir():
                if item.is_dir() and not item.name.startswith(".") and item.name.lower() not in RESERVED_TEMP_SCAN_EXCLUDES:
                    p_str = str(item.resolve())
                    if p_str in seen_paths:
                        continue
                    seen_paths.add(p_str)

                    audio_files = _collect_album_media_files(item, AUDIO_EXTENSIONS)
                    tags_meta = extract_album_tags_priority(item, audio_files)
                    folder_name = item.name
                    folder_art = "Artiste inconnu"
                    folder_alb = folder_name
                    if " - " in folder_name:
                        parts = folder_name.split(" - ", 1)
                        folder_art = parts[0].strip()
                        folder_alb = parts[1].strip()

                    art_name = tags_meta.get("artist") or folder_art
                    alb_title = tags_meta.get("album") or folder_alb
                    inf_year = tags_meta.get("year")
                    inf_genre = tags_meta.get("genre")
                    try:
                        inf_mtime = item.stat().st_mtime
                    except Exception:
                        inf_mtime = None
                    from backend.library_indexer import extract_album_tracks_fast, _infer_disc_from_dir_name
                    fast_tracks = extract_album_tracks_fast(item)
                    track_info_by_rel = {}
                    track_info_by_name = {}
                    for tr in fast_tracks:
                        if getattr(tr, "rel_path", ""):
                            track_info_by_rel[tr.rel_path.replace("\\", "/").lower()] = tr
                        track_info_by_name[tr.filename.lower()] = tr

                    alb_tracks = []
                    for f in audio_files:
                        num, title = parse_track_filename(f.name)
                        ext = f.suffix.upper().replace('.', '')
                        try:
                            rel_k = str(f.relative_to(item)).replace("\\", "/").lower()
                        except Exception:
                            rel_k = f.name.lower()
                        tr_fast = track_info_by_rel.get(rel_k) or track_info_by_name.get(f.name.lower())
                        d_num = (getattr(tr_fast, "disc_number", None) if tr_fast else None) or _infer_disc_from_dir_name(f.parent.name) or 1
                        d_tot = (getattr(tr_fast, "disc_total", None) if tr_fast else None) or 1
                        alb_tracks.append({
                            "track_number": f"{num:02d}" if num else "",
                            "disc_number": max(1, int(d_num)),
                            "disc_total": max(1, int(d_tot)),
                            "title": (getattr(tr_fast, "title", None) if tr_fast and getattr(tr_fast, "title", None) else title),
                            "artist": art_name,
                            "album": alb_title,
                            "album_path": p_str,
                            "year": str(inf_year) if inf_year else "",
                            "genre": inf_genre or "",
                            "duration": (getattr(tr_fast, "duration_str", "") if tr_fast else ""),
                            "bitrate": (getattr(tr_fast, "bitrate_kbps", None) if tr_fast else None),
                            "filepath": str(f.resolve()),
                            "format": ext,
                            "stream_url": f"/api/audio/stream-local?path={urllib.parse.quote(str(f.resolve()))}",
                            "cover_url": _build_cover_url(p_str, mtime=inf_mtime)
                        })
                    max_d_temp = max((t["disc_number"] for t in alb_tracks), default=1)
                    if max_d_temp > 1:
                        for t in alb_tracks:
                            t["disc_total"] = max(t["disc_total"], max_d_temp)
                    alb_tracks.sort(key=lambda t: (int(t.get("disc_number") or 1), int(t["track_number"]) if str(t["track_number"]).isdigit() else 999, t["title"].lower()))

                    if alb_tracks:
                        albums_catalog.append({
                            "title": alb_title,
                            "artist": art_name,
                            "path": p_str,
                            "tracks_count": len(alb_tracks),
                            "has_cover": any(cf.name.lower() in COVER_NAMES for cf in item.iterdir() if cf.is_file()),
                            "cover_url": _build_cover_url(p_str, mtime=inf_mtime),
                            "year": inf_year,
                            "genre": inf_genre,
                            "mtime": inf_mtime or 0.0,
                            "source": "temp",
                            "tracks": alb_tracks
                        })
    else:
        from backend.library_indexer import _infer_disc_from_dir_name
        for alb in library_indexer.albums:
            p = alb.path
            if not os.path.isdir(p):
                continue
            alb_tracks = []
            tr_by_rel = {}
            tr_by_name = {}
            for tr in getattr(alb, "tracks", []):
                if getattr(tr, "rel_path", ""):
                    tr_by_rel[tr.rel_path.replace("\\", "/").lower()] = tr
                if getattr(tr, "filename", ""):
                    tr_by_name[tr.filename.lower()] = tr
            alb_cover_url = _build_cover_url(alb.path, getattr(alb, "cover_file", None), getattr(alb, "mtime", None))

            def scan_dir(dir_path):
                try:
                    for entry in os.scandir(dir_path):
                        if entry.is_file() and os.path.splitext(entry.name)[1].lower() in AUDIO_EXTENSIONS:
                            num, title = parse_track_filename(entry.name)
                            ext = os.path.splitext(entry.name)[1].upper().replace('.', '')
                            try:
                                rel_k = os.path.relpath(entry.path, p).replace("\\", "/").lower()
                            except Exception:
                                rel_k = entry.name.lower()
                            tr_idx = tr_by_rel.get(rel_k) or tr_by_name.get(entry.name.lower())
                            dir_disc = _infer_disc_from_dir_name(os.path.basename(dir_path))
                            d_num = (
                                dir_disc
                                if dir_disc is not None
                                else (getattr(tr_idx, "disc_number", None) if tr_idx else None)
                            ) or 1
                            d_tot = (getattr(tr_idx, "disc_total", None) if tr_idx else None) or 1
                            alb_tracks.append({
                                "track_number": f"{num:02d}" if num else "",
                                "disc_number": max(1, int(d_num)),
                                "disc_total": max(1, int(d_tot)),
                                "title": title,
                                "artist": alb.artist,
                                "album": alb.album,
                                "album_path": p,
                                "year": str(alb.year) if alb.year else "",
                                "genre": alb.genre or "",
                                "duration": (getattr(tr_idx, "duration_str", "") if tr_idx else ""),
                                "bitrate": (getattr(tr_idx, "bitrate_kbps", None) if tr_idx else None),
                                "filepath": entry.path,
                                "format": ext,
                                "stream_url": f"/api/audio/stream-local?path={urllib.parse.quote(entry.path)}",
                                "cover_url": alb_cover_url
                            })
                        elif entry.is_dir() and DISC_SUBFOLDER_RE.match(entry.name):
                            scan_dir(entry.path)
                except Exception:
                    pass

            scan_dir(p)
            max_d_lib = max((t["disc_number"] for t in alb_tracks), default=1)
            if max_d_lib > 1:
                for t in alb_tracks:
                    t["disc_total"] = max(t["disc_total"], max_d_lib)
            alb_tracks.sort(key=lambda t: (int(t.get("disc_number") or 1), int(t["track_number"]) if str(t["track_number"]).isdigit() else 999, t["title"].lower()))

            albums_catalog.append({
                "title": getattr(alb, "album", "") or getattr(alb, "title", ""),
                "artist": alb.artist,
                "path": alb.path,
                "tracks_count": len(alb_tracks),
                "has_cover": bool(alb.cover_file),
                "cover_url": alb_cover_url,
                "year": getattr(alb, "year", None),
                "genre": getattr(alb, "genre", None),
                "source": getattr(alb, "source", "library"),
                "tracks": alb_tracks
            })

    albums_catalog.sort(key=lambda a: ((a["artist"] or "").lower(), (a["title"] or "").lower()))
    total_tracks = sum(len(a["tracks"]) for a in albums_catalog)

    return {
        "albums": albums_catalog,
        "source": source,
        "library_configured": is_lib_configured,
        "total_albums": len(albums_catalog),
        "total_tracks": total_tracks
    }


@router.get("/api/collection/all-tracks")
async def get_all_collection_tracks_endpoint(source: str = Query("library")):
    """
    Retourne la liste plate de tous les morceaux de la collection
    prêts pour lecture instantanée dans la playlist 'Tout'.
    Exécution ultra-rapide (< 60ms) sans I/O Mutagen.
    """
    cat = await get_library_catalog(source=source)
    tracks = []
    for alb in cat.get("albums", []):
        cover = alb.get("cover_url") or "/static/placeholder-cover.svg"
        alb_title = alb.get("title") or ""
        alb_artist = alb.get("artist") or ""
        alb_path = alb.get("path") or ""
        for idx, t in enumerate(alb.get("tracks", [])):
            fp = t.get("filepath", "")
            tracks.append({
                "id": f"collection-{alb_path}-{idx}",
                "type": "audio",
                "title": t.get("title") or f"Piste {idx + 1}",
                "artist": t.get("artist") or alb_artist,
                "album": t.get("album") or alb_title,
                "album_path": alb_path,
                "duration": t.get("duration") or "--:--",
                "duration_seconds": 0,
                "path": fp,
                "filepath": fp,
                "rel_path": fp,
                "stream_url": t.get("stream_url") or f"/api/audio/stream-local?path={urllib.parse.quote(fp)}",
                "cover_url": cover,
                "thumbnail_url": cover,
                "track_number": t.get("track_number") or (idx + 1),
                "disc_number": int(t.get("disc_number") or 1),
                "disc_total": int(t.get("disc_total") or 1),
                "format": t.get("format") or "M4A"
            })
    return {
        "status": "success",
        "tracks": tracks,
        "total": len(tracks),
        "albums_count": len(cat.get("albums", []))
    }


@router.get("/api/library/artist/missing-albums")
async def get_artist_missing_albums(artist_name: str = Query(..., min_length=1), browse_id: Optional[str] = Query(None)):
    """
    Compare la discographie officielle YouTube Music d'un artiste avec la collection locale
    et renvoie la liste des albums manquants avec boutons de téléchargement direct (Gap Finder).
    """
    clean_art = artist_name.strip()
    clean_id = browse_id.strip() if browse_id else None
    res = await find_missing_albums_for_artist(clean_art, clean_id)
    return res


@router.get("/api/library/audit")
async def audit_library_endpoint(library_dir: Optional[str] = Query(None)):
    """Diagnostique la santé de la collection (pollution Topic, jaquettes manquantes, incohérences)."""
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, audit_collection_health, library_dir)
    return res


@router.post("/api/library/harmonize")
async def harmonize_library_endpoint(req: HarmonizeRequest):
    """Applique les corrections d'harmonisation validées par l'utilisateur."""
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, apply_harmonization_fixes, req.fixes)
    return res


@router.post("/api/library/synchronize")
async def synchronize_library_endpoint(
    library_dir: Optional[str] = Query(None),
    is_automatic: bool = Query(True)
):
    """Déclenche une synchronisation et auto-harmonisation Tags -> Fichiers de la collection."""
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, synchronize_collection, library_dir, None, is_automatic)
    return res


@router.post("/api/library/restore-covers")
async def restore_covers_endpoint(req: Optional[RestoreCoversRequest] = None):
    """
    Restaure les jaquettes originales HD depuis YouTube avec 100% de la hauteur préservée
    (zéro rognage vertical) et les réinjecte dans les tags audio.
    """
    if req and req.album_dir and req.album_dir.strip():
        p = Path(req.album_dir.strip())
        if not p.exists() or not p.is_dir():
            raise HTTPException(status_code=404, detail="Dossier d'album introuvable.")
        loop = asyncio.get_event_loop()
        ok = await loop.run_in_executor(None, repair_album_cover, p)
        return {"success": ok, "album": p.name}

    target_dir = req.library_dir if (req and req.library_dir) else None
    res = start_restoration_task(target_dir, broadcast_fn=dispatch_cover_restoration)
    return res


@router.get("/api/library/restore-covers/status")
async def get_restore_covers_status_endpoint():
    """Retourne l'état d'avancement de la restauration des jaquettes."""
    return get_restoration_status()


@router.post("/api/library/restore-covers/cancel")
async def cancel_restore_covers_endpoint():
    """Interrompt la tâche de restauration des jaquettes en cours."""
    cancel_restoration()
    return {"status": "stopping"}


@router.post("/api/library/check-migration")
async def check_migration_endpoint(req: CheckMigrationRequest):
    """Vérifie si des médias sont présents dans l'ancien emplacement lors d'un changement de bibliothèque."""
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, check_migration_needed, req.type, req.new_path)
    return res


@router.post("/api/library/migrate")
async def execute_migration_endpoint(req: ExecuteMigrationRequest):
    """Déplace et organise automatiquement les médias de l'ancien vers le nouveau dossier."""
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, execute_migration, req.type, req.source_path, req.target_path)
    return res


@router.post("/api/library/resolve-export-destination")
async def resolve_export_destination_endpoint(req: ResolveExportDestinationRequest):
    """Prévisualise la destination intelligente avant d'effectuer l'exportation."""
    if not req.album_dir or not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Dossier d'album source requis.")
    p = Path(req.album_dir)
    if not p.exists() or not p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album source introuvable.")
    info = get_album_info(p)
    tracks = info.get("tracks", [])
    is_video = (
        any(Path(t["filepath"]).suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"} for t in tracks)
        or info.get("album_type") == "video"
        or "[vidéo]" in p.name.lower() or "[video]" in p.name.lower()
    )
    is_pl = info.get("is_playlist", False)
    clean_art = clean_artist_name(info["album_artist"] or ("Various Artists" if is_pl else "Artiste Inconnu"))
    album_name = info["album_name"] or p.name

    if is_video:
        from backend.config import DEFAULT_VIDEO_EXPORT_DIR
        video_root = Path(config.video_export_dir or getattr(config, "video_library_dir", "") or DEFAULT_VIDEO_EXPORT_DIR)
        san_art = sanitize_folder_name(clean_art)
        is_concert_dest = (
            "[concert]" in str(p).lower()
            or "concert" in album_name.lower()
            or bool(info.get("is_concert"))
        )
        if is_concert_dest:
            target_dest = video_root / san_art / "Concerts"
        else:
            target_dest = video_root / san_art

        return {
            "dest_dir": str(target_dest.resolve()),
            "artist_folder": san_art,
            "album_folder": "Concerts" if is_concert_dest else "Vidéos",
            "is_video": True,
            "is_smart": False,
            "conflict": False,
            "display_path": f"{target_dest.name} ({'Concerts' if is_concert_dest else 'Clips Vidéo'})"
        }

    is_single = (album_name == "Singles & Rips")

    policy = req.conflict_policy or getattr(config, "smart_export_conflict_policy", "merge")
    res = library_indexer.resolve_smart_export_path(
        artist_name=clean_art,
        album_name=album_name,
        is_single=is_single,
        is_playlist=is_pl,
        conflict_policy=policy
    )
    res["is_video"] = is_video
    return res


def move_to_recycle_bin(target_path: Path) -> bool:
    """Déplace de façon sûre un fichier ou dossier dans la Corbeille Windows."""
    if not target_path.exists():
        return False
    try:
        esc_path = str(target_path.resolve()).replace("'", "''")
        if target_path.is_dir():
            ps_code = f"Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('{esc_path}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
        else:
            ps_code = f"Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('{esc_path}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
        subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        return not target_path.exists()
    except Exception as e:
        logger.warning(f"Erreur PowerShell SendToRecycleBin pour {target_path}: {e}")
        return False


@router.get("/api/library/item-info")
async def get_library_item_info_endpoint(path: str = Query(...)):
    """Retourne la taille, le nombre de fichiers et les informations détaillées d'un élément pour la boîte de dialogue de suppression."""
    from backend.collection_editor import get_delete_preview
    try:
        return get_delete_preview(target_path=path, item_type="album")
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/api/library/trash")
async def trash_library_item_endpoint(req: TrashItemRequest):
    """
    Suppression sécurisée : déplace l'élément spécifié (album, piste ou vidéo)
    vers la Corbeille Windows (ou suppression définitive si demandée) avec cascade complète,
    mise à jour immédiate de l'indexothèque, des playlists et des statistiques d'écoute.
    """
    if not req.path or not req.path.strip():
        raise HTTPException(status_code=400, detail="Chemin requis.")

    from backend.collection_editor import CollectionEditBusyError, delete_collection_entity

    p = Path(req.path).resolve()
    item_type = (req.type or "").strip().lower()
    if not item_type or item_type == "auto":
        if p.is_dir():
            item_type = "album"
        elif p.suffix.lower() in VIDEO_EXTENSIONS:
            item_type = "video"
        elif p.suffix.lower() in AUDIO_EXTENSIONS:
            item_type = "track"
        else:
            item_type = "album"

    try:
        return delete_collection_entity(
            target_path=req.path,
            item_type=item_type,
            permanent=bool(req.permanent),
            already_trashed=bool(req.already_trashed or not p.exists()),
        )
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@router.get("/api/collection/edit/delete-preview")
async def collection_delete_preview_endpoint(
    path: Optional[str] = Query(None),
    type: str = Query("album"),
    artist_name: Optional[str] = Query(None),
):
    from backend.collection_editor import get_delete_preview
    try:
        return get_delete_preview(target_path=path, item_type=type, artist_name=artist_name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/api/collection/edit/delete")
async def collection_delete_endpoint(req: CollectionDeleteRequest):
    from backend.collection_editor import CollectionEditBusyError, delete_collection_entity
    try:
        return delete_collection_entity(
            target_path=req.path,
            item_type=req.type,
            artist_name=req.artist_name,
            permanent=req.permanent,
            already_trashed=req.already_trashed,
        )
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/api/collection/edit/rename-artist")
async def collection_rename_artist_endpoint(req: CollectionRenameArtistRequest):
    from backend.collection_editor import CollectionEditBusyError, rename_collection_artist
    try:
        return rename_collection_artist(req.old_artist, req.new_artist)
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error(f"Erreur rename-artist: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/api/collection/edit/update-album")
async def collection_update_album_endpoint(req: CollectionUpdateAlbumRequest):
    from backend.collection_editor import CollectionEditBusyError, update_and_reorganize_album
    try:
        return update_and_reorganize_album(
            album_dir=req.album_dir,
            title=req.title,
            artist=req.artist,
            year=req.year,
            genre=req.genre,
            album_type=req.album_type,
            tracks=req.tracks,
            allow_merge=req.allow_merge,
            multi_disc=req.multi_disc,
        )
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error(f"Erreur update-album: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/api/collection/edit/reorder-tracks")
async def collection_reorder_tracks_endpoint(req: CollectionReorderTracksRequest):
    from backend.collection_editor import CollectionEditBusyError, reorder_album_tracks_quick
    try:
        return reorder_album_tracks_quick(req.album_dir, req.ordered_filepaths)
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error(f"Erreur reorder-tracks: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/api/collection/edit/update-track")
async def collection_update_track_endpoint(req: CollectionUpdateTrackRequest):
    from backend.collection_editor import CollectionEditBusyError, update_or_move_track
    try:
        return update_or_move_track(
            track_path=req.track_path,
            title=req.title,
            artist=req.artist,
            album_artist=req.album_artist,
            album=req.album,
            track_number=req.track_number,
            year=req.year,
            genre=req.genre,
        )
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error(f"Erreur update-track: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/api/collection/edit/rename-genre")
async def collection_rename_genre_endpoint(req: CollectionRenameGenreRequest):
    from backend.collection_editor import CollectionEditBusyError, rename_collection_genre
    try:
        return rename_collection_genre(req.old_genre, req.new_genre)
    except CollectionEditBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error(f"Erreur rename-genre: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc))


@router.get("/api/library/tree")
async def get_library_tree_endpoint():
    """
    Fournit l'arborescence complète Artistes -> Albums et Vidéos
    pour l'explorateur de collection de l'Atelier.
    """
    artists_map = {}
    for alb in library_indexer.albums:
        art = alb.artist or "Artiste Inconnu"
        if art not in artists_map:
            artists_map[art] = []
        artists_map[art].append({
            "title": getattr(alb, "album", "") or getattr(alb, "title", ""),
            "path": alb.path,
            "tracks_count": getattr(alb, "track_count", 0),
            "year": getattr(alb, "year", None),
            "genre": getattr(alb, "genre", None),
            "has_cover": bool(alb.cover_file),
            "cover_url": _build_cover_url(alb.path, getattr(alb, "cover_file", None), getattr(alb, "mtime", None))
        })

    def _alb_year_key(a):
        y = a.get("year")
        try:
            return (int(str(y).strip()) if y else 9999, (a.get("title") or "").lower())
        except (ValueError, TypeError):
            return (9999, (a.get("title") or "").lower())

    artists_list = []
    for art, albs in sorted(artists_map.items(), key=lambda x: x[0].lower()):
        albs.sort(key=_alb_year_key)
        artists_list.append({
            "name": art,
            "artist": art,
            "albums_count": len(albs),
            "tracks_count": sum(a["tracks_count"] for a in albs),
            "albums": albs
        })

    videos_cat = video_indexer.scan_catalog()
    raw_videos = videos_cat.get("videos", [])
    
    # Grouper les clips vidéo par artiste pour l'arborescence Atelier
    v_artists_map = {}
    for v in raw_videos:
        vart = v.get("artist") or "Clips Divers"
        if vart not in v_artists_map:
            v_artists_map[vart] = []
        v_artists_map[vart].append(v)

    video_tree = []
    for vart, vids in sorted(v_artists_map.items(), key=lambda x: x[0].lower()):
        video_tree.append({
            "artist": vart,
            "name": vart,
            "count": len(vids),
            "videos": vids
        })

    total_albs = len(library_indexer.albums)
    total_vids = len(raw_videos)

    return {
        "library_configured": bool(config.library_dir and os.path.isdir(config.library_dir)),
        "library_dir": config.library_dir,
        "video_dir": str(video_indexer.get_video_dir()),
        "artists": artists_list,
        "music": artists_list,
        "total_artists": len(artists_list),
        "total_albums": total_albs,
        "music_albums_count": total_albs,
        "videos": video_tree,
        "raw_videos": raw_videos,
        "video_artists": videos_cat.get("artists", []),
        "total_videos": total_vids,
        "videos_count": total_vids
    }


@router.get("/api/genres/list")
async def get_library_genres_endpoint():
    """Retourne la liste triée des genres uniquement présents et utilisés dans la collection musicale."""
    import unicodedata
    genres = set()
    albums = library_indexer.get_all_albums() if hasattr(library_indexer, "get_all_albums") else getattr(library_indexer, "albums", [])
    for alb in albums:
        g = alb.get("genre") if isinstance(alb, dict) else getattr(alb, "genre", None)
        if g and str(g).strip():
            genre_name = str(g).strip()
            if genre_name.lower() not in {"inconnu", "unknown", "na", "non classé", "non classe", "music", "musique"}:
                genres.add(genre_name)

    # Récupérer également les genres de morceaux existants enregistrés dans les stats
    try:
        for s in getattr(playback_stats, "_cache", {}).values():
            p = s.get("path")
            if p and Path(p).is_file():
                g = s.get("genre")
                if g and str(g).strip():
                    genre_name = str(g).strip()
                    if genre_name.lower() not in {"inconnu", "unknown", "na", "non classé", "non classe", "music", "musique"}:
                        genres.add(genre_name)
    except Exception:
        pass

    return {"genres": sorted(list(genres), key=lambda s: unicodedata.normalize('NFKD', s).lower())}
