"""
Module de Synchronisation et d'Harmonisation Permanente de la Vidéothèque (Video-Sync).

Garantit que l'arborescence physique des vidéos musicales est parfaitement ordonnée :
1. Rangement automatique des clips vidéo déposés en vrac à la racine vers 'Vidéothèque / [Artiste] / [Titre].mp4'.
2. Nettoyage automatique des titres parasites dans les noms de fichiers (Official Video, Clip, 1080p, etc.).
3. Taggage propre des métadonnées MP4 via Kid3-CLI.
4. Déplacement conjoint des miniatures compagnons (JPG/PNG/WEBP).
5. Nettoyage des dossiers d'artistes devenus vides.
6. Émission d'événements de notification en temps réel.
"""

import os
import re
import time
import stat
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Optional, Callable, Dict, List, Tuple, Any

from backend.config import config, KID3_CLI_PATH
from backend.logger import get_logger
from backend.tagger import _kid3_escape
from backend.video_categories import (
    classify_video_category,
    video_album_tag_for_category,
    video_subfolder_for_category,
)
from backend.video_indexer import video_indexer, VIDEO_EXTENSIONS, probe_video_metadata

logger = get_logger(__name__)

_WINDOWS_RETRY_ERRORS = (5, 32, 33)


def _safe_move_or_rename(src: Path, dst: Path, use_shutil: bool = True) -> bool:
    """Déplace ou renomme un fichier avec court retry Windows (WinError 5, 32, 33)."""
    delays = (0.05, 0.1, 0.2)
    for attempt in range(len(delays) + 1):
        try:
            if use_shutil:
                shutil.move(str(src), str(dst))
            else:
                os.replace(str(src), str(dst))
            return True
        except FileNotFoundError:
            return False
        except PermissionError:
            if attempt < len(delays):
                time.sleep(delays[attempt])
            else:
                raise
        except OSError as exc:
            if getattr(exc, "winerror", None) in _WINDOWS_RETRY_ERRORS and attempt < len(delays):
                time.sleep(delays[attempt])
            else:
                raise
    return False

_video_sync_lock = threading.Lock()
_video_stop_requested = threading.Event()
_video_event_callback: Optional[Callable[[str, str, str], None]] = None
_video_status_callback: Optional[Callable[[bool, str, str, str], None]] = None

def is_video_syncing() -> bool:
    """Indique si une synchronisation ou un rangement de la vidéothèque est activement en cours."""
    return _video_sync_lock.locked()

def request_video_sync_stop():
    """Demande l'interruption propre de la synchronisation vidéo au prochain point non critique."""
    global _video_stop_requested
    _video_stop_requested.set()
    logger.info("🛑 Signal d'interruption propre envoyé à VideoSync.")

def is_video_stop_requested() -> bool:
    return _video_stop_requested.is_set()

def set_video_sync_callback(cb: Callable[[str, str, str], None]):
    """Définit le callback pour émettre les toasts temps réel de synchronisation vidéo."""
    global _video_event_callback
    _video_event_callback = cb

def set_video_status_callback(cb: Callable[[bool, str, str, str], None]):
    """Définit le callback pour émettre les changements de statut actif/inactif de synchronisation vidéo."""
    global _video_status_callback
    _video_status_callback = cb

def dispatch_video_notification(level: str, title: str, message: str):
    if _video_event_callback:
        try:
            _video_event_callback(level, title, message)
        except Exception as e:
            logger.debug(f"Erreur callback notification vidéo: {e}")

def sanitize_folder_name(s: str) -> str:
    """Nettoie un nom de dossier pour Windows (y compris noms réservés)."""
    if not s:
        return "Clips Divers"
    from backend.tagger import sanitize_folder_name as _tagger_sanitize
    res = _tagger_sanitize(s)
    return res if res else "Clips Divers"

def clean_video_title(raw_title: str) -> str:
    """Retire toutes les mentions parasites des titres de clips YouTube."""
    if not raw_title:
        return ""
    cleaned = raw_title
    # Variantes Clip Officiel
    cleaned = re.sub(
        r"\s*[\(\[](?:clip\s+officiel|official\s+clip)(?:[,\s\-]+(?:hd|4k|hq|\d+p|remaster(?:ed)?))*[)\]]",
        "",
        cleaned,
        flags=re.IGNORECASE
    )
    # Variantes Official Video / Music Video
    cleaned = re.sub(
        r"\s*[\(\[](?:(?:official\s+)?(?:(?:hd|4k|hq|uhd)\s+)?(?:music\s+video|video|audio|lyric\s+video|visualizer|mv|clip|vidéo)(?:[,\s\-]+(?:remaster(?:ed)?|hd|4k|hq|\d+p))*)[)\]]",
        "",
        cleaned,
        flags=re.IGNORECASE
    )
    cleaned = re.sub(
        r"\s*[\(\[](?:(?:official\s+)?live\s+(?:video|clip|session|stream)|video\s+live)[)\]]",
        "",
        cleaned,
        flags=re.IGNORECASE
    )
    cleaned = re.sub(r'\s*\[(?:1080p|720p|4k|2160p|hd)\]', '', cleaned, flags=re.IGNORECASE)
    # Retirer les numérotations de piste résiduelles (ex: '01 In this river', '01. Titre', '01 - Titre')
    cleaned = re.sub(r'^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)', '', cleaned).strip()
    cleaned = re.sub(r'\s+', ' ', cleaned).strip()
    return cleaned or raw_title.strip()

def _is_file_accessible(path: Path) -> bool:
    """Vérifie si un fichier n'est pas verrouillé par un téléchargement ou une copie Windows."""
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return False
        with open(path, "rb") as f:
            f.read(512)
        return True
    except (FileNotFoundError, IOError, PermissionError, OSError):
        return False

def tag_video_file(video_path: Path, artist: str, title: str, category: str = "clip"):
    """Injecte proprement les tags Artiste, Titre et Album adapté à la catégorie dans le fichier MP4 via Kid3-CLI."""
    if not video_path.exists() or not Path(KID3_CLI_PATH).exists():
        return
    album_tag = video_album_tag_for_category(category)
    try:
        cmd = [
            KID3_CLI_PATH,
            "-c", f'set artist "{_kid3_escape(artist)}"',
            "-c", f'set title "{_kid3_escape(title)}"',
            "-c", f'set album "{_kid3_escape(album_tag)}"',
            str(video_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=6)
    except Exception as e:
        logger.debug(f"Erreur tag_video_file sur {video_path.name}: {e}")

def heal_loose_videos(video_dir: Path) -> int:
    """
    Rangement automatique des vidéos orphelines déposées en vrac à la racine de la vidéothèque.
    Détecte 'Artiste - Titre.mp4', crée le dossier 'Artiste/' et déplace le fichier.
    """
    if not video_dir.exists() or not video_dir.is_dir():
        return 0

    healed_count = 0
    try:
        entries = list(video_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.warning(f"Impossible de lister la vidéothèque {video_dir}: {e}")
        return 0

    for entry in entries:
        if _video_stop_requested.is_set():
            logger.info("🛑 Arrêt propre VideoSync (heal_loose_videos).")
            break
        try:
            if not entry.is_file() or entry.suffix.lower() not in VIDEO_EXTENSIONS:
                continue
            if not _is_file_accessible(entry):
                continue

            stem = entry.stem
            artist = "Clips Divers"
            title = stem

            if " - " in stem:
                parts = stem.split(" - ", 1)
                artist = sanitize_folder_name(parts[0].strip())
                title = clean_video_title(parts[1].strip())
            else:
                title = clean_video_title(stem)

            meta = probe_video_metadata(entry)
            dur_sec = meta.get("duration", 0.0)
            video_cat = classify_video_category(
                path=entry,
                parent_parts=(),
                text=stem,
                duration_sec=dur_sec,
                mode="loose_sync",
            )
            subfolder = video_subfolder_for_category(video_cat)
            target_dir = (video_dir / artist / subfolder) if subfolder else (video_dir / artist)
            target_dir.mkdir(parents=True, exist_ok=True)

            safe_title = sanitize_folder_name(title)
            target_file = target_dir / f"{safe_title}{entry.suffix.lower()}"

            # Éviter d'écraser un fichier existant identique
            if target_file.exists() and target_file != entry:
                target_file = target_dir / f"{safe_title}_{int(time.time())}{entry.suffix.lower()}"

            if not _safe_move_or_rename(entry, target_file, use_shutil=True):
                continue

            # Déplacer aussi la miniature compagnon et le marqueur .type si présents à la racine
            for img_ext in [".jpg", ".png", ".webp", ".type"]:
                companion = entry.with_suffix(img_ext)
                try:
                    if companion.exists() and companion.is_file():
                        target_thumb = target_dir / f"{safe_title}{img_ext}"
                        _safe_move_or_rename(companion, target_thumb, use_shutil=True)
                except (FileNotFoundError, PermissionError, OSError):
                    pass

            tag_video_file(target_file, artist, title, category=video_cat)
            healed_count += 1
            notif_title = (
                "Rangement concert" if video_cat == "concert"
                else ("Rangement spectacle" if video_cat == "spectacle" else "Rangement clip vidéo")
            )
            sub_display = f"/{subfolder}" if subfolder else ""
            dispatch_video_notification(
                "orange",
                notif_title,
                f"'{title}' rangé sous '{artist}{sub_display}'"
            )
        except (FileNotFoundError, PermissionError, OSError) as e:
            logger.debug(f"Fichier vidéo ignoré durant heal_loose_videos ({entry.name}): {e}")
        except Exception as e:
            logger.error(f"Erreur heal_loose_videos sur {entry.name}: {e}")

    return healed_count

def heal_misnamed_videos(video_dir: Path) -> int:
    """Nettoie les noms de fichiers vidéo au sein des dossiers artistes s'ils contiennent des mentions parasites."""
    if not video_dir.exists() or not video_dir.is_dir():
        return 0

    renamed_count = 0
    try:
        artist_dirs = list(video_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.warning(f"Impossible de lister {video_dir} pour heal_misnamed_videos: {e}")
        return 0

    for artist_dir in artist_dirs:
        if _video_stop_requested.is_set():
            logger.info("🛑 Arrêt propre VideoSync (heal_misnamed_videos).")
            break
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith("."):
                continue
            dirs_to_check = [artist_dir]
            concerts_sub = artist_dir / "Concerts"
            if concerts_sub.exists() and concerts_sub.is_dir():
                dirs_to_check.append(concerts_sub)
        except (FileNotFoundError, PermissionError, OSError):
            continue

        for cur_dir in dirs_to_check:
            try:
                cur_entries = list(cur_dir.iterdir())
            except (FileNotFoundError, PermissionError, OSError):
                continue
            for vid in cur_entries:
                if _video_stop_requested.is_set():
                    break
                try:
                    if not vid.is_file() or vid.suffix.lower() not in VIDEO_EXTENSIONS:
                        continue
                    if not _is_file_accessible(vid):
                        continue
                    clean_name = clean_video_title(vid.stem)
                    if clean_name and clean_name != vid.stem:
                        safe_name = sanitize_folder_name(clean_name)
                        target = cur_dir / f"{safe_name}{vid.suffix.lower()}"
                        if not target.exists():
                            if _safe_move_or_rename(vid, target, use_shutil=False):
                                # Renommer la miniature compagnon associée
                                for img_ext in [".jpg", ".png", ".webp"]:
                                    companion = vid.with_suffix(img_ext)
                                    try:
                                        if companion.exists():
                                            _safe_move_or_rename(companion, cur_dir / f"{safe_name}{img_ext}", use_shutil=False)
                                    except (FileNotFoundError, PermissionError, OSError):
                                        pass
                                renamed_count += 1
                except (FileNotFoundError, PermissionError, OSError) as e:
                    logger.debug(f"Vidéo ignorée durant heal_misnamed_videos ({vid.name}): {e}")
                except Exception as e:
                    logger.error(f"Erreur heal_misnamed_videos sur {vid.name}: {e}")

    return renamed_count

def clean_empty_video_dirs(video_dir: Path) -> int:
    """Supprime les dossiers d'artistes vides dans la vidéothèque."""
    if not video_dir.exists() or not video_dir.is_dir():
        return 0

    deleted = 0
    try:
        artist_dirs = list(video_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Erreur listage clean_empty_video_dirs: {e}")
        return 0

    for artist_dir in artist_dirs:
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith("."):
                continue
            all_entries = list(artist_dir.iterdir())
            items = [
                f for f in all_entries
                if not f.name.startswith(".") and f.name.lower() not in {"desktop.ini", "thumbs.db"}
            ]
            if not items:
                for residual in all_entries:
                    try:
                        os.chmod(str(residual), stat.S_IWRITE)
                        residual.unlink(missing_ok=True)
                    except (FileNotFoundError, PermissionError, OSError):
                        pass
                try:
                    os.chmod(str(artist_dir), stat.S_IWRITE)
                    artist_dir.rmdir()
                    deleted += 1
                except (FileNotFoundError, PermissionError, OSError) as e:
                    logger.debug(f"Impossible de supprimer dossier vidéo vide {artist_dir.name}: {e}")
        except (FileNotFoundError, PermissionError, OSError) as e:
            logger.debug(f"Dossier vidéo ignoré durant clean_empty_video_dirs ({artist_dir.name}): {e}")

    return deleted

def clean_temporary_artifacts(video_dir: Path) -> int:
    """Nettoie les résidus temporaires de téléchargement (.part, .ytdl, etc.) dans toute la vidéothèque."""
    if not video_dir.exists() or not video_dir.is_dir():
        return 0

    cleaned = 0
    try:
        for root, _, files in os.walk(video_dir, onerror=lambda err: None):
            if _video_stop_requested.is_set():
                break
            for f in files:
                f_lower = f.lower()
                if (
                    any(f_lower.endswith(ext) for ext in [".part", ".ytdl", ".tmp", ".temp", ".crdownload"])
                    or (".mp4.part" in f_lower)
                ):
                    p = Path(root) / f
                    try:
                        os.chmod(str(p), stat.S_IWRITE)
                        p.unlink(missing_ok=True)
                        cleaned += 1
                        logger.info(f"Résidu temporaire purgé de la vidéothèque: {p.name}")
                    except (FileNotFoundError, PermissionError, OSError) as e:
                        logger.warning(f"Impossible de purger résidu {p.name}: {e}")
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.error(f"Erreur clean_temporary_artifacts: {e}")

    return cleaned

def synchronize_videos() -> Dict[str, Any]:
    """Exécute un cycle complet de synchronisation de la vidéothèque (verrou non bloquant anti-réentrée)."""
    if not _video_sync_lock.acquire(blocking=False):
        logger.debug("Synchronisation vidéo déjà en cours, passe ignorée.")
        return {
            "success": True,
            "status": "in_progress",
            "interrupted": False,
            "loose_videos_healed": 0,
            "misnamed_renamed": 0,
            "empty_dirs_cleaned": 0,
            "total_actions": 0,
        }

    _video_stop_requested.clear()
    try:
        video_dir = video_indexer.get_video_dir()
        if not video_dir.exists():
            return {"success": False, "message": "Dossier vidéo introuvable."}

        if _video_status_callback:
            try:
                _video_status_callback(True, "video_sync", "Hub Vidéos", f"Analyse & auto-organisation de {video_dir.name}...")
            except Exception:
                pass

        # Phase 0 : Interception vers le Sas temporaire des fichiers poses a la racine + purge .video_cache.json
        from backend.library_sync import quarantine_loose_library_media_to_sas
        q_res = quarantine_loose_library_media_to_sas(video_dir=video_dir)
        quarantined_count = int(q_res.get("moved_count", 0) or 0)
        pruned_cache_count = video_indexer.prune_missing_from_disk_cache(video_dir)

        cleaned_artifacts = clean_temporary_artifacts(video_dir) if not _video_stop_requested.is_set() else 0
        loose_count = heal_loose_videos(video_dir)
        renamed_count = heal_misnamed_videos(video_dir) if not _video_stop_requested.is_set() else 0
        empty_cleaned = clean_empty_video_dirs(video_dir) if not _video_stop_requested.is_set() else 0

        total_actions = quarantined_count + pruned_cache_count + loose_count + renamed_count + cleaned_artifacts

        if total_actions > 0 and not _video_stop_requested.is_set():
            video_indexer.invalidate_cache()
            dispatch_video_notification(
                "green",
                "Vidéothèque 100% synchronisée",
                f"{total_actions} action(s) de rangement et normalisation effectuée(s)."
            )

        return {
            "success": True,
            "status": "success",
            "interrupted": _video_stop_requested.is_set(),
            "loose_videos_healed": loose_count,
            "misnamed_renamed": renamed_count,
            "empty_dirs_cleaned": empty_cleaned,
            "total_actions": total_actions
        }
    except Exception as e:
        logger.error(f"Erreur durant synchronize_videos: {e}", exc_info=True)
        return {"success": False, "status": "error", "error": str(e), "total_actions": 0}
    finally:
        _video_stop_requested.clear()
        _video_sync_lock.release()
        if _video_status_callback:
            try:
                _video_status_callback(False, "video_sync", "Hub Vidéos", "Synchronisation terminée")
            except Exception:
                pass
