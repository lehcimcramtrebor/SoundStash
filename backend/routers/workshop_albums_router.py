from fastapi import APIRouter
from backend.logger import get_logger
import asyncio
import json
import re
import shutil
import threading
import time
from pathlib import Path
import httpx
from fastapi import HTTPException, Query
from backend.config import config, TEMP_DOWNLOAD_DIR, APP_VERSION
from backend.tagger import get_album_info, uniformize_album, export_album, export_all_temp_albums, delete_temp_album, open_in_explorer, safe_rmtree, get_missing_tracks_details, integrate_substitute_track, save_pending_substitutes, save_editor_draft, clear_editor_draft, clean_artist_name, invalidate_album_cache, sanitize_folder_name, escape_lucene_phrase, escape_lucene_query
from backend.genre_service import detect_genre, clean_term_for_search
from backend.library_indexer import library_indexer, normalize_text
from backend.library_sync import synchronize_collection, heal_imports_folder
from backend.video_indexer import video_indexer
from backend.playlist_manager import playlist_manager
from backend.playback_stats import playback_stats
from backend.ws_manager import dispatch_sync_notification, dispatch_library_updated, dispatch_temp_updated
from backend.schemas import ActionPathRequest, ClearEditorDraftRequest, ExportAllRequest, ExportCustomRequest, ExportRequest, LocalImportRequest, MusicBrainzLookupRequest, MusicBrainzReleaseDetailRequest, ReconstituteRequest, RetagRequest, SaveEditorDraftRequest, SavePendingSubstitutesRequest, SetAlbumTypeRequest
from backend.deps import _get_allowed_media_roots, _is_safe_audio_path, _build_cover_url, _collect_album_media_files, _scan_albums_in_dir, ALL_SUPPORTED_MEDIA, _is_tag_valid

logger = get_logger(__name__)
router = APIRouter()


@router.get("/api/albums")
async def list_albums():
    temp_dir = Path(config.temp_download_dir)
    regular_albums = _scan_albums_in_dir(temp_dir, is_external=False)

    ext_dir = temp_dir / "_external"
    ext_albums = _scan_albums_in_dir(ext_dir, is_external=True) if ext_dir.is_dir() else []

    hors_dir = temp_dir / "_Hors_Analyse"
    hors_count = sum(1 for f in hors_dir.rglob("*") if f.is_file()) if hors_dir.is_dir() else 0

    combined = regular_albums + ext_albums
    combined.sort(key=lambda a: a.get("mtime", 0), reverse=True)
    return {
        "temp_albums": combined,
        "external_count": len(ext_albums),
        "hors_analyse_count": hors_count,
        "hors_analyse_dir": str(hors_dir.resolve()) if hors_dir.exists() else str(hors_dir)
    }


@router.get("/api/albums/external")
async def list_external_albums():
    """
    Scanne le dossier temp_downloads/_external pour les téléchargements tiers
    et les imports locaux. Vérifie la complétude des tags (Artiste & Titre requis pour la bibliothèque).
    """
    temp_dir = Path(config.temp_download_dir)
    ext_dir = temp_dir / "_external"
    hors_dir = temp_dir / "_Hors_Analyse"

    hors_count = 0
    if hors_dir.exists():
        hors_count = sum(1 for f in hors_dir.rglob("*") if f.is_file())

    ext_dir.mkdir(parents=True, exist_ok=True)
    hors_dir.mkdir(parents=True, exist_ok=True)

    albums = []
    for item in ext_dir.iterdir():
        if item.is_dir():
            if item.name.startswith("."):
                continue
            media_files = _collect_album_media_files(item, ALL_SUPPORTED_MEDIA)
            if not media_files:
                for sub in item.iterdir():
                    if sub.is_dir() and not sub.name.startswith("."):
                        sub_media = _collect_album_media_files(sub, ALL_SUPPORTED_MEDIA)
                        if sub_media:
                            info = get_album_info(sub)
                            art = (info.get("album_artist") or "").strip()
                            alb = (info.get("album_name") or "").strip()
                            is_valid, missing = _is_tag_valid(art, alb)
                            albums.append({
                                "name": f"{item.name} / {sub.name}",
                                "title": alb or sub.name,
                                "artist": art or "Artiste inconnu",
                                "path": str(sub.resolve()),
                                "track_count": len(sub_media),
                                "has_cover": bool(info.get("cover_art")),
                                "cover_url": _build_cover_url(sub, mtime=sub.stat().st_mtime),
                                "is_ready_for_library": is_valid,
                                "missing_tags": missing,
                                "mtime": sub.stat().st_mtime
                            })
            else:
                info = get_album_info(item)
                art = (info.get("album_artist") or "").strip()
                alb = (info.get("album_name") or "").strip()
                is_valid, missing = _is_tag_valid(art, alb)
                albums.append({
                    "name": item.name,
                    "title": alb or item.name,
                    "artist": art or "Artiste inconnu",
                    "path": str(item.resolve()),
                    "track_count": len(media_files),
                    "has_cover": bool(info.get("cover_art")),
                    "cover_url": _build_cover_url(item, mtime=item.stat().st_mtime),
                    "is_ready_for_library": is_valid,
                    "missing_tags": missing,
                    "mtime": item.stat().st_mtime
                })
        elif item.is_file() and item.suffix.lower() in ALL_SUPPORTED_MEDIA:
            folder = ext_dir / sanitize_folder_name(item.stem)
            folder.mkdir(parents=True, exist_ok=True)
            try:
                dest = folder / item.name
                shutil.move(str(item), str(dest))
                info = get_album_info(folder)
                art = (info.get("album_artist") or "").strip()
                alb = (info.get("album_name") or "").strip()
                is_valid, missing = _is_tag_valid(art, alb)
                albums.append({
                    "name": folder.name,
                    "title": alb or folder.name,
                    "artist": art or "Artiste inconnu",
                    "path": str(folder.resolve()),
                    "track_count": 1,
                    "has_cover": bool(info.get("cover_art")),
                    "cover_url": _build_cover_url(folder, mtime=folder.stat().st_mtime),
                    "is_ready_for_library": is_valid,
                    "missing_tags": missing,
                    "mtime": folder.stat().st_mtime
                })
            except Exception as e:
                logger.warning(f"Auto-wrap external file {item}: {e}")

    albums.sort(key=lambda a: a["mtime"], reverse=True)
    return {
        "external_albums": albums,
        "hors_analyse_count": hors_count,
        "external_dir": str(ext_dir.resolve()),
        "hors_analyse_dir": str(hors_dir.resolve())
    }


@router.post("/api/library/import-local")
async def import_local_endpoint(req: LocalImportRequest):
    """
    Importe des fichiers ou dossiers locaux.
    Copie quasi-instantanément ce qui est fourni tel quel dans le sas '_imports'
    à la racine de la collection musicale configurée (ou dossier temporaire en repli).
    Déclenche ensuite la synchronisation asynchrone qui organise, tague et classe
    les morceaux dans 'Artiste / Album / XX - Titre.ext'.
    """
    if not req.paths:
        raise HTTPException(status_code=400, detail="Aucun chemin fourni pour l'import.")

    # Déterminer la racine cible de la collection musicale
    lib_dir = Path(config.library_dir) if (config.library_dir and Path(config.library_dir).is_dir()) else None
    if not lib_dir:
        lib_dir = Path(config.temp_download_dir)

    imports_dir = lib_dir / "_imports"
    imports_dir.mkdir(parents=True, exist_ok=True)

    copied_items = 0

    for path_str in req.paths:
        p = Path(path_str.strip('"\' '))
        if not p.exists():
            continue

        try:
            if p.is_file():
                dest = imports_dir / p.name
                if dest.exists() and dest.resolve() != p.resolve():
                    dest = imports_dir / f"{p.stem}_{int(time.time() * 1000) % 100000}{p.suffix}"
                if dest.resolve() != p.resolve():
                    shutil.copy2(str(p), str(dest))
                copied_items += 1

            elif p.is_dir():
                target_folder = imports_dir / (sanitize_folder_name(req.target_folder_name) if req.target_folder_name else p.name)
                if target_folder.exists() and target_folder.resolve() != p.resolve():
                    target_folder = imports_dir / f"{target_folder.name}_{int(time.time() * 1000) % 100000}"
                target_folder.mkdir(parents=True, exist_ok=True)
                shutil.copytree(str(p), str(target_folder), dirs_exist_ok=True)
                copied_items += 1
        except Exception as e:
            logger.error(f"Erreur copie locale vers _imports pour '{p}': {e}", exc_info=True)

    # Déclencher immédiatement le traitement prioritaire du sas _imports puis la veille de fond
    def _run_priority_import_sync():
        try:
            # 1. Priorité absolue : extraction, classement et indexation immédiate de _imports (~2ms)
            heal_imports_folder(lib_dir, notify_cb=dispatch_sync_notification)

            # 2. Synchronisation globale en tâche de fond pour l'intégrité du reste de la collection
            synchronize_collection(library_dir=str(lib_dir), is_automatic=True)
        except Exception as err:
            logger.error(f"Erreur synchronisation prioritaire post-import _imports : {err}", exc_info=True)

    threading.Thread(target=_run_priority_import_sync, daemon=True).start()

    msg = f"{copied_items} élément(s) déposé(s) dans _imports. Intégration prioritaire en cours..."
    return {
        "success": True,
        "imported_count": copied_items,
        "staging_dir": str(imports_dir.resolve()),
        "message": msg
    }


@router.post("/api/album/export-custom")
async def export_custom_endpoint(req: ExportCustomRequest):
    """
    Exporte un album ou dossier temporaire vers n'importe quel emplacement spécifié par l'utilisateur
    (clé USB, bureau, dossier personnalisé, etc.).
    """
    if not req.source_path or not req.target_dir:
        raise HTTPException(status_code=400, detail="Chemin source et dossier cible requis.")
    src = Path(req.source_path).resolve()
    tgt = Path(req.target_dir).resolve()
    if not src.exists():
        raise HTTPException(status_code=404, detail="Dossier source introuvable.")
    if not _is_safe_audio_path(src, include_video=True) or src in _get_allowed_media_roots(include_video=True):
        raise HTTPException(status_code=403, detail="Source non autorisée pour l'exportation personnalisée.")
    if not tgt.exists() or not tgt.is_dir():
        raise HTTPException(status_code=400, detail="Dossier cible introuvable ou inaccessible.")
    if src == tgt or src in tgt.parents:
        raise HTTPException(status_code=400, detail="Le dossier cible ne peut pas être identique à la source ni situé à l'intérieur de celle-ci.")

    dest_folder = tgt / src.name
    if dest_folder.exists():
        dest_folder = tgt / f"{src.name}_{int(time.time())}"

    try:
        shutil.copytree(str(src), str(dest_folder))
        if req.delete_source and dest_folder.exists():
            safe_rmtree(src)
            dispatch_library_updated()
        return {
            "success": True,
            "target_path": str(dest_folder),
            "message": f"Exporté avec succès vers {dest_folder.name}"
        }
    except Exception as e:
        logger.error(f"Erreur export custom : {e}")
        raise HTTPException(status_code=500, detail=f"Erreur lors de l'exportation personnalisée : {str(e)}")


@router.get("/api/genre/detect")
async def detect_genre_endpoint(
    artist: str = Query(..., min_length=1),
    title: str = Query(..., min_length=1),
    is_album: bool = Query(False)
):
    genre = await detect_genre(artist=artist, title_or_album=title, is_album=is_album)
    return {"success": True, "genre": genre}


@router.get("/api/audio/album-info")
@router.get("/api/album/info")
async def get_album_details(path: str = Query(...), force: bool = Query(False)):
    if not path.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(path)
    if not album_p.exists():
        from backend.video_indexer import video_indexer
        v_dir = video_indexer.get_video_dir()
        if (v_dir / path).exists():
            album_p = v_dir / path
        elif config.library_dir and (Path(config.library_dir) / path).exists():
            album_p = Path(config.library_dir) / path
        elif config.temp_download_dir and (Path(config.temp_download_dir) / path).exists():
            album_p = Path(config.temp_download_dir) / path

    if not album_p.exists():
        # Repli intelligent : chercher si le dossier a été renommé ou existe sous une variante dans le même dossier parent
        parent_p = album_p.parent
        if parent_p.exists() and parent_p.is_dir():
            target_norm = normalize_text(album_p.name)
            for sub in parent_p.iterdir():
                if sub.is_dir() and (normalize_text(sub.name) == target_norm or target_norm in normalize_text(sub.name)):
                    album_p = sub
                    break
        if not album_p.exists():
            raise HTTPException(status_code=404, detail="Dossier ou fichier introuvable")

    if force:
        from backend.tagger import invalidate_album_cache
        invalidate_album_cache(album_p)

    return get_album_info(album_p)


@router.post("/api/album/retag")
async def retag_album(req: RetagRequest):
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(req.album_dir)
    if not album_p.exists():
        from backend.video_indexer import video_indexer
        v_dir = video_indexer.get_video_dir()
        if (v_dir / req.album_dir).exists():
            album_p = v_dir / req.album_dir
        elif config.library_dir and (Path(config.library_dir) / req.album_dir).exists():
            album_p = Path(config.library_dir) / req.album_dir
        elif config.temp_download_dir and (Path(config.temp_download_dir) / req.album_dir).exists():
            album_p = Path(config.temp_download_dir) / req.album_dir
        elif TEMP_DOWNLOAD_DIR and (Path(TEMP_DOWNLOAD_DIR) / req.album_dir).exists():
            album_p = Path(TEMP_DOWNLOAD_DIR) / req.album_dir
    if not album_p.exists():
        raise HTTPException(status_code=404, detail="Dossier ou fichier introuvable")

    resolved_p = album_p.resolve()
    allowed_roots = _get_allowed_media_roots(include_video=True)
    if not _is_safe_audio_path(resolved_p, include_video=True) or resolved_p in allowed_roots:
        raise HTTPException(status_code=403, detail="Chemin hors des dossiers médias autorisés")

    temp_roots = []
    for raw_t in (config.temp_download_dir, TEMP_DOWNLOAD_DIR):
        if raw_t:
            try:
                tp = Path(raw_t).resolve()
                if tp not in temp_roots:
                    temp_roots.append(tp)
            except Exception:
                pass
    is_in_temp = any(resolved_p.is_relative_to(tr) for tr in temp_roots)

    lib_roots = []
    for raw_l in (config.library_dir, config.export_dir):
        if raw_l and Path(raw_l).exists():
            try:
                lp = Path(raw_l).resolve()
                if lp not in lib_roots and not any(lp == tr for tr in temp_roots):
                    lib_roots.append(lp)
            except Exception:
                pass
    is_in_collection = any(resolved_p.is_relative_to(lr) for lr in lib_roots)

    def _execute_retag():
        from backend.library_sync import suspend_library_watcher
        ctx = suspend_library_watcher() if is_in_collection else None
        if ctx is not None:
            ctx.__enter__()
        try:
            return uniformize_album(
                album_dir=album_p,
                custom_album=req.custom_album,
                custom_artist=clean_artist_name(req.custom_artist) if req.custom_artist else None,
                custom_year=req.custom_year,
                custom_genre=req.custom_genre,
                rename_files=req.rename_files,
                naming_pattern=req.naming_pattern,
                clean_titles=req.clean_titles,
                custom_tracks=req.custom_tracks,
                is_playlist=req.is_playlist,
                custom_album_type=req.custom_album_type,
                allow_dedup=False,
                manual_edit=True,
                multi_disc=req.multi_disc,
            )
        finally:
            if ctx is not None:
                ctx.__exit__(None, None, None)

    res = await asyncio.to_thread(_execute_retag)
    if res.get("success"):
        new_album_dir = Path(res.get("album_dir", album_p))
        clear_editor_draft(album_p)
        clear_editor_draft(new_album_dir)
        invalidate_album_cache(album_p)
        invalidate_album_cache(new_album_dir)
        try:
            f_map = res.get("file_mappings") or {}
            if f_map:
                meta_upd = {
                    old_fp: {
                        "artist": res.get("album_artist") or "",
                        "album": res.get("album") or "",
                        "album_title": res.get("album") or "",
                        "genre": res.get("genre") or "",
                    }
                    for old_fp in f_map
                }
                playlist_manager.remap_file_paths(f_map, meta_upd)
                playback_stats.remap_file_paths(f_map, meta_upd)
            if str(new_album_dir.resolve()).lower() != str(resolved_p).lower():
                playback_stats.remap_album_paths(album_p, new_album_dir)
                playlist_manager.remap_album_paths(album_p, new_album_dir)
        except Exception as e:
            logger.warning(f"Erreur remappage après retag : {e}")

        if is_in_collection and config.library_dir and Path(config.library_dir).exists():
            try:
                lib_root = Path(config.library_dir).resolve()
                if new_album_dir.resolve().is_relative_to(lib_root) or resolved_p.is_relative_to(lib_root):
                    if new_album_dir.resolve() != resolved_p:
                        library_indexer.remove_album_by_path(album_p)
                    library_indexer.add_or_update_album(new_album_dir)
            except Exception as e:
                logger.warning(f"Erreur mise à jour indexothèque après retag : {e}")

        try:
            if is_in_temp and not is_in_collection:
                dispatch_temp_updated()
            else:
                dispatch_library_updated()
        except Exception:
            pass

    return res


@router.post("/api/album/set-type")
async def set_album_type_endpoint(req: SetAlbumTypeRequest):
    """
    Définit ou réinitialise manuellement le type d'un album (.album_type).
    """
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin requis")
    p = Path(req.album_dir)
    if not p.exists():
        raise HTTPException(status_code=404, detail="Dossier ou fichier introuvable")
    target_dir = p.parent if p.is_file() else p
    type_file = target_dir / ".album_type"
    cat = (req.album_type or "").strip().lower()
    if cat in ("album", "single", "rip", "playlist", "concert", "video", "clip"):
        try:
            type_file.write_text("video" if cat == "clip" else cat, encoding="utf-8")
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Erreur écriture : {e}")
    elif cat == "auto":
        if type_file.exists():
            try:
                type_file.unlink()
            except Exception as e:
                raise HTTPException(status_code=500, detail=f"Erreur suppression : {e}")
    else:
        raise HTTPException(status_code=400, detail=f"Type invalide : {cat}")

    invalidate_album_cache(target_dir)
    if config.library_dir and Path(config.library_dir).exists():
        try:
            library_indexer.add_or_update_album(target_dir)
        except Exception:
            pass

    try:
        dispatch_library_updated()
    except Exception:
        pass

    return {"success": True, "album_type": cat}


@router.post("/api/album/save-draft")
async def save_editor_draft_endpoint(req: SaveEditorDraftRequest):
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(req.album_dir)
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable")
    loop = asyncio.get_event_loop()
    return await loop.run_in_executor(None, save_editor_draft, album_p, req.draft)


@router.post("/api/album/clear-draft")
async def clear_editor_draft_endpoint(req: ClearEditorDraftRequest):
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(req.album_dir)
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable")
    loop = asyncio.get_event_loop()
    return await loop.run_in_executor(None, clear_editor_draft, album_p)


@router.get("/api/album/missing-details")
async def get_album_missing_details(path: str = Query(...)):
    if not path.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(path)
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable")
    loop = asyncio.get_event_loop()
    return await loop.run_in_executor(None, get_missing_tracks_details, album_p)


@router.post("/api/album/save-pending-substitutes")
async def save_pending_substitutes_endpoint(req: SavePendingSubstitutesRequest):
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(req.album_dir)
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable")
    loop = asyncio.get_event_loop()
    return await loop.run_in_executor(None, save_pending_substitutes, album_p, req.substitutes)


@router.post("/api/album/reconstitute")
async def reconstitute_album(req: ReconstituteRequest):
    if not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Chemin d'album requis")
    album_p = Path(req.album_dir)
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable")

    if not req.substitutes:
        return {"success": False, "message": "Aucun substitut fourni"}

    info = get_album_info(album_p)
    total_tracks = info.get("max_track") or len(info.get("tracks", []))
    album_name = req.custom_album or info.get("album_name")
    album_artist = clean_artist_name(req.custom_artist or info.get("album_artist"))
    year = req.custom_year or info.get("year")
    genre = req.custom_genre or info.get("genre")

    loop = asyncio.get_event_loop()
    results = []
    for sub in req.substitutes:
        def do_integrate():
            return integrate_substitute_track(
                album_dir=album_p,
                track_number=sub.track_number,
                total_tracks=total_tracks,
                video_id=sub.video_id,
                title=sub.title,
                artist=sub.artist,
                album_name=album_name,
                album_artist=album_artist,
                year=year,
                genre=genre
            )
        res = await loop.run_in_executor(None, do_integrate)
        results.append(res)

    # Nettoyer les substituts intégrés du fichier de persistance .reconstitute_pending.json
    integrated_nums = {sub.track_number for sub in req.substitutes}
    pending_file = album_p / ".reconstitute_pending.json"
    if pending_file.exists():
        try:
            with open(pending_file, "r", encoding="utf-8") as pf:
                cur_pending = json.load(pf)
            new_pending = {k: v for k, v in cur_pending.items() if int(k) not in integrated_nums}
            if new_pending:
                with open(pending_file, "w", encoding="utf-8") as pf:
                    json.dump(new_pending, pf, ensure_ascii=False, indent=2)
            else:
                pending_file.unlink()
        except Exception:
            pass

    updated_info = get_album_info(album_p)
    remaining_missing = len(updated_info.get("missing_tracks", []))

    if any(r.get("success") for r in results):
        try:
            invalidate_album_cache(album_p)
            library_indexer.add_or_update_album(album_p)
            dispatch_library_updated()
        except Exception as e:
            logger.warning(f"Erreur actualisation après reconstitution : {e}")

    return {
        "success": all(r.get("success") for r in results),
        "results": results,
        "remaining_missing": remaining_missing,
        "album": updated_info
    }


RESERVED_TEMP_CLEANUP_EXCLUDES = {
    "_external", "_hors_analyse", "updates", "previews", ".downloading", ".cache", "cache", "_cache"
}


def _is_reserved_or_hidden_temp_entry(item: Path) -> bool:
    name = item.name
    return name.startswith(".") or name.lower() in RESERVED_TEMP_CLEANUP_EXCLUDES


def purge_all_temp_files():
    temp_dir = Path(config.temp_download_dir)
    if temp_dir.exists():
        for item in temp_dir.iterdir():
            if _is_reserved_or_hidden_temp_entry(item):
                continue
            try:
                if item.is_dir():
                    safe_rmtree(item)
                elif item.is_file():
                    item.unlink()
            except Exception as e:
                logger.warning(f"Erreur purge temp {item}: {e}")


@router.post("/api/album/export")
async def export_album_endpoint(req: ExportRequest):
    if not req.album_dir or not req.album_dir.strip():
        raise HTTPException(status_code=400, detail="Dossier d'album source invalide ou vide.")
    album_p = Path(req.album_dir)
    temp_dir = Path(config.temp_download_dir).resolve()
    resolved_album = album_p.resolve()
    if resolved_album == temp_dir or not resolved_album.is_relative_to(temp_dir):
        raise HTTPException(status_code=400, detail="Seuls les sous-dossiers du dossier temporaire peuvent être exportés.")
    if not album_p.exists() or not album_p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album source introuvable.")

    if "_external" in str(album_p.resolve()):
        art = (req.custom_artist or "").strip()
        alb = (req.custom_album or "").strip()
        if not art or not alb:
            info = get_album_info(album_p)
            if not art:
                art = (info.get("album_artist") or "").strip()
            if not alb:
                alb = (info.get("album_name") or "").strip()
        valid, missing = _is_tag_valid(art, alb)
        if not valid:
            raise HTTPException(
                status_code=400,
                detail=f"Tags obligatoires manquants : L'Artiste et le Titre de l'album doivent être renseignés pour exporter vers la bibliothèque musicale (manquant : {' & '.join(missing)})."
            )

    try:
        target_base = Path(req.target_base_dir) if req.target_base_dir else None
        res = await asyncio.to_thread(
            export_album,
            album_dir=album_p,
            target_base_dir=target_base,
            delete_temp=req.delete_temp,
            custom_album=req.custom_album,
            custom_artist=clean_artist_name(req.custom_artist) if req.custom_artist else None,
            custom_year=req.custom_year,
            custom_genre=req.custom_genre,
            custom_tracks=req.custom_tracks,
            is_playlist=req.is_playlist,
            is_concert=req.is_concert,
            conflict_policy=req.conflict_policy,
            conflict_strategy=req.conflict_strategy,
            replace_target=req.replace_target,
            custom_album_type=req.custom_album_type,
            skip_uniformize=bool(req.skip_uniformize),
        )
        # export_album() met déjà à jour library_indexer et supprime le dossier source uniquement si copy_errors == 0
        if res.get("success"):
            dispatch_library_updated()
            if req.delete_temp:
                dispatch_temp_updated()
        return res
    except Exception as e:
        return {"success": False, "message": f"Erreur lors de l'export : {str(e)}"}


@router.delete("/api/album/temp")
async def delete_temp_endpoint(req: ActionPathRequest):
    if not req.path or not req.path.strip():
        raise HTTPException(status_code=400, detail="Chemin requis.")
    album_p = Path(req.path)
    temp_dir = Path(config.temp_download_dir).resolve()
    resolved_album = album_p.resolve()
    ext_dir = (temp_dir / "_external").resolve()
    hors_dir = (temp_dir / "_Hors_Analyse").resolve()
    staging_dir = (temp_dir / ".downloading").resolve()
    if (
        resolved_album in (temp_dir, ext_dir, hors_dir, staging_dir)
        or resolved_album.is_relative_to(staging_dir)
        or not resolved_album.is_relative_to(temp_dir)
    ):
        raise HTTPException(status_code=400, detail="Seuls les sous-dossiers d'albums temporaires peuvent être supprimés.")
    
    res = delete_temp_album(album_p)
    if res.get("success"):
        dispatch_temp_updated()
    return res


@router.delete("/api/album/exported")
async def delete_exported_album_endpoint(req: ActionPathRequest):
    album_p = Path(req.path).resolve()
    export_dir = Path(config.export_dir).resolve()
    video_export_dir = Path(config.video_export_dir).resolve()
    is_in_music = album_p.is_relative_to(export_dir)
    is_in_video = album_p.is_relative_to(video_export_dir)
    if not (is_in_music or is_in_video):
        raise HTTPException(status_code=400, detail="Le dossier n'est pas dans le dossier d'exportation.")

    if album_p.exists() and album_p.is_dir():
        try:
            safe_rmtree(album_p)
            # Si le dossier parent (Artiste) est maintenant vide, on le supprime aussi
            parent = album_p.parent
            base_dir = video_export_dir if is_in_video else export_dir
            if parent != base_dir and parent.exists() and not any(parent.iterdir()):
                safe_rmtree(parent)

            # Mise à jour immédiate de l'indexothèque et purge des statistiques pour fichiers supprimés
            try:
                if is_in_video and hasattr(video_indexer, "scan"):
                    video_indexer.scan()
                elif hasattr(library_indexer, "scan"):
                    library_indexer.scan(force=True)
            except Exception as e:
                logger.warning(f"Erreur re-scan post suppression album : {e}")

            try:
                playback_stats.prune_missing_files()
            except Exception:
                pass

            dispatch_library_updated()
            return {"success": True, "message": "Album exporté supprimé avec succès."}
        except Exception as e:
            return {"success": False, "message": str(e)}
    return {"success": False, "message": "Dossier introuvable."}


@router.post("/api/exported/clear")
async def clear_all_exported_endpoint():
    export_dir = Path(config.export_dir).resolve()
    if not export_dir.exists():
        return {"success": True, "message": "Le dossier d'exportation n'existe pas."}
    
    deleted_count = 0
    try:
        for item in export_dir.iterdir():
            if item.is_dir():
                safe_rmtree(item)
                deleted_count += 1
            elif item.is_file():
                item.unlink()
                deleted_count += 1

        try:
            if hasattr(library_indexer, "scan"):
                library_indexer.scan(force=True)
            if hasattr(video_indexer, "scan"):
                video_indexer.scan()
        except Exception:
            pass

        try:
            playback_stats.prune_missing_files()
        except Exception:
            pass

        dispatch_library_updated()
        return {"success": True, "deleted_count": deleted_count, "message": f"{deleted_count} élément(s) supprimé(s) du dossier d'exportation."}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Erreur lors du nettoyage : {str(e)}")


@router.post("/api/temp/clear")
async def clear_all_temp_endpoint():
    target_dirs = []
    if config.temp_download_dir:
        p = Path(config.temp_download_dir).resolve()
        if p not in target_dirs:
            target_dirs.append(p)
    if TEMP_DOWNLOAD_DIR:
        p = TEMP_DOWNLOAD_DIR.resolve()
        if p not in target_dirs:
            target_dirs.append(p)

    deleted_count = 0
    try:
        for t_dir in target_dirs:
            if not t_dir.exists():
                continue
            for item in t_dir.iterdir():
                if _is_reserved_or_hidden_temp_entry(item):
                    continue
                if item.is_dir():
                    safe_rmtree(item)
                    deleted_count += 1
                elif item.is_file():
                    item.unlink()
                    deleted_count += 1
        dispatch_temp_updated()
        return {"success": True, "deleted_count": deleted_count, "message": f"{deleted_count} élément(s) supprimé(s) du dossier temporaire."}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Erreur lors du nettoyage : {str(e)}")


@router.post("/api/temp/export-all")
async def export_all_temp_endpoint(req: ExportAllRequest):
    target_base = Path(req.target_base_dir) if req.target_base_dir else None
    temp_dir = Path(config.temp_download_dir)
    res = await asyncio.to_thread(
        export_all_temp_albums,
        temp_base_dir=temp_dir,
        target_base_dir=target_base,
        delete_temp=req.delete_temp,
        conflict_policy=req.conflict_policy
    )
    if res.get("success") or res.get("exported_albums_count", 0) > 0:
        dispatch_library_updated()
        if req.delete_temp:
            dispatch_temp_updated()
    return res


@router.post("/api/album/open-folder")
async def open_folder_endpoint(req: ActionPathRequest):
    if not req.path.strip():
        raise HTTPException(status_code=400, detail="Chemin requis.")
    success = open_in_explorer(req.path)
    if not success:
        raise HTTPException(status_code=500, detail="Impossible d'ouvrir l'explorateur.")
    return {"success": True}


@router.post("/api/musicbrainz/search")
async def musicbrainz_search_releases(req: MusicBrainzLookupRequest):
    """
    Recherche les éditions (releases) d'un album sur MusicBrainz avec score, pays, date et nombre de pistes.
    Permet à l'utilisateur de choisir l'édition souhaitée si nécessaire.
    """
    headers = {"User-Agent": f"SoundStash/{APP_VERSION} (contact@soundstash.local)"}
    search_url = "https://musicbrainz.org/ws/2/release/"
    core_album = clean_term_for_search(req.album) or req.album
    clean_art = clean_term_for_search(req.artist) or req.artist
    
    core_album = core_album.strip()
    clean_art = clean_art.strip()
    core_album_safe = escape_lucene_phrase(core_album)
    clean_art_safe = escape_lucene_phrase(clean_art)
    logger.info(f"[MusicBrainz Search] Requête reçue : album='{req.album}' -> '{core_album}', artiste='{req.artist}' -> '{clean_art}', pistes={req.expected_track_count}")

    # Stratégie multicandidats inspirée de tagger.py
    query_candidates = []
    if core_album_safe and clean_art_safe:
        query_candidates.append(f'release:"{core_album_safe}" AND artist:"{clean_art_safe}"')
    if core_album_safe:
        query_candidates.append(f'release:"{core_album_safe}"')
    if clean_art_safe and not core_album_safe:
        query_candidates.append(f'artist:"{clean_art_safe}"')

    # Recherche souple par termes simples (sans guillemets stricts)
    target_clean = escape_lucene_query(re.sub(r'[^\w\s]', ' ', core_album).strip())
    art_clean = escape_lucene_query(re.sub(r'[^\w\s]', ' ', clean_art).strip())
    if target_clean and art_clean:
        query_candidates.append(f'release:({target_clean}) AND artist:({art_clean})')
    elif target_clean:
        query_candidates.append(f'release:({target_clean})')

    try:
        releases = []
        async with httpx.AsyncClient(timeout=10.0) as client:
            for q_str in query_candidates:
                params = {
                    "query": q_str,
                    "fmt": "json",
                    "limit": 8
                }
                try:
                    r = await client.get(search_url, params=params, headers=headers)
                    if r.status_code in (429, 503):
                        await asyncio.sleep(1.1)
                        r = await client.get(search_url, params=params, headers=headers)
                    if r.status_code == 200:
                        cur_releases = r.json().get("releases", [])
                        if cur_releases:
                            releases = cur_releases
                            logger.info(f"[MusicBrainz Search] {len(releases)} édition(s) trouvée(s) avec : '{q_str}'")
                            break
                except Exception as q_err:
                    logger.warning(f"[MusicBrainz Search] Erreur requête '{q_str}' : {q_err}")

            if not releases:
                logger.info(f"[MusicBrainz Search] Aucune édition trouvée pour '{core_album}' / '{clean_art}'")
                return {"success": False, "message": f"Aucun album trouvé sur MusicBrainz pour « {core_album} »."}

            candidate_list = []
            for rel in releases:
                date_str = rel.get("date") or ""
                year_str = date_str[:4] if len(date_str) >= 4 else ""
                media_list = rel.get("media", [])
                medium_count = len(media_list)
                trk_count = rel.get("track-count") or sum(m.get("track-count", 0) for m in media_list)
                
                # Artiste principal du release
                rel_artists = rel.get("artist-credit", [])
                rel_artist_str = ""
                for c in rel_artists:
                    if isinstance(c, dict):
                        name = c.get("name") or c.get("artist", {}).get("name", "")
                        rel_artist_str += name + c.get("joinphrase", "")
                
                candidate_list.append({
                    "id": rel.get("id"),
                    "title": rel.get("title", ""),
                    "artist": rel_artist_str.strip() or req.artist,
                    "date": date_str,
                    "year": year_str,
                    "country": rel.get("country", ""),
                    "status": rel.get("status", "Official"),
                    "score": rel.get("score", 0),
                    "track_count": trk_count,
                    "medium_count": medium_count,
                    "disambiguation": rel.get("disambiguation", "")
                })

            # Trier par correspondance avec expected_track_count si fourni, puis par score
            if req.expected_track_count and req.expected_track_count > 0:
                candidate_list.sort(key=lambda x: (
                    abs(x["track_count"] - req.expected_track_count) if x["track_count"] > 0 else 999,
                    -int(x["score"] or 0)
                ))
            else:
                candidate_list.sort(key=lambda x: -int(x["score"] or 0))

            return {
                "success": True,
                "releases": candidate_list
            }
    except httpx.TimeoutException:
        return {"success": False, "message": "Délai d'attente MusicBrainz dépassé."}
    except Exception as e:
        return {"success": False, "message": f"Erreur de recherche MusicBrainz: {str(e)}"}


@router.post("/api/musicbrainz/release-detail")
async def musicbrainz_release_detail(req: MusicBrainzReleaseDetailRequest):
    """
    Récupère le détail complet d'une édition MusicBrainz :
    - Album et Artiste
    - Année
    - Pistes ordonnées et numérotées à la suite (Multi-CD aplatis : 1, 2, ... N)
    - Titres officiels, artistes individuels et featurings
    - Détection complémentaire du Genre musical
    """
    headers = {"User-Agent": f"SoundStash/{APP_VERSION} (contact@soundstash.local)"}
    detail_url = f"https://musicbrainz.org/ws/2/release/{req.release_id}"
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            r = await client.get(
                detail_url,
                params={"inc": "recordings+artist-credits+release-groups+genres", "fmt": "json"},
                headers=headers
            )
            r.raise_for_status()
            detail = r.json()

        release_title = detail.get("title", "") or req.album_fallback
        date_str = detail.get("date") or ""
        year_str = date_str[:4] if len(date_str) >= 4 else ""

        # Extraction de l'artiste d'album principal
        album_artist_str = ""
        for c in detail.get("artist-credit", []):
            if isinstance(c, dict):
                name = c.get("name") or c.get("artist", {}).get("name", "")
                album_artist_str += name + c.get("joinphrase", "")
        album_artist_str = album_artist_str.strip() or req.artist_fallback

        # Aplatissement continu multi-disques (Medium 1, Medium 2, ... -> 1..N)
        tracks = []
        track_credits = {}
        position_offset = 0

        for medium in detail.get("media", []):
            for trk in medium.get("tracks", []):
                pos = trk.get("position", 0) + position_offset
                rec = trk.get("recording", {})
                track_title = trk.get("title") or rec.get("title", "")
                
                # Crédits artistes de la piste
                credits = trk.get("artist-credit", []) or rec.get("artist-credit", [])
                trk_artist = ""
                for c in credits:
                    if isinstance(c, dict):
                        name = c.get("name") or c.get("artist", {}).get("name", "")
                        trk_artist += name + c.get("joinphrase", "")
                trk_artist = trk_artist.strip() or album_artist_str

                # Durée
                length_ms = trk.get("length") or rec.get("length") or 0
                dur_str = ""
                if length_ms > 0:
                    total_sec = round(length_ms / 1000)
                    dur_str = f"{total_sec // 60}:{total_sec % 60:02d}"

                track_item = {
                    "position": pos,
                    "track_number": f"{pos:02d}",
                    "title": track_title.strip(),
                    "artist": trk_artist,
                    "duration": dur_str
                }
                tracks.append(track_item)
                track_credits[str(pos)] = trk_artist

            # Décalage continu pour le disque suivant
            position_offset += medium.get("track-count", len(medium.get("tracks", [])))

        # Détection du genre musical via le service SoundStash (Apple Music / Cache)
        detected_genre = ""
        try:
            detected_genre = await detect_genre(album_artist_str, release_title, is_album=True) or ""
        except Exception:
            pass

        return {
            "success": True,
            "release_id": req.release_id,
            "title": release_title,
            "artist": album_artist_str,
            "year": year_str,
            "genre": detected_genre,
            "tracks": tracks,
            "track_credits": track_credits,
            "total_tracks": len(tracks)
        }
    except httpx.TimeoutException:
        return {"success": False, "message": "Délai d'attente MusicBrainz dépassé."}
    except Exception as e:
        logger.error(f"Erreur musicbrainz_release_detail: {e}", exc_info=True)
        return {"success": False, "message": f"Erreur lors de la récupération des détails : {str(e)}"}


@router.post("/api/musicbrainz/lookup")
async def musicbrainz_lookup(req: MusicBrainzLookupRequest):
    """
    Rétro-compatibilité : Interroge MusicBrainz pour obtenir les crédits d'artistes par piste d'un album.
    Retourne un dict { position: artist_credit_string } pour chaque piste trouvée.
    """
    headers = {"User-Agent": f"SoundStash/{APP_VERSION} (contact@soundstash.local)"}
    search_url = "https://musicbrainz.org/ws/2/release/"
    alb_q = escape_lucene_phrase((req.album or "").strip())
    art_q = escape_lucene_phrase((req.artist or "").strip())
    params = {
        "query": f'release:"{alb_q}" AND artist:"{art_q}"',
        "fmt": "json",
        "limit": 5
    }
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            r = await client.get(search_url, params=params, headers=headers)
            if r.status_code in (429, 503):
                await asyncio.sleep(1.1)
                r = await client.get(search_url, params=params, headers=headers)
            r.raise_for_status()
            data = r.json()
            releases = data.get("releases", [])
            if not releases:
                return {"success": False, "message": "Aucun album trouvé sur MusicBrainz."}

            best = max(releases, key=lambda x: x.get("score", 0))
            release_id = best["id"]

            detail_url = f"https://musicbrainz.org/ws/2/release/{release_id}"
            r2 = await client.get(detail_url, params={"inc": "recordings+artist-credits", "fmt": "json"}, headers=headers)
            if r2.status_code in (429, 503):
                await asyncio.sleep(1.1)
                r2 = await client.get(detail_url, params={"inc": "recordings+artist-credits", "fmt": "json"}, headers=headers)
            r2.raise_for_status()
            detail = r2.json()

        track_credits = {}
        position_offset = 0
        for medium in detail.get("media", []):
            for track in medium.get("tracks", []):
                pos = track.get("position", 0) + position_offset
                rec = track.get("recording", {})
                credits = rec.get("artist-credit", [])
                artist_str = ""
                for c in credits:
                    if isinstance(c, dict):
                        name = c.get("name") or c.get("artist", {}).get("name", "")
                        joinphrase = c.get("joinphrase", "")
                        artist_str += name + joinphrase
                if artist_str:
                    track_credits[str(pos)] = artist_str.strip()
            position_offset += medium.get("track-count", 0)

        return {
            "success": True,
            "release_id": release_id,
            "release_title": best.get("title", ""),
            "track_credits": track_credits
        }
    except httpx.TimeoutException:
        return {"success": False, "message": "Délai d'attente MusicBrainz dépassé."}
    except Exception as e:
        return {"success": False, "message": str(e)}
