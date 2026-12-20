"""Export d'albums temporaires vers la collection / baladeur et suppression des albums temporaires."""
import os
import re
import shutil
import stat
import time
from pathlib import Path
from typing import Optional
from backend.config import config
from backend.library_indexer import DISC_SUBFOLDER_RE, library_indexer
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.fs_utils import safe_rmtree, sanitize_path
from backend.tagger_pkg.text_utils import clean_artist_name, is_empty_or_na, sanitize_folder_name
from backend.tagger_pkg.covers import consolidate_album_cover
from backend.tagger_pkg.album_info import get_album_info, invalidate_album_cache
from backend.tagger_pkg.uniformize import uniformize_album


def export_album(
    album_dir: Path | str,
    target_base_dir: Optional[Path] = None,
    delete_temp: bool = False,
    custom_album: Optional[str] = None,
    custom_artist: Optional[str] = None,
    custom_year: Optional[str] = None,
    custom_genre: Optional[str] = None,
    custom_tracks: Optional[list] = None,
    is_playlist: Optional[bool] = None,
    is_concert: Optional[bool] = None,
    conflict_policy: Optional[str] = None,
    custom_album_type: Optional[str] = None
) -> dict:
    """
    Exporte un album finalisé dans la structure :
    - Musique (Smart Export activé) : Intégration directe dans la collection musicale avec harmonisation et fusion/distinct.
    - Musique standard : <target_base_dir> / <Artiste> / <Album> / <pistes>
    - Playlists multi-artistes : <target_base_dir> / Various Artists / <Playlist> / <pistes>
    - Vidéos Clips : <target_base_dir> / <Artiste> / <vidéos>
    - Vidéos Concerts / Lives : <target_base_dir> / <Artiste> / Concerts / <vidéos>
    """
    if not album_dir or not str(album_dir).strip():
        return {"success": False, "message": "Dossier d'album source invalide ou vide."}
    p = Path(album_dir)
    if not p.exists() or not p.is_dir():
        return {"success": False, "message": "Dossier d'album source introuvable."}
    album_dir = p
    if custom_album or custom_artist or custom_tracks or is_playlist is not None or custom_album_type is not None:
        res = uniformize_album(
            album_dir=album_dir,
            custom_album=custom_album,
            custom_artist=custom_artist,
            custom_year=custom_year,
            custom_genre=custom_genre,
            custom_tracks=custom_tracks,
            is_playlist=is_playlist,
            custom_album_type=custom_album_type
        )
        if res.get("success") and res.get("album_dir"):
            album_dir = Path(res["album_dir"])

    info = get_album_info(album_dir)
    tracks = info.get("tracks", [])
    if not tracks:
        return {"success": False, "message": "Aucun fichier à exporter."}

    # Détecter si le dossier contient des fichiers vidéo (.mp4, .mkv, .webm, etc.)
    has_video_files = any(Path(t["filepath"]).suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"} for t in tracks)
    is_video_folder = (
        has_video_files
        or (bool(custom_album_type) and custom_album_type.lower() in ("video", "clip"))
        or info.get("album_type") == "video"
        or (has_video_files and (bool(custom_album_type) and custom_album_type.lower() == "concert" or info.get("album_type") == "concert"))
    )
    is_pl = is_playlist if is_playlist is not None else info.get("is_playlist", False)

    raw_art = custom_artist or info.get("album_artist") or ("Various Artists" if is_pl else "Artiste Inconnu")
    clean_art = clean_artist_name(raw_art)
    artist_name = sanitize_folder_name(clean_art)

    raw_alb = custom_album or info.get("album_name") or album_dir.name
    album_name = sanitize_folder_name(raw_alb)

    eff_policy = (conflict_policy or getattr(config, "smart_export_conflict_policy", "merge")).lower()
    if eff_policy not in {"merge", "overwrite", "distinct"}:
        eff_policy = "merge"

    smart_res = None
    # Vérifier si le Smart Export vers la collection musicale est applicable
    is_smart_active = getattr(config, "smart_export", True) and bool(config.library_dir)
    target_str = str(target_base_dir).strip() if target_base_dir else ""
    lib_str = str(config.library_dir).strip() if config.library_dir else ""
    exp_str = str(config.export_dir).strip() if config.export_dir else ""

    use_smart = (
        not is_video_folder
        and is_smart_active
        and (
            not target_base_dir
            or target_str == lib_str
            or target_str == exp_str
        )
    )

    if use_smart:
        is_single = (album_name == "Singles & Rips")
        smart_res = library_indexer.resolve_smart_export_path(
            artist_name=clean_art,
            album_name=album_name,
            is_single=is_single,
            is_playlist=is_pl,
            conflict_policy=eff_policy
        )
        dest_dir = Path(smart_res["dest_dir"])
        artist_name = smart_res["artist_folder"]
        album_name = smart_res["album_folder"]
    else:
        if is_video_folder:
            # Pour une vidéo, si target_base_dir pointe sur la bibliothèque audio par défaut,
            # rediriger impérativement vers la vidéothèque !
            from backend.config import DEFAULT_VIDEO_EXPORT_DIR
            video_root = Path(config.video_export_dir or getattr(config, "video_library_dir", "") or DEFAULT_VIDEO_EXPORT_DIR)
            if not target_base_dir or target_str == lib_str or target_str == exp_str:
                target_base_dir = video_root
        elif not target_base_dir:
            target_base_dir = Path(config.export_dir)

        clean_target_base = sanitize_path(target_base_dir)

        if is_video_folder:
            # Vérifier si c'est un concert / live
            is_concert_dest = False
            if is_concert is True or (bool(custom_album_type) and custom_album_type.lower() == "concert"):
                is_concert_dest = True
            elif is_concert is False or (bool(custom_album_type) and custom_album_type.lower() in ("video", "clip")):
                is_concert_dest = False
            elif is_concert is None:
                def _is_long_duration(tr_dur) -> bool:
                    if isinstance(tr_dur, (int, float)):
                        return tr_dur >= 600
                    if isinstance(tr_dur, str) and tr_dur:
                        parts = [int(p) for p in tr_dur.split(":") if p.isdigit()]
                        if len(parts) >= 3 or (len(parts) == 2 and parts[0] >= 10):
                            return True
                    return False

                is_concert_dest = (
                    "[concert]" in str(album_dir).lower()
                    or "concert" in album_name.lower()
                    or any(_is_long_duration(t.get("duration", 0)) for t in tracks)
                    or any(re.search(r"\b(concert|live|tour|festival|show|session|recital|spectacle|acoustique|unplugged|en\s+public|in\s+concert|full\s+concert|concert\s+complet)\b", t.get("title", ""), re.IGNORECASE) for t in tracks)
                )

            if is_concert_dest:
                dest_dir = clean_target_base / artist_name / "Concerts"
            else:
                dest_dir = clean_target_base / artist_name
        elif is_pl and (artist_name in {"Various Artists", "Artiste Inconnu"} or is_empty_or_na(info["album_artist"])):
            # Pour les playlists multi-artistes, destination dans Musique YTM / Various Artists / <Playlist> /
            dest_dir = clean_target_base / "Various Artists" / album_name
        else:
            # Pour la musique et playlists à artiste dédié, destination dans Musique YTM / <Artiste> / <Album ou Playlist> /
            dest_dir = clean_target_base / artist_name / album_name

    dest_dir.mkdir(parents=True, exist_ok=True)

    # Consolidation de la pochette avant export
    consolidate_album_cover(album_dir)

    exported_files = []
    copy_errors = 0
    src_resolved = album_dir.resolve()
    dst_resolved = dest_dir.resolve()
    same_dir = (src_resolved == dst_resolved)
    album_contains_dest = (src_resolved in dst_resolved.parents)

    def _export_item_to_dir(item: Path, target_sub_dir: Path, rel_prefix: str = "") -> None:
        nonlocal copy_errors
        # Ne jamais exporter de fichiers cachés ou de métadonnées temporaires (.playlist_meta.json)
        if item.name.startswith("."):
            if delete_temp and not same_dir:
                try:
                    os.chmod(str(item), stat.S_IWRITE)
                    item.unlink(missing_ok=True)
                except Exception:
                    pass
            return
        # Ne jamais exporter de résidus temporaires de téléchargement (.part, .ytdl, .tmp, etc.)
        is_temp_artifact = (
            any(item.name.lower().endswith(ext) for ext in [".part", ".ytdl", ".tmp", ".temp", ".crdownload"])
            or (".mp4.part" in item.name.lower())
        )
        if is_temp_artifact:
            if delete_temp and not same_dir:
                try:
                    os.chmod(str(item), stat.S_IWRITE)
                    item.unlink(missing_ok=True)
                except Exception:
                    pass
            return
        # Ne jamais exporter de vignettes individuelles par titre
        if item.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"} and item.name.lower() not in {"cover.jpg", "folder.jpg"}:
            return
        # Pour le conteneur 'Singles & Rips', chaque morceau a son image intégrée dans ses métadonnées audio
        if album_name == "Singles & Rips" and item.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
            if delete_temp and not same_dir:
                try:
                    os.chmod(str(item), stat.S_IWRITE)
                    item.unlink(missing_ok=True)
                except Exception:
                    pass
            return

        target_filename = item.name
        if is_video_folder and item.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}:
            clean_stem = re.sub(r'^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)', '', item.stem).strip()
            if artist_name and artist_name.strip() and artist_name not in ("Various Artists", "Artiste Inconnu", "Artiste inconnu"):
                clean_stem = re.sub(r'^' + re.escape(artist_name.strip()) + r'\s*[\-–—\/:|_~]+\s*', '', clean_stem, flags=re.IGNORECASE).strip()
            target_filename = f"{clean_stem}{item.suffix.lower()}"

        target_sub_dir.mkdir(parents=True, exist_ok=True)
        dest_file = target_sub_dir / target_filename
        if dest_file.resolve() == item.resolve():
            exported_files.append(f"{rel_prefix}{item.name}")
            return

        if dest_file.exists():
            if eff_policy == "merge" and dest_file.stat().st_size > 0:
                logger.info(f"Smart Export (merge) : Piste existante conservée -> {dest_file.name}")
                if delete_temp and not same_dir:
                    try:
                        os.chmod(str(item), stat.S_IWRITE)
                        item.unlink(missing_ok=True)
                    except Exception:
                        pass
                exported_files.append(f"{rel_prefix}{item.name}")
                return
            else:
                try:
                    os.chmod(str(dest_file), stat.S_IWRITE)
                    dest_file.unlink(missing_ok=True)
                except Exception:
                    pass
        try:
            shutil.copy2(str(item), str(dest_file))
        except Exception as e:
            logger.error(f"Échec copie {item.name}: {e}")
            copy_errors += 1
            return
        if delete_temp and not same_dir:
            for attempt in range(4):
                try:
                    os.chmod(str(item), stat.S_IWRITE)
                    item.unlink(missing_ok=True)
                    break
                except Exception as e:
                    if attempt < 3:
                        import gc
                        gc.collect()
                        time.sleep(0.25 * (attempt + 1))
                    else:
                        logger.warning(f"Suppression temp {item.name}: {e}")
        exported_files.append(f"{rel_prefix}{item.name}")

    for item in album_dir.iterdir():
        if item.is_file():
            _export_item_to_dir(item, dest_dir)
        elif item.is_dir() and DISC_SUBFOLDER_RE.match(item.name):
            sub_target = dest_dir / item.name
            for sub_item in item.iterdir():
                if sub_item.is_file():
                    _export_item_to_dir(sub_item, sub_target, rel_prefix=f"{item.name}/")

    if delete_temp and not same_dir and not album_contains_dest and copy_errors == 0 and album_dir.exists():
        import gc
        gc.collect()
        safe_rmtree(album_dir)

    # Mise à jour incrémentale immédiate du cache de la bibliothèque
    if not is_video_folder and dest_dir.exists():
        try:
            library_indexer.add_or_update_album(dest_dir)
        except Exception as e:
            logger.warning(f"Erreur mise à jour indexothèque après export : {e}")
    elif is_video_folder:
        try:
            from backend.video_indexer import video_indexer
            video_indexer.invalidate_cache()
        except Exception:
            pass

    if exported_files:
        logger.info(
            f"EXPORT TERMINÉ | Smart={'OUI' if smart_res else 'NON'} | Artiste='{artist_name}' | Album='{album_name}' | "
            f"Fichiers exportés={len(exported_files)} | Source='{album_dir.name}' | "
            f"Destination='{dest_dir.resolve()}'"
        )
    else:
        logger.warning(
            f"EXPORT VIDE | Artiste='{artist_name}' | Album='{album_name}' | "
            f"0 fichier copié | Source='{album_dir.name}' | Destination='{dest_dir.resolve()}'"
        )

    invalidate_album_cache(album_dir)
    invalidate_album_cache(dest_dir)

    return {
        "success": True,
        "export_dir": str(dest_dir.resolve()),
        "artist": artist_name,
        "album": album_name if not is_video_folder else "Vidéos",
        "files_count": len(exported_files),
        "is_smart": bool(smart_res and smart_res.get("is_smart")),
        "conflict": bool(smart_res and smart_res.get("conflict")),
        "conflict_policy": eff_policy
    }


def export_all_temp_albums(
    temp_base_dir: Path,
    target_base_dir: Optional[Path] = None,
    delete_temp: bool = True,
    conflict_policy: Optional[str] = None
) -> dict:
    """
    Exporte tous les albums présents dans temp_base_dir.
    Chaque dossier est exporté selon son type :
    - Les vidéos complètes vers Vidéos YTM / <Artiste> /
    - Les musiques vers Musique YTM ou directement dans la collection avec l'Export Intelligent
    Si delete_temp est True, purge intégralement temp_base_dir après l'exportation.
    """
    if not temp_base_dir.exists() or not temp_base_dir.is_dir():
        return {"success": False, "message": "Dossier temporaire introuvable."}

    album_dirs = []
    for item in temp_base_dir.iterdir():
        if item.is_dir():
            has_media = any(f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS for f in item.iterdir())
            if has_media:
                album_dirs.append(item)

    if not album_dirs:
        return {"success": False, "message": "Aucun album contenant des fichiers audio ou vidéo dans le dossier temporaire."}

    is_smart_active = getattr(config, "smart_export", True) and bool(config.library_dir)
    default_audio_target = Path(config.library_dir) if is_smart_active else Path(config.export_dir)
    effective_audio_target = target_base_dir or default_audio_target

    results = []
    for alb in album_dirs:
        # Chaque album détecte son propre type (vidéo ou musique) et choisit le bon dossier.
        # Si target_base_dir est fourni, il s'applique uniquement aux albums AUDIO.
        # Les albums vidéo (.mp4/.mkv/.webm) vont toujours dans config.video_export_dir,
        # quel que soit le target_base_dir fourni par l'appelant.
        alb_info = get_album_info(alb)
        alb_tracks = alb_info.get("tracks", [])
        alb_is_video = any(Path(t["filepath"]).suffix.lower() in {".mp4", ".mkv", ".webm"} for t in alb_tracks)
        effective_target = None if alb_is_video else effective_audio_target
        res = export_album(alb, target_base_dir=effective_target, delete_temp=delete_temp, conflict_policy=conflict_policy)
        results.append(res)

    if delete_temp and temp_base_dir.exists():
        for item in temp_base_dir.iterdir():
            try:
                if item.is_dir():
                    safe_rmtree(item)
                elif item.is_file():
                    item.unlink()
            except Exception as e:
                logger.warning(f"Erreur purge temp après export-all {item}: {e}")

    invalidate_album_cache()

    successful = [r for r in results if r.get("success")]
    logger.info(
        f"EXPORT TOUT TERMINÉ | {len(successful)}/{len(album_dirs)} album(s) exporté(s) | "
        f"Purge temp={delete_temp} | Destination de base='{target_base_dir or config.export_dir}'"
    )
    return {
        "success": len(successful) > 0,
        "exported_albums_count": len(successful),
        "total_attempted": len(album_dirs),
        "details": results
    }


def delete_temp_album(album_dir: Path) -> dict:
    """Supprime un album du dossier temporaire de travail."""
    if album_dir.exists() and album_dir.is_dir():
        invalidate_album_cache(album_dir)
        success = safe_rmtree(album_dir)
        if success:
            logger.info(f"SUPPRESSION DOSSIER TEMP | '{album_dir.name}' supprimé avec succès.")
            return {"success": True, "message": "Dossier temporaire supprimé."}
        logger.warning(f"SUPPRESSION DOSSIER TEMP ÉCHOUÉE | Impossible de supprimer '{album_dir.name}'.")
        return {"success": False, "message": "Impossible de supprimer complètement le dossier temporaire."}
    return {"success": False, "message": "Dossier introuvable."}
