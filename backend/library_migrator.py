"""
Module d'Assistant de Migration et de Rapatriement de Bibliothèque (SoundStash).

Permet de détecter la présence de fichiers audio ou vidéo dans un ancien emplacement
(ex: 'Bureau/Musique SoundStash' ou 'Bureau/Vidéos SoundStash' par défaut) lors de la configuration
d'une nouvelle bibliothèque personnalisée.

En accord avec la philosophie Tag-First de l'application, les fichiers migrés
sont copiés/déplacés de manière transactionnelle (vérification espace disque,
copie temporaire + contrôle de taille avant suppression source, retry verrous Windows)
et organisés par Artiste / Album (audio) ou Artiste (vidéos), puis les dossiers
résiduels vides sont nettoyés.
"""

import contextlib
import errno
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple

from backend.config import config, DEFAULT_EXPORT_DIR, DEFAULT_VIDEO_EXPORT_DIR
from backend.db import close_all_connections as close_sqlite_connections
from backend.logger import get_logger
from backend.tagger import (
    AUDIO_EXTENSIONS, clean_artist_name, get_track_metadata,
    consolidate_album_cover
)
import backend.library_sync as library_sync_mod
from backend.library_sync import sanitize_name, synchronize_collection
from backend.library_indexer import library_indexer
from backend.video_indexer import video_indexer, VIDEO_EXTENSIONS

logger = get_logger(__name__)

_migration_lock = threading.Lock()
_migrator_stop_requested = threading.Event()


def is_migrating() -> bool:
    """Indique si une opération de migration de fichiers est activement en cours."""
    return _migration_lock.locked()


def request_migrator_stop():
    """Demande l'interruption propre de la migration au prochain album/fichier."""
    global _migrator_stop_requested
    _migrator_stop_requested.set()
    logger.info("Signal d'interruption propre envoyé à LibraryMigrator.")


def is_migrator_stop_requested() -> bool:
    return _migrator_stop_requested.is_set()


def _is_empty_or_ignored(p: Path) -> bool:
    """Vérifie si un chemin est ignoré (dossiers cachés/système)."""
    return p.name.startswith(".") or p.name.startswith("$") or p.name == "System Volume Information"


def _is_windows_lock_error(exc: OSError) -> bool:
    winerr = getattr(exc, "winerror", None)
    return isinstance(exc, PermissionError) or winerr in (5, 32, 33)


def _atomic_replace_with_retry(src: Path, dst: Path, retries: int = 5) -> None:
    """Remplacement atomique avec court retry sur verrous Windows (WinError 5/32)."""
    for attempt in range(retries):
        try:
            os.replace(src, dst)
            return
        except OSError as e:
            if attempt < retries - 1 and _is_windows_lock_error(e):
                time.sleep(0.08 * (attempt + 1))
                continue
            raise


def _unlink_with_retry(target: Path, retries: int = 5) -> None:
    """Suppression fichier avec court retry sur verrous Windows."""
    for attempt in range(retries):
        try:
            if target.exists():
                target.unlink()
            return
        except OSError as e:
            if attempt < retries - 1 and _is_windows_lock_error(e):
                time.sleep(0.08 * (attempt + 1))
                continue
            raise


def _paths_equal_or_nested(source: Path, target: Path) -> bool:
    """Retourne True si source et target sont identiques ou imbriqués (insensible à la casse sous Windows)."""
    src_norm = os.path.normcase(str(source.resolve()))
    dst_norm = os.path.normcase(str(target.resolve()))
    if src_norm == dst_norm:
        return True
    src_prefix = src_norm.rstrip("\\/") + os.sep
    dst_prefix = dst_norm.rstrip("\\/") + os.sep
    return dst_norm.startswith(src_prefix) or src_norm.startswith(dst_prefix)


def _find_existing_anchor(path: Path) -> Path:
    """Remonte jusqu'au premier ancêtre existant pour interroger shutil.disk_usage."""
    cur = path
    while not cur.exists() and cur != cur.parent:
        cur = cur.parent
    return cur


def _check_sufficient_disk_space(target: Path, required_bytes: int) -> Tuple[bool, int]:
    """
    Vérifie que le volume destination dispose d'assez d'espace libre avant copie/déplacement.
    Retourne (ok, free_bytes).
    """
    if required_bytes <= 0:
        return True, 0
    anchor = _find_existing_anchor(target)
    usage = shutil.disk_usage(anchor)
    return (usage.free >= required_bytes), usage.free


def _copy_file_verified(src: Path, dst: Path, retries: int = 5) -> None:
    """
    Copie sécurisée en 2 phases : copie vers un fichier .mig_tmp (avec retry Windows),
    fsync, vérification exacte de la taille, puis remplacement atomique vers dst.
    Ne touche jamais à src et nettoie .mig_tmp en cas d'échec.
    """
    src_size = src.stat().st_size
    tmp_dst = dst.with_name(f".{dst.name}.mig_tmp")
    try:
        for attempt in range(retries):
            try:
                with open(src, "rb") as f_in, open(tmp_dst, "wb") as f_out:
                    shutil.copyfileobj(f_in, f_out, length=1024 * 1024)
                    f_out.flush()
                    os.fsync(f_out.fileno())
                break
            except OSError as e:
                if attempt < retries - 1 and _is_windows_lock_error(e):
                    time.sleep(0.08 * (attempt + 1))
                    continue
                raise

        try:
            shutil.copystat(src, tmp_dst)
        except OSError:
            pass

        if not tmp_dst.is_file() or tmp_dst.stat().st_size != src_size:
            raise OSError(f"Copie incomplète détectée pour {src.name}")

        _atomic_replace_with_retry(tmp_dst, dst, retries=retries)

        if not dst.is_file() or dst.stat().st_size != src_size:
            raise OSError(f"Vérification post-remplacement échouée pour {dst.name}")
    except Exception:
        try:
            if tmp_dst.exists():
                tmp_dst.unlink()
        except OSError:
            pass
        raise


def _safe_move_file(src: Path, dst: Path, retries: int = 5) -> None:
    """
    Déplace src vers dst sans risque de perte :
    - Même volume : os.replace atomique avec retry verrous Windows.
    - Inter-volumes (ou EXDEV) : copie 2 phases vers .mig_tmp + vérification taille
      + os.replace atomique, puis suppression de src uniquement après vérification.
    """
    if not src.is_file():
        raise FileNotFoundError(f"Fichier source introuvable : {src}")
    if os.path.normcase(str(src.resolve())) == os.path.normcase(str(dst.resolve())):
        return

    src_size = src.stat().st_size
    dst.parent.mkdir(parents=True, exist_ok=True)

    same_volume = False
    try:
        same_volume = (os.stat(src).st_dev == os.stat(dst.parent).st_dev)
    except OSError:
        same_volume = False

    if same_volume:
        try:
            _atomic_replace_with_retry(src, dst, retries=retries)
            return
        except OSError as e:
            if e.errno != errno.EXDEV:
                raise

    # Copie 2 phases vérifiée + suppression source uniquement si la cible est intègre
    _copy_file_verified(src, dst, retries=retries)
    if not dst.is_file() or dst.stat().st_size != src_size:
        raise OSError(f"Destination non vérifiée pour {dst.name}, source conservée")
    _unlink_with_retry(src, retries=retries)


def _find_audio_files(directory: Path) -> List[Path]:
    """Trouve récursivement tous les fichiers audio accessibles."""
    audio_files: List[Path] = []
    if not directory.is_dir():
        return audio_files
    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if not _is_empty_or_ignored(Path(d))]
        for f in files:
            ext = Path(f).suffix.lower()
            if ext in AUDIO_EXTENSIONS:
                audio_files.append(Path(root) / f)
    return audio_files


def _find_video_files(directory: Path) -> List[Path]:
    """Trouve récursivement tous les fichiers vidéo accessibles."""
    video_files: List[Path] = []
    if not directory.is_dir():
        return video_files
    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if not _is_empty_or_ignored(Path(d))]
        for f in files:
            ext = Path(f).suffix.lower()
            if ext in VIDEO_EXTENSIONS:
                video_files.append(Path(root) / f)
    return video_files


def _clean_empty_folders(root_dir: Path):
    """Supprime récursivement les dossiers vides dans root_dir, et root_dir s'il devient vide."""
    if not root_dir.exists() or not root_dir.is_dir():
        return
    for current_dir, dirs, files in os.walk(root_dir, topdown=False):
        p = Path(current_dir)
        # Ne supprimer que si aucun fichier non-caché restant
        try:
            non_hidden = [f for f in p.iterdir() if not f.name.startswith(".")]
            if not non_hidden:
                for res in list(p.iterdir()):
                    if res.is_file():
                        try:
                            res.unlink()
                        except Exception:
                            pass
                p.rmdir()
                logger.info(f"Nettoyage dossier vide : {p}")
        except Exception:
            pass


def check_migration_needed(migration_type: str, new_path: str) -> Dict[str, Any]:
    """
    Vérifie si un ancien dossier contient des médias nécessitant une migration
    vers le nouveau dossier new_path.
    """
    if not new_path or not new_path.strip():
        return {"needs_migration": False}

    target = Path(new_path.strip()).resolve()

    if migration_type == "music":
        active_src = config.library_dir or config.export_dir or str(DEFAULT_EXPORT_DIR)
        source = Path(active_src).resolve()

        if not source.is_dir() or _paths_equal_or_nested(source, target):
            return {"needs_migration": False}

        audio_files = _find_audio_files(source)
        if not audio_files:
            return {"needs_migration": False}

        album_dirs = {f.parent for f in audio_files}
        albums_count = len(album_dirs)
        files_count = len(audio_files)

        return {
            "needs_migration": True,
            "type": "music",
            "source_path": str(source),
            "target_path": str(target),
            "albums_count": albums_count,
            "files_count": files_count,
            "summary": f"{albums_count} album(s) ({files_count} pistes audio)"
        }

    elif migration_type == "video":
        active_src = config.video_library_dir or config.video_export_dir or str(DEFAULT_VIDEO_EXPORT_DIR)
        source = Path(active_src).resolve()

        if not source.is_dir() or _paths_equal_or_nested(source, target):
            return {"needs_migration": False}

        video_files = _find_video_files(source)
        if not video_files:
            return {"needs_migration": False}

        videos_count = len(video_files)
        return {
            "needs_migration": True,
            "type": "video",
            "source_path": str(source),
            "target_path": str(target),
            "videos_count": videos_count,
            "files_count": videos_count,
            "summary": f"{videos_count} clip(s) vidéo"
        }

    return {"needs_migration": False}


def execute_migration(migration_type: str, source_path: str, target_path: str) -> Dict[str, Any]:
    """
    Exécute le déplacement et l'organisation automatique des fichiers média
    depuis source_path vers target_path.
    """
    with _migration_lock:
        _migrator_stop_requested.clear()
        watcher_ctx = (
            library_sync_mod.suspend_library_watcher()
            if hasattr(library_sync_mod, "suspend_library_watcher")
            else contextlib.nullcontext()
        )
        try:
            try:
                close_sqlite_connections()
            except Exception as e:
                logger.debug(f"Fermeture préventive SQLite avant migration ignorée : {e}")
            with watcher_ctx:
                return _do_execute_migration(migration_type, source_path, target_path)
        finally:
            _migrator_stop_requested.clear()


def _sum_file_sizes(files: List[Path]) -> int:
    total = 0
    for f in files:
        try:
            if f.is_file():
                total += f.stat().st_size
        except OSError:
            pass
    return total


def _do_execute_migration(migration_type: str, source_path: str, target_path: str) -> Dict[str, Any]:
    if not source_path or not str(source_path).strip() or not target_path or not str(target_path).strip():
        return {"success": False, "error": "Chemin source ou destination invalide."}

    source = Path(source_path).resolve()
    target = Path(target_path).resolve()

    if not source.is_dir():
        return {"success": False, "error": f"Dossier source introuvable : {source}"}

    if _paths_equal_or_nested(source, target):
        return {
            "success": False,
            "error": "Le dossier cible ne peut pas être identique au dossier source ni imbriqué avec celui-ci."
        }

    if migration_type == "music":
        audio_files = _find_audio_files(source)
        if not audio_files:
            return {"success": True, "moved_count": 0, "files_count": 0, "message": "Aucun fichier audio à migrer."}

        # Vérification préalable d'espace disque disponible sur le volume cible
        companion_imgs: List[Path] = []
        dirs_map: Dict[Path, List[Path]] = {}
        for af in audio_files:
            dirs_map.setdefault(af.parent, []).append(af)
        for album_dir in dirs_map:
            try:
                for img in album_dir.iterdir():
                    if img.is_file() and img.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                        companion_imgs.append(img)
            except OSError:
                pass

        required_bytes = _sum_file_sizes(audio_files) + _sum_file_sizes(companion_imgs)
        try:
            has_space, free_bytes = _check_sufficient_disk_space(target, required_bytes)
        except OSError as e:
            return {"success": False, "error": f"Impossible de vérifier l'espace disque de destination : {e}"}

        if not has_space:
            return {
                "success": False,
                "insufficient_space": True,
                "required_bytes": required_bytes,
                "free_bytes": free_bytes,
                "error": (
                    f"Espace disque insuffisant sur la destination "
                    f"({free_bytes / (1024 * 1024):.1f} Mo libres pour {required_bytes / (1024 * 1024):.1f} Mo requis)."
                )
            }

        target.mkdir(parents=True, exist_ok=True)

        moved_tracks = 0
        moved_albums = 0
        errors: List[str] = []
        cancelled = False

        for album_dir, tracks in dirs_map.items():
            if _migrator_stop_requested.is_set():
                logger.info("Arrêt propre LibraryMigrator (musique).")
                cancelled = True
                break

            sample_artists = []
            sample_albums = []
            for t in tracks[:4]:
                try:
                    meta = get_track_metadata(t)
                    if meta.get("artist"):
                        sample_artists.append(meta["artist"].strip())
                    if meta.get("album"):
                        sample_albums.append(meta["album"].strip())
                except Exception:
                    pass

            if sample_artists:
                raw_artist = max(set(sample_artists), key=sample_artists.count)
            else:
                if " - " in album_dir.name:
                    raw_artist = album_dir.name.split(" - ", 1)[0].strip()
                elif album_dir.parent != source and album_dir.parent.name:
                    raw_artist = album_dir.parent.name
                else:
                    raw_artist = "Artiste Inconnu"

            if sample_albums:
                raw_album = max(set(sample_albums), key=sample_albums.count)
            else:
                if " - " in album_dir.name:
                    raw_album = album_dir.name.split(" - ", 1)[1].strip()
                else:
                    raw_album = album_dir.name

            artist_clean = clean_artist_name(raw_artist)
            safe_artist = sanitize_name(artist_clean)
            safe_album = sanitize_name(raw_album)

            dest_album_dir = target / safe_artist / safe_album
            dest_album_dir.mkdir(parents=True, exist_ok=True)

            album_had_error = False
            album_moved_any = False

            for t in tracks:
                if _migrator_stop_requested.is_set():
                    cancelled = True
                    break

                dest_file = dest_album_dir / t.name
                if dest_file.exists():
                    try:
                        same_path = os.path.normcase(str(dest_file.resolve())) == os.path.normcase(str(t.resolve()))
                        if not same_path and dest_file.stat().st_size == t.stat().st_size and dest_file.stat().st_size > 0:
                            _unlink_with_retry(t)
                            moved_tracks += 1
                            album_moved_any = True
                            continue
                    except OSError as e:
                        errors.append(f"{t.name}: {e}")
                        album_had_error = True
                        logger.error(f"Erreur dédoublonnage {t.name}: {e}")
                        continue
                    dest_file = dest_album_dir / f"{t.stem}_migrated{t.suffix}"

                try:
                    _safe_move_file(t, dest_file)
                    moved_tracks += 1
                    album_moved_any = True
                except Exception as e:
                    errors.append(f"{t.name}: {e}")
                    album_had_error = True
                    logger.error(f"Erreur déplacement {t.name}: {e}")

            if cancelled:
                break

            # Ne déplacer les pochettes compagnons que si aucune erreur sur cet album
            if not album_had_error:
                try:
                    for img in list(album_dir.iterdir()):
                        if img.is_file() and img.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                            dest_img = dest_album_dir / img.name
                            if not dest_img.exists():
                                try:
                                    _safe_move_file(img, dest_img)
                                except Exception as e:
                                    logger.warning(f"Erreur déplacement pochette {img.name}: {e}")
                except OSError:
                    pass

            if album_moved_any:
                moved_albums += 1

        # Harmonisation Tag-First uniquement si au moins un fichier a été migré sans annulation
        if moved_tracks > 0 and not cancelled:
            try:
                synchronize_collection(target)
            except Exception as e:
                logger.warning(f"Erreur auto-harmonisation post-migration : {e}")

        # Nettoyer uniquement les dossiers devenus réellement vides
        _clean_empty_folders(source)

        # Mettre à jour l'indexeur (protégé contre les répertoires temporaires de tests)
        if moved_tracks > 0:
            try:
                import tempfile
                target_res = target.resolve()
                t_sys = Path(tempfile.gettempdir()).resolve()
                is_temp = (
                    t_sys == target_res
                    or t_sys in target_res.parents
                    or target_res.name.lower() in {"tmp", "temp"}
                    or target_res.name.lower().startswith(("_tmp", "pytest-of-"))
                )
                if not is_temp:
                    library_indexer.scan(force=True, custom_dir=str(target), save_cache=True)
                else:
                    logger.info("Répertoire cible de test temporaire détecté : saut de la réindexation de la collection.")
            except Exception as e:
                logger.warning(f"Erreur indexation post-migration : {e}")

        if cancelled:
            return {
                "success": False,
                "cancelled": True,
                "type": "music",
                "moved_count": moved_albums,
                "files_count": moved_tracks,
                "errors": errors,
                "error": "Migration interrompue. Les fichiers non déplacés ont été conservés intacts dans la source."
            }

        if errors:
            return {
                "success": False,
                "type": "music",
                "moved_count": moved_albums,
                "files_count": moved_tracks,
                "errors": errors,
                "error": f"Migration incomplète : {len(errors)} fichier(s) n'ont pas pu être déplacés (conservés dans la source)."
            }

        logger.info(f"Migration Musique réussie : {moved_albums} album(s), {moved_tracks} piste(s) déplacé(s) vers {target}")
        return {
            "success": True,
            "type": "music",
            "moved_count": moved_albums,
            "files_count": moved_tracks,
            "message": f"{moved_albums} album(s) ({moved_tracks} pistes) déplacé(s) et classé(s) avec succès !"
        }

    elif migration_type == "video":
        video_files = _find_video_files(source)
        if not video_files:
            return {"success": True, "moved_count": 0, "files_count": 0, "message": "Aucune vidéo à migrer."}

        required_bytes = _sum_file_sizes(video_files)
        try:
            has_space, free_bytes = _check_sufficient_disk_space(target, required_bytes)
        except OSError as e:
            return {"success": False, "error": f"Impossible de vérifier l'espace disque de destination : {e}"}

        if not has_space:
            return {
                "success": False,
                "insufficient_space": True,
                "required_bytes": required_bytes,
                "free_bytes": free_bytes,
                "error": (
                    f"Espace disque insuffisant sur la destination "
                    f"({free_bytes / (1024 * 1024):.1f} Mo libres pour {required_bytes / (1024 * 1024):.1f} Mo requis)."
                )
            }

        target.mkdir(parents=True, exist_ok=True)

        moved_videos = 0
        errors: List[str] = []
        cancelled = False

        for vf in video_files:
            if _migrator_stop_requested.is_set():
                logger.info("Arrêt propre LibraryMigrator (vidéo).")
                cancelled = True
                break

            rel = vf.relative_to(source)
            if len(rel.parts) > 1:
                artist_name = rel.parts[0]
                title_name = vf.stem
            else:
                parts = vf.stem.split(" - ", 1)
                if len(parts) == 2:
                    artist_name = parts[0].strip()
                    title_name = parts[1].strip()
                else:
                    artist_name = "Clips Divers"
                    title_name = vf.stem

            title_clean = re.sub(
                r"\s*[\(\[](?:(?:official\s+)?(?:(?:hd|4k|hq|uhd)\s+)?(?:music\s+video|video|audio|lyric\s+video|visualizer|mv|clip|vidéo)(?:[,\s]+(?:remaster(?:ed)?|hd|4k|hq|\d+p))*)[)\]]",
                "",
                title_name,
                flags=re.IGNORECASE
            ).strip()

            safe_artist = sanitize_name(artist_name)
            safe_title = sanitize_name(title_clean)
            dest_artist_dir = target / safe_artist
            dest_artist_dir.mkdir(parents=True, exist_ok=True)

            dest_filename = f"{safe_artist} - {safe_title}{vf.suffix}"
            dest_file = dest_artist_dir / dest_filename
            if dest_file.exists():
                try:
                    same_path = os.path.normcase(str(dest_file.resolve())) == os.path.normcase(str(vf.resolve()))
                    if not same_path and dest_file.stat().st_size == vf.stat().st_size and dest_file.stat().st_size > 0:
                        _unlink_with_retry(vf)
                        moved_videos += 1
                        continue
                except OSError as e:
                    errors.append(f"{vf.name}: {e}")
                    logger.error(f"Erreur dédoublonnage vidéo {vf.name}: {e}")
                    continue
                dest_file = dest_artist_dir / f"{safe_artist} - {safe_title}_migrated{vf.suffix}"

            try:
                _safe_move_file(vf, dest_file)
                moved_videos += 1
            except Exception as e:
                errors.append(f"{vf.name}: {e}")
                logger.error(f"Erreur déplacement vidéo {vf.name}: {e}")
                continue

            companion_candidates = [
                vf.with_suffix(".jpg"),
                vf.with_suffix(".png"),
                vf.with_suffix(".webp"),
                vf.with_suffix(".info.json")
            ]
            for comp in companion_candidates:
                if comp.exists() and comp.is_file():
                    dest_comp = dest_artist_dir / f"{safe_artist} - {safe_title}{comp.suffix}"
                    try:
                        _safe_move_file(comp, dest_comp)
                    except Exception:
                        pass

        _clean_empty_folders(source)

        if moved_videos > 0:
            try:
                import tempfile
                target_res = target.resolve()
                t_sys = Path(tempfile.gettempdir()).resolve()
                is_temp = (t_sys == target_res or t_sys in target_res.parents)
                if not is_temp:
                    video_indexer.invalidate_cache()
                    video_indexer.scan_catalog(force_refresh=True)
            except Exception as e:
                logger.warning(f"Erreur réindexation vidéos post-migration : {e}")

        if cancelled:
            return {
                "success": False,
                "cancelled": True,
                "type": "video",
                "moved_count": moved_videos,
                "files_count": moved_videos,
                "errors": errors,
                "error": "Migration vidéo interrompue. Les fichiers non déplacés ont été conservés intacts."
            }

        if errors:
            return {
                "success": False,
                "type": "video",
                "moved_count": moved_videos,
                "files_count": moved_videos,
                "errors": errors,
                "error": f"Migration vidéo incomplète : {len(errors)} fichier(s) non déplacés (conservés dans la source)."
            }

        logger.info(f"Migration Vidéo réussie : {moved_videos} clip(s) déplacé(s) vers {target}")
        return {
            "success": True,
            "type": "video",
            "moved_count": moved_videos,
            "files_count": moved_videos,
            "message": f"{moved_videos} clip(s) vidéo déplacé(s) et classé(s) avec succès !"
        }

    return {"success": False, "error": f"Type de migration inconnu : {migration_type}"}
