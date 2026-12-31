from fastapi import APIRouter
from backend.logger import get_logger
import asyncio
import json
import re
import shutil
import threading
import time
from datetime import datetime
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
from backend.schemas import ActionPathRequest, ClearEditorDraftRequest, ConfirmActionRequest, ExportAllRequest, ExportRequest, LocalImportRequest, MusicBrainzLookupRequest, MusicBrainzReleaseDetailRequest, ReconstituteRequest, RetagRequest, SaveEditorDraftRequest, SavePendingSubstitutesRequest, SetAlbumTypeRequest
from backend.tagger_pkg.export import VIDEO_MEDIA_EXTENSIONS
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


def _next_unique_sas_dir(parent: Path, base_name: str) -> Path:
    clean = sanitize_folder_name(base_name) or "Import"
    candidate = parent / clean
    if not candidate.exists():
        return candidate
    idx = 2
    while True:
        cand = parent / f"{clean}_{idx}"
        if not cand.exists():
            return cand
        idx += 1


def _next_unique_file_path(parent: Path, filename: str) -> Path:
    candidate = parent / filename
    if not candidate.exists():
        return candidate
    p = Path(filename)
    idx = 2
    while True:
        cand = parent / f"{p.stem}_{idx}{p.suffix}"
        if not cand.exists():
            return cand
        idx += 1


@router.post("/api/library/import-local")
async def import_local_endpoint(req: LocalImportRequest):
    """
    Copie de maniere strictement non destructive des fichiers/dossiers audio et video
    dans le Sas temporaire (temp_downloads/_external/), sans aucun traitement automatique
    ni integration directe en bibliotheque/videotheque.
    """
    if not req.paths:
        raise HTTPException(status_code=400, detail="Aucun chemin fourni pour l'import.")

    temp_root = Path(config.temp_download_dir)
    ext_dir = temp_root / "_external"
    ext_dir.mkdir(parents=True, exist_ok=True)

    dirs_to_copy: list[Path] = []
    isolated_audio: list[Path] = []
    isolated_video: list[Path] = []
    skipped_unsupported = 0

    for path_str in req.paths:
        p = Path(path_str.strip('"\' '))
        if not p.exists():
            continue
        if p.is_dir():
            if len(_collect_album_media_files(p, ALL_SUPPORTED_MEDIA)) > 0:
                dirs_to_copy.append(p)
            else:
                skipped_unsupported += 1
        elif p.is_file():
            ext = p.suffix.lower()
            if ext in VIDEO_MEDIA_EXTENSIONS:
                isolated_video.append(p)
            elif ext in ALL_SUPPORTED_MEDIA:
                isolated_audio.append(p)
            else:
                skipped_unsupported += 1

    copied_items = 0
    created_folders: list[str] = []

    for src_dir in dirs_to_copy:
        try:
            folder_label = (
                req.target_folder_name
                if (req.target_folder_name and len(dirs_to_copy) == 1)
                else src_dir.name
            )
            target_folder = _next_unique_sas_dir(ext_dir, folder_label)
            if target_folder.resolve() != src_dir.resolve():
                shutil.copytree(str(src_dir), str(target_folder))
                created_folders.append(str(target_folder.resolve()))
                copied_items += 1
        except Exception as e:
            logger.error(f"Erreur copie dossier vers Sas temporaire pour '{src_dir}': {e}", exc_info=True)

    for vf in isolated_video:
        try:
            target_folder = _next_unique_sas_dir(ext_dir, vf.stem)
            target_folder.mkdir(parents=True, exist_ok=True)
            dest_file = _next_unique_file_path(target_folder, vf.name)
            if dest_file.resolve() != vf.resolve():
                shutil.copy2(str(vf), str(dest_file))
                created_folders.append(str(target_folder.resolve()))
                copied_items += 1
        except Exception as e:
            logger.error(f"Erreur copie video vers Sas temporaire pour '{vf}': {e}", exc_info=True)

    if len(isolated_audio) == 1:
        af = isolated_audio[0]
        try:
            target_folder = _next_unique_sas_dir(ext_dir, af.stem)
            target_folder.mkdir(parents=True, exist_ok=True)
            dest_file = _next_unique_file_path(target_folder, af.name)
            if dest_file.resolve() != af.resolve():
                shutil.copy2(str(af), str(dest_file))
                created_folders.append(str(target_folder.resolve()))
                copied_items += 1
        except Exception as e:
            logger.error(f"Erreur copie audio vers Sas temporaire pour '{af}': {e}", exc_info=True)
    elif len(isolated_audio) >= 2:
        try:
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            target_folder = _next_unique_sas_dir(ext_dir, f"Import_Audio_{stamp}")
            target_folder.mkdir(parents=True, exist_ok=True)
            batch_copied = 0
            for af in isolated_audio:
                dest_file = _next_unique_file_path(target_folder, af.name)
                if dest_file.resolve() != af.resolve():
                    shutil.copy2(str(af), str(dest_file))
                    batch_copied += 1
            if batch_copied > 0:
                created_folders.append(str(target_folder.resolve()))
                copied_items += batch_copied
        except Exception as e:
            logger.error(f"Erreur copie lot audio vers Sas temporaire : {e}", exc_info=True)

    if copied_items > 0:
        dispatch_temp_updated()

    if copied_items == 0:
        return {
            "success": False,
            "imported_count": 0,
            "created_folders": [],
            "skipped_count": skipped_unsupported,
            "destination": "temp_sas",
            "staging_dir": str(ext_dir.resolve()),
            "message": "Aucun fichier audio ou vidéo compatible trouvé."
        }

    msg = f"{copied_items} élément(s) copié(s) dans le Sas temporaire (prêts à vérifier)."
    return {
        "success": True,
        "imported_count": copied_items,
        "created_folders": created_folders,
        "skipped_count": skipped_unsupported,
        "destination": "temp_sas",
        "staging_dir": str(ext_dir.resolve()),
        "message": msg
    }


@router.get("/api/genre/detect")
async def detect_genre_endpoint(
    artist: str = Query(..., min_length=1),
    title: str = Query(..., min_length=1),
    is_album: bool = Query(False)
):
    genre = await detect_genre(artist=artist, title_or_album=title, is_album=is_album)
    return {"success": True, "genre": genre}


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

    try:
        resolved_p = album_p.resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Chemin d'album invalide")

    if not _is_safe_audio_path(resolved_p, include_video=True):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")

    album_p = resolved_p
    if not album_p.exists():
        # Repli intelligent : chercher si le dossier a été renommé ou existe sous une variante dans le même dossier parent
        parent_p = album_p.parent
        if parent_p.exists() and parent_p.is_dir() and _is_safe_audio_path(parent_p, include_video=True):
            target_norm = normalize_text(album_p.name)
            for sub in parent_p.iterdir():
                if sub.is_dir() and (normalize_text(sub.name) == target_norm or target_norm in normalize_text(sub.name)):
                    album_p = sub.resolve()
                    break
        if not album_p.exists():
            raise HTTPException(status_code=404, detail="Dossier ou fichier introuvable")

    if not _is_safe_audio_path(album_p, include_video=True):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")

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
                clear_type_override=req.clear_type_override,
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
    raw_dir = (req.album_dir or "").strip()
    if not raw_dir:
        raise HTTPException(status_code=400, detail="Chemin requis.")
    try:
        p = Path(raw_dir).resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Chemin invalide.")
    target_dir = p.parent if p.is_file() else p
    if not _is_safe_audio_path(target_dir, include_video=False):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")
    if not target_dir.exists() or not target_dir.is_dir():
        raise HTTPException(status_code=404, detail="Dossier introuvable.")
    type_file = target_dir / ".album_type"
    cat = (req.album_type or "").strip().lower()
    if cat in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
        try:
            type_file.write_text("video" if cat == "clip" else cat, encoding="utf-8")
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Erreur écriture : {e}")
    elif cat in ("", "auto"):
        cat = "auto"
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
    try:
        album_p = Path(req.album_dir).resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Chemin d'album invalide")
    if not _is_safe_audio_path(album_p, include_video=False):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")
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
            is_spectacle=req.is_spectacle,
            conflict_policy=req.conflict_policy,
            conflict_strategy=req.conflict_strategy,
            replace_target=req.replace_target,
            custom_album_type=req.custom_album_type,
            skip_uniformize=bool(req.skip_uniformize),
        )
        # export_album() met déjà à jour library_indexer et supprime le dossier source uniquement si copy_errors == 0
        if res.get("success"):
            if not res.get("error_code") and int(res.get("copy_errors", 0) or 0) == 0:
                try:
                    from backend.cd_ripper_pkg.service import cd_ripper_manager
                    cd_ripper_manager.prune_session_history(
                        album_dir=str(resolved_album),
                        artist=res.get("artist") or req.custom_artist,
                        album=res.get("album") or req.custom_album,
                    )
                except Exception:
                    pass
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


@router.post("/api/temp/clear")
async def clear_all_temp_endpoint(req: ConfirmActionRequest):
    if req.confirm is not True:
        raise HTTPException(status_code=400, detail="Confirmation explicite requise.")
    target_dirs = []
    if config.temp_download_dir:
        p = Path(config.temp_download_dir).resolve()
        if p not in target_dirs:
            target_dirs.append(p)
    if TEMP_DOWNLOAD_DIR:
        p = TEMP_DOWNLOAD_DIR.resolve()
        if p not in target_dirs:
            target_dirs.append(p)

    from backend.tagger_pkg.fs_utils import clear_readonly_and_system_attrs

    deleted_count = 0
    try:
        for t_dir in target_dirs:
            if not t_dir.exists():
                continue
            for item in t_dir.iterdir():
                if item.is_dir() and item.name.lower() == "_external":
                    for sub in list(item.iterdir()):
                        if sub.is_dir():
                            safe_rmtree(sub)
                            deleted_count += 1
                        elif sub.is_file():
                            clear_readonly_and_system_attrs(sub)
                            sub.unlink()
                            deleted_count += 1
                    continue
                if _is_reserved_or_hidden_temp_entry(item):
                    continue
                if item.is_dir():
                    safe_rmtree(item)
                    deleted_count += 1
                elif item.is_file():
                    clear_readonly_and_system_attrs(item)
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
        try:
            from backend.cd_ripper_pkg.service import cd_ripper_manager
            for item in (res.get("details") or []):
                if (
                    isinstance(item, dict)
                    and item.get("success")
                    and not item.get("error_code")
                    and int(item.get("copy_errors", 0) or 0) == 0
                ):
                    cd_ripper_manager.prune_session_history(
                        album_dir=item.get("source_album_dir"),
                        artist=item.get("artist"),
                        album=item.get("album"),
                    )
        except Exception:
            pass
        dispatch_library_updated()
        if req.delete_temp:
            dispatch_temp_updated()
    return res


@router.post("/api/album/open-folder")
async def open_folder_endpoint(req: ActionPathRequest):
    raw_path = (req.path or "").strip()
    if not raw_path:
        raise HTTPException(status_code=400, detail="Chemin requis.")
    try:
        p = Path(raw_path)
        if not p.is_absolute():
            # Support des chemins relatifs vidéo (rel_path) depuis la vidéothèque
            v_root = video_indexer.get_video_dir()
            cand = (v_root / raw_path.lstrip("/\\")).resolve()
            p = cand
        else:
            p = p.resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Chemin invalide.")

    target_dir = p.parent if p.is_file() else p
    if not _is_safe_audio_path(target_dir, include_video=True):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")
    if not target_dir.exists() or not target_dir.is_dir():
        raise HTTPException(status_code=404, detail="Dossier introuvable.")

    success = open_in_explorer(str(target_dir))
    if not success:
        raise HTTPException(status_code=500, detail="Impossible d'ouvrir l'explorateur.")
    return {"success": True, "opened_dir": str(target_dir)}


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
