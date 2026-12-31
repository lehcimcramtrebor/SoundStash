"""
Module de Synchronisation et Auto-Harmonisation Permanente Collection (Tags ➔ Fichiers).

Garantit que l'arborescence physique sur disque est le reflet strict et permanent
des métadonnées audio :
1. Rangement automatique des pistes orphelines/en vrac dans 'Artiste / Album / XX - Titre.ext'.
2. Réalignement automatique des albums déplacés sous le mauvais artiste.
3. Harmonisation des noms de dossiers d'albums selon le tag officiel.
4. Surveillance d'arrière-plan silencieuse (veille à 0% CPU, détection ultra-légère).
5. Émission d'événements de synchronisation pour les notifications flottantes (orange/vert).
"""

import contextlib
import os
import re
import time
import stat
import shutil
import threading
import uuid
from pathlib import Path
from typing import Optional, Callable, Dict, List, Tuple, Any, Iterator

import json
from backend.config import config, CONFIG_DIR, TEMP_DOWNLOAD_DIR
from backend.logger import get_logger
from backend.tagger import (
    get_track_metadata, clean_artist_name, clean_track_title,
    AUDIO_EXTENSIONS, consolidate_album_cover, sanitize_path,
    normalize_cover_artwork, sanitize_folder_name, sync_album_cover_to_tracks
)
from backend.library_indexer import library_indexer, normalize_text, DISC_SUBFOLDER_RE
from backend.video_indexer import video_indexer, VIDEO_EXTENSIONS, probe_video_metadata
from backend.video_sync import clean_video_title, tag_video_file, dispatch_video_notification

logger = get_logger(__name__)

_WINDOWS_RETRY_ERRORS = (5, 32, 33)


def _atomic_write_json_safe(path: Path | str, data: Any, indent: Optional[int] = None) -> None:
    """
    Écrit un JSON de façon strictement atomique (.tmp + flush + os.fsync + os.replace)
    avec court retry Windows (PermissionError / WinError 5, 32, 33) et nettoyage garanti du .tmp.
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=indent)
            f.flush()
            os.fsync(f.fileno())

        delays = (0.05, 0.075, 0.1, 0.125, 0.15)
        last_err: Optional[Exception] = None
        for attempt in range(len(delays) + 1):
            try:
                os.replace(str(tmp_path), str(target))
                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if attempt < len(delays):
                    time.sleep(delays[attempt])
            except OSError as exc:
                if getattr(exc, "winerror", None) in _WINDOWS_RETRY_ERRORS and attempt < len(delays):
                    last_err = exc
                    time.sleep(delays[attempt])
                else:
                    raise
        if last_err is not None:
            raise last_err
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass


def _backup_corrupt_file(path: Path) -> Optional[Path]:
    """Sauvegarde une copie .corrupt.bak d'un fichier JSON d'état corrompu et assainit le disque."""
    if not path.exists():
        return None
    bak_path = path.with_name(f"{path.name}.corrupt.bak")
    try:
        os.replace(str(path), str(bak_path))
        logger.warning(f"Fichier d'état corrompu sauvegardé : {bak_path.name}")
        return bak_path
    except Exception:
        try:
            shutil.copy2(str(path), str(bak_path))
            path.unlink(missing_ok=True)
            return bak_path
        except Exception:
            return None


def _safe_move_path(src: Path, dst: Path) -> bool:
    """Déplace un fichier ou dossier avec court retry Windows (WinError 5, 32, 33)."""
    delays = (0.05, 0.1, 0.2)
    for attempt in range(len(delays) + 1):
        try:
            shutil.move(str(src), str(dst))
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


_sync_lock = threading.Lock()
_sync_stop_requested = threading.Event()
_watcher_suspend_lock = threading.Lock()
_watcher_suspend_count = 0

# Rattrapage progressif et non bloquant des jaquettes sur les anciens albums
COVER_BACKFILL_MAX_WRITES_PER_PASS = 10
COVER_BACKFILL_MAX_INSPECTS_PER_PASS = 40
COVER_BACKFILL_LOCKED_COOLDOWN_SEC = 300.0
COVER_BACKFILL_CONTINUATION_DELAY_SEC = 5.0
_cover_backfill_lock = threading.Lock()
_cover_backfill_locked_until: Dict[str, float] = {}
_cover_backfill_timer_lock = threading.Lock()
_cover_backfill_timer: Optional[threading.Timer] = None
_global_event_callback: Optional[Callable[[str, str, str], None]] = None
_global_status_callback: Optional[Callable[[bool, str, str, str], None]] = None
_global_library_updated_callback: Optional[Callable[[], None]] = None
_global_temp_updated_callback: Optional[Callable[[], None]] = None

# Empreinte de structure persistée du dernier sync réussi sans action.
# Permet de sauter les phases heal_* coûteuses si rien n'a changé structurellement,
# y compris lors du redémarrage de l'application.
_FINGERPRINT_FILE = CONFIG_DIR / ".sync_fingerprint.json"

def _load_persisted_fingerprint() -> Optional[Tuple]:
    if not _FINGERPRINT_FILE.exists():
        return None
    try:
        raw_text = _FINGERPRINT_FILE.read_text(encoding="utf-8")
        if not raw_text.strip():
            raise ValueError("Empreinte vide")
        data = json.loads(raw_text)
        if not isinstance(data, list):
            raise ValueError("Format empreinte invalide")
        parsed = []
        for item in data:
            if not (isinstance(item, list) and len(item) == 2 and isinstance(item[1], list)):
                raise ValueError("Entrée empreinte invalide")
            parsed.append((item[0], tuple(item[1])))
        return tuple(parsed)
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError, TypeError) as e:
        logger.warning(f"Empreinte sync corrompue ({e}) — sauvegarde .corrupt.bak et réinitialisation.")
        _backup_corrupt_file(_FINGERPRINT_FILE)
        return None
    except OSError as e:
        logger.debug(f"Erreur lecture empreinte persistée: {e}")
        return None

def _save_persisted_fingerprint(fp: Optional[Tuple]):
    try:
        if fp is None:
            if _FINGERPRINT_FILE.exists():
                for attempt in range(3):
                    try:
                        _FINGERPRINT_FILE.unlink(missing_ok=True)
                        break
                    except PermissionError:
                        if attempt < 2:
                            time.sleep(0.05)
        else:
            payload = [[item[0], list(item[1])] for item in fp]
            _atomic_write_json_safe(_FINGERPRINT_FILE, payload, indent=None)
    except Exception as e:
        logger.debug(f"Erreur sauvegarde empreinte persistée: {e}")

_last_clean_sync_signature: Optional[Tuple] = _load_persisted_fingerprint()

def is_library_syncing() -> bool:
    """Indique si une synchronisation ou un rangement de la bibliothèque musicale est activement en cours."""
    return _sync_lock.locked()

def request_library_sync_stop():
    """Demande l'interruption propre de la synchronisation au prochain point sûr (entre deux fichiers/albums)."""
    global _sync_stop_requested
    _sync_stop_requested.set()
    logger.info("🛑 Signal d'interruption propre envoyé à LibrarySync (arrêt au prochain point non critique).")

def is_library_sync_stop_requested() -> bool:
    return _sync_stop_requested.is_set()

def set_sync_event_callback(cb: Callable[[str, str, str], None]):
    """Définit le callback global pour émettre les notifications de synchronisation."""
    global _global_event_callback
    _global_event_callback = cb

def set_sync_status_callback(cb: Callable[[bool, str, str, str], None]):
    """Définit le callback global pour émettre les changements de statut actif/inactif de synchronisation musicale."""
    global _global_status_callback
    _global_status_callback = cb

def set_library_updated_callback(cb: Optional[Callable[[], None]]):
    """Définit le callback global déclenché lorsque la bibliothèque musicale est réindexée ou modifiée."""
    global _global_library_updated_callback
    _global_library_updated_callback = cb


def set_temp_updated_callback(cb: Optional[Callable[[], None]]):
    """Définit le callback global déclenché lorsqu'un changement survient uniquement dans le dossier temporaire."""
    global _global_temp_updated_callback
    _global_temp_updated_callback = cb

def sanitize_name(s: str) -> str:
    """Nettoie un nom de dossier ou de fichier pour le système de fichiers Windows (y compris noms réservés)."""
    res = sanitize_folder_name(s)
    return res if res else "Inconnu"


def _format_canonical_track_filename(track_num: Optional[int], clean_title: str, ext: str) -> str:
    """
    Formate le nom de fichier d'une piste selon le pattern canonique de config.py / uniformize.py
    (par défaut '{track:02d} {title}', ex: '01 Titre.m4a'), garantissant la cohérence entre _imports et l'Atelier.
    """
    safe_title = sanitize_name(clean_title)
    if track_num and track_num > 0:
        pattern = str(getattr(config, "naming_pattern", "{track:02d} {title}") or "{track:02d} {title}")
        try:
            stem = pattern.format(track=track_num, title=safe_title).strip()
            stem = sanitize_name(stem)
        except Exception:
            stem = f"{track_num:02d} {safe_title}"
        return f"{stem}{ext}"
    return f"{safe_title}{ext}"


def is_library_watcher_suspended() -> bool:
    """Indique si la surveillance automatique LibraryWatcher est temporairement suspendue (ex. export en cours)."""
    with _watcher_suspend_lock:
        return _watcher_suspend_count > 0


@contextlib.contextmanager
def suspend_library_watcher(refresh_signatures: bool = True) -> Iterator[None]:
    """
    Context manager réentrant et thread-safe suspendant LibraryWatcher pendant une intégration
    transactionnelle vers la collection (évite toute course avec synchronize_collection / kid3-cli).
    Rafraîchit les signatures à la sortie du dernier bloc imbriqué pour éviter un double scan inutile.
    """
    global _watcher_suspend_count, _last_clean_sync_signature
    with _watcher_suspend_lock:
        _watcher_suspend_count += 1
    try:
        yield
    finally:
        should_refresh = False
        with _watcher_suspend_lock:
            _watcher_suspend_count = max(0, _watcher_suspend_count - 1)
            if _watcher_suspend_count == 0 and refresh_signatures:
                should_refresh = True
        if should_refresh:
            try:
                if "library_watcher" in globals() and library_watcher is not None:
                    library_watcher.refresh_signatures()
                lib_dir = getattr(config, "library_dir", None)
                if lib_dir and os.path.isdir(lib_dir):
                    fp = _compute_structure_fingerprint(Path(lib_dir))
                    if fp is not None:
                        _last_clean_sync_signature = fp
                        _save_persisted_fingerprint(fp)
            except Exception as e:
                logger.debug(f"Rafraîchissement signature post-export: {e}")

_COPY_STABILITY_DELAY_SEC = 0.8
_COMPANION_MEDIA_EXTENSIONS = {".lrc", ".cue", ".m3u", ".m3u8"}


def _is_file_accessible(path: Path) -> bool:
    """Vérifie si un fichier n'est pas verrouillé par une copie Windows en cours."""
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return False
        with open(path, "rb") as f:
            f.read(512)
        return True
    except (FileNotFoundError, IOError, PermissionError, OSError):
        return False


def _is_file_ready_for_move(path: Path, stability_delay: Optional[float] = None) -> bool:
    """
    Vérifie qu'un fichier n'est ni verrouillé en écriture (r+b) ni en cours de copie lente
    depuis l'Explorateur Windows (stabilité de taille et mtime entre deux relevés espacés).
    """
    delay = _COPY_STABILITY_DELAY_SEC if stability_delay is None else max(0.0, float(stability_delay))
    try:
        if not path.is_file():
            return False
        st1 = path.stat()
        if st1.st_size <= 0:
            return False
        with open(path, "r+b"):
            pass
    except (FileNotFoundError, PermissionError, OSError):
        return False

    if delay > 0:
        if _sync_stop_requested.wait(timeout=delay):
            return False

    try:
        if not path.is_file():
            return False
        st2 = path.stat()
        if st2.st_size <= 0 or st2.st_size != st1.st_size or st2.st_mtime != st1.st_mtime:
            return False
        with open(path, "r+b"):
            pass
        return True
    except (FileNotFoundError, PermissionError, OSError):
        return False


def _has_complete_audio_tags(meta: dict) -> bool:
    """
    Vérifie si les métadonnées audio réelles (avant tout fallback 'Artiste inconnu' / 'Singles & Rips')
    contiennent un artiste et un album valides via _is_tag_valid().
    """
    from backend.deps import _is_tag_valid

    raw_artist = clean_artist_name(meta.get("album_artist") or meta.get("artist") or "").strip()
    if "raw_album" in meta:
        raw_album = (meta.get("raw_album") or "").strip()
    else:
        raw_album = (meta.get("album") or "").strip()
    if raw_album.lower() in {"singles & rips", "singles and rips"}:
        raw_album = ""
    is_valid, _ = _is_tag_valid(raw_artist, raw_album)
    return bool(is_valid)


def _resolve_unique_external_dir(external_root: Path, suggested_name: str) -> Path:
    """Construit un sous-dossier unique et sûr dans temp_downloads/_external/ sans jamais écraser."""
    cleaned = sanitize_name(suggested_name or "")
    if not cleaned or cleaned.lower() in {"inconnu", "_imports", "_external"}:
        cleaned = f"Import_{time.strftime('%Y%m%d_%H%M%S')}"
    candidate = external_root / cleaned
    if not candidate.exists():
        return candidate
    idx = 2
    while True:
        cand = external_root / f"{cleaned}_{idx}"
        if not cand.exists():
            return cand
        idx += 1


def _route_to_temp_external(
    files_or_dir: Path | List[Path],
    suggested_name: str,
    notify_cb: Optional[Callable[[str, str, str], None]] = None,
    source_root: Optional[Path] = None,
) -> Optional[Path]:
    """
    Déplace de façon sûre un dossier ou une liste de fichiers audio sans tags complets
    vers <temp_download_dir>/_external/<dossier_unique>/ pour passage dans le Sas.
    """
    temp_dir_raw = getattr(config, "temp_download_dir", None) or getattr(config, "temp_dir", None) or TEMP_DOWNLOAD_DIR
    external_root = Path(temp_dir_raw) / "_external"
    external_root.mkdir(parents=True, exist_ok=True)

    moved_count = 0
    dest_dir: Optional[Path] = None

    if isinstance(files_or_dir, Path) and files_or_dir.is_dir():
        src_dir = files_or_dir
        audio_in_dir = [
            f for f in src_dir.rglob("*")
            if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS
        ]
        if not audio_in_dir:
            return None
        for af in audio_in_dir:
            if not _is_file_ready_for_move(af):
                return None

        dest_dir = _resolve_unique_external_dir(external_root, suggested_name or src_dir.name)
        dest_dir.mkdir(parents=True, exist_ok=True)

        for item in list(src_dir.rglob("*")):
            if not item.is_file():
                continue
            ext = item.suffix.lower()
            if ext not in AUDIO_EXTENSIONS and ext not in IMAGE_EXTENSIONS and ext not in _COMPANION_MEDIA_EXTENSIONS:
                continue
            try:
                rel = item.relative_to(src_dir)
                target_file = dest_dir / rel
                target_file.parent.mkdir(parents=True, exist_ok=True)
                if target_file.exists():
                    c = 2
                    while (target_file.parent / f"{target_file.stem}_{c}{ext}").exists():
                        c += 1
                    target_file = target_file.parent / f"{target_file.stem}_{c}{ext}"
                if _safe_move_path(item, target_file) and ext in AUDIO_EXTENSIONS:
                    moved_count += 1
            except (FileNotFoundError, PermissionError, OSError) as err:
                logger.debug(f"Routage Sas dossier ignoré pour '{item.name}': {err}")

        _cleanup_empty_dirs(src_dir)
        safe_clean_empty_artist_dir(src_dir)
        if source_root is not None and src_dir.parent.resolve() != source_root.resolve():
            safe_clean_empty_artist_dir(src_dir.parent)
    else:
        file_list = [files_or_dir] if isinstance(files_or_dir, Path) else list(files_or_dir)
        ready_files = [f for f in file_list if f.exists() and f.is_file() and _is_file_ready_for_move(f)]
        if not ready_files:
            return None

        dest_dir = _resolve_unique_external_dir(external_root, suggested_name)
        dest_dir.mkdir(parents=True, exist_ok=True)

        parents_seen = set()
        for src_file in ready_files:
            parents_seen.add(src_file.parent)
            ext = src_file.suffix.lower()
            target_file = dest_dir / src_file.name
            if target_file.exists():
                c = 2
                while (dest_dir / f"{src_file.stem}_{c}{ext}").exists():
                    c += 1
                target_file = dest_dir / f"{src_file.stem}_{c}{ext}"
            try:
                if _safe_move_path(src_file, target_file):
                    moved_count += 1
                    src_lrc = src_file.with_suffix(".lrc")
                    if src_lrc.is_file():
                        try:
                            _safe_move_path(src_lrc, target_file.with_suffix(".lrc"))
                        except Exception:
                            pass
            except (FileNotFoundError, PermissionError, OSError) as err:
                logger.debug(f"Routage Sas fichier ignoré pour '{src_file.name}': {err}")

        # Déplacer les images compagnon (cover/folder/front) si le dossier parent n'est pas la racine
        for p_dir in parents_seen:
            if source_root is not None and p_dir.resolve() == source_root.resolve():
                continue
            if not p_dir.exists() or not p_dir.is_dir():
                continue
            for img_ext in IMAGE_EXTENSIONS:
                for img_name in ("cover", "folder", "front"):
                    cand = p_dir / f"{img_name}{img_ext}"
                    if cand.is_file() and not (dest_dir / f"cover{img_ext}").exists():
                        try:
                            _safe_move_path(cand, dest_dir / f"cover{img_ext}")
                        except Exception:
                            pass
            safe_clean_empty_artist_dir(p_dir)

    if moved_count == 0:
        if dest_dir and dest_dir.exists():
            safe_clean_empty_artist_dir(dest_dir)
        return None

    try:
        if "library_watcher" in globals() and library_watcher is not None:
            library_watcher.refresh_signatures()
    except Exception as e:
        logger.debug(f"Rafraîchissement signatures post-routage Sas: {e}")

    try:
        if _global_temp_updated_callback is not None:
            _global_temp_updated_callback()
        else:
            from backend.ws_manager import dispatch_temp_updated
            dispatch_temp_updated()
    except Exception as e:
        logger.debug(f"Notification temp_updated post-routage Sas: {e}")

    msg = (
        f"Sas d'importation : {moved_count} fichier(s) aux tags incomplets dirigé(s) "
        f"vers le Sas ({dest_dir.name}) pour tagging."
    )
    logger.info(msg)
    if notify_cb:
        notify_cb("orange", msg, str(dest_dir))

    return dest_dir

def safe_clean_empty_artist_dir(artist_dir: Path) -> bool:
    """
    Supprime un dossier d'artiste s'il ne contient plus aucun album ou fichier audio/média utile,
    même si Windows/Google Drive y a laissé des résidus système/cachés (desktop.ini, Thumbs.db, .DS_Store, etc.)
    ou des attributs Lecture seule / Caché / Système.
    """
    if not artist_dir.is_dir():
        return False
    from backend.tagger_pkg.fs_utils import (
        clear_readonly_and_system_attrs,
        is_safe_residual_file,
        rmdir_with_retry,
    )
    try:
        entries = list(artist_dir.iterdir())
        for entry in entries:
            if entry.is_dir():
                return False
            if not entry.is_file():
                return False
            if not (entry.name.startswith(".") or is_safe_residual_file(entry)):
                return False

        for item in entries:
            try:
                clear_readonly_and_system_attrs(item)
                item.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning(f"Impossible de supprimer le résidu '{item}': {exc}")

        return rmdir_with_retry(artist_dir)
    except Exception as e:
        logger.debug(f"Impossible de supprimer le dossier vide '{artist_dir.name}': {e}")
        return False


def prune_empty_library_dirs(
    library_dir: Optional[Path] = None,
    video_dir: Optional[Path] = None,
) -> int:
    """
    Balaye bottom-up la bibliothèque audio et/ou la vidéothèque pour supprimer les dossiers vides
    (ou ne contenant que des résidus sûrs listés sur liste blanche), en levant les attributs Windows
    (d-r--- / ---hs-) et en protégeant strictement les racines, dossiers réservés et fichiers inconnus.
    """
    from backend.tagger_pkg.fs_utils import (
        clear_readonly_and_system_attrs,
        is_safe_residual_file,
        rmdir_with_retry,
    )
    try:
        from backend.video_indexer import VIDEO_EXTENSIONS
    except Exception:
        VIDEO_EXTENSIONS = {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}

    all_media_exts = set(AUDIO_EXTENSIONS) | set(VIDEO_EXTENSIONS)
    protected_video_cats = {"clips", "concerts", "spectacles"}
    removed_count = 0

    targets: List[Tuple[Path, bool]] = []
    if library_dir:
        lib_p = Path(library_dir)
        if lib_p.is_dir():
            targets.append((lib_p.resolve(), False))
    if video_dir:
        vid_p = Path(video_dir)
        if vid_p.is_dir():
            vid_res = vid_p.resolve()
            if not any(t[0] == vid_res for t in targets):
                targets.append((vid_res, True))

    for root_res, is_video_root in targets:
        try:
            for dirpath, _dirnames, _filenames in os.walk(str(root_res), topdown=False):
                cur = Path(dirpath)
                try:
                    cur_res = cur.resolve()
                except OSError:
                    continue
                if cur_res == root_res:
                    continue
                try:
                    rel_parts = cur_res.relative_to(root_res).parts
                except ValueError:
                    continue
                if not rel_parts:
                    continue
                # Protéger tout dossier caché ou réservé commençant par '.' ou '_' (ex. _imports)
                if any(part.startswith(".") or part.startswith("_") for part in rel_parts):
                    continue
                # Protéger les enfants directs de catégorie vidéo (Mes Vidéos/Clips|Concerts|Spectacles)
                if is_video_root and len(rel_parts) == 1 and rel_parts[0].lower() in protected_video_cats:
                    continue

                try:
                    entries = list(cur.iterdir())
                except OSError:
                    continue

                # Ne jamais supprimer s'il reste un sous-dossier
                if any(e.is_dir() for e in entries):
                    continue

                # Vérifier que 100 % des fichiers restants sont des résidus sûrs (aucun média, aucun fichier inconnu)
                can_clean = True
                for e in entries:
                    if not e.is_file():
                        can_clean = False
                        break
                    if e.suffix.lower() in all_media_exts or not is_safe_residual_file(e):
                        can_clean = False
                        break
                if not can_clean:
                    continue

                for res_f in entries:
                    try:
                        clear_readonly_and_system_attrs(res_f)
                        res_f.unlink(missing_ok=True)
                    except OSError as exc:
                        logger.warning(f"Impossible de supprimer le résidu '{res_f}': {exc}")

                if rmdir_with_retry(cur):
                    removed_count += 1
        except (PermissionError, OSError) as exc:
            logger.warning(f"Erreur balayage dossiers vides dans '{root_res}': {exc}")

    return removed_count

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

def _cleanup_empty_dirs(root_dir: Path):
    """Supprime récursivement les sous-dossiers vides à l'intérieur d'un dossier racine."""
    if not root_dir.is_dir():
        return
    for dirpath, dirnames, filenames in os.walk(str(root_dir), topdown=False):
        dp = Path(dirpath)
        if dp == root_dir:
            continue
        try:
            entries = [f for f in dp.iterdir() if f.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}]
            if not entries:
                for f in dp.iterdir():
                    try:
                        os.chmod(str(f), stat.S_IWRITE)
                        f.unlink(missing_ok=True)
                    except Exception:
                        pass
                os.chmod(str(dp), stat.S_IWRITE)
                dp.rmdir()
        except Exception:
            pass

def _compute_structure_fingerprint(library_dir: Path) -> Optional[Tuple]:
    """
    Calcule une empreinte ultra-légère (< 5ms) de la structure artiste/album,
    ainsi que des fichiers en vrac à la racine, dans _imports ou dans les dossiers artistes.
    Utilisée pour détecter si la structure a changé depuis le dernier sync propre.
    """
    if not library_dir.is_dir():
        return None
    entries = []
    root_loose_files = []
    try:
        with os.scandir(str(library_dir)) as it:
            for entry in sorted(it, key=lambda e: e.name):
                if entry.name.startswith("."):
                    continue
                if entry.is_file():
                    if entry.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}:
                        root_loose_files.append(entry.name)
                    continue
                if not entry.is_dir():
                    continue
                if entry.name.lower() == "_imports":
                    try:
                        imp_items = tuple(sorted(
                            e.name for e in os.scandir(entry.path)
                            if not e.name.startswith(".") and e.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}
                        ))
                        if imp_items:
                            entries.append(("_imports", imp_items))
                    except Exception:
                        pass
                    continue
                try:
                    sub_entries = tuple(sorted(
                        e.name for e in os.scandir(entry.path)
                        if not e.name.startswith(".") and e.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}
                    ))
                    entries.append((entry.name, sub_entries))
                except Exception:
                    entries.append((entry.name, ()))
        if root_loose_files:
            entries.insert(0, ("__root_files__", tuple(root_loose_files)))
    except Exception:
        return None
    return tuple(entries)

def heal_empty_artist_dirs(library_dir: Path) -> int:
    """Balaye les dossiers artistes de niveau 1 et supprime ceux qui sont orphelins ou vides."""
    if not library_dir.is_dir():
        return 0
    cleaned_count = 0
    try:
        entries = list(library_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Impossible de lister {library_dir} pour heal_empty_artist_dirs: {e}")
        return 0
    for entry in entries:
        try:
            if entry.is_dir() and not entry.name.startswith(".") and entry.name.lower() != "_imports":
                if safe_clean_empty_artist_dir(entry):
                    cleaned_count += 1
                    logger.info(f"Dossier d'artiste orphelin/vide supprimé : '{entry.name}'")
        except (FileNotFoundError, PermissionError, OSError) as e:
            logger.debug(f"Entrée ignorée durant heal_empty_artist_dirs ({entry.name}): {e}")
    return cleaned_count

def is_real_video_file(file_path: Path) -> bool:
    """Détermine si un fichier est une véritable vidéo musicale (et non un simple conteneur audio)."""
    if not file_path.exists() or not file_path.is_file():
        return False
    ext = file_path.suffix.lower()
    if ext in {".avi", ".mov", ".m4v"}:
        return True
    if ext in VIDEO_EXTENSIONS:
        try:
            meta = probe_video_metadata(file_path)
            # Si ffprobe détecte une résolution vidéo (width > 0 & height > 0)
            if meta.get("width", 0) > 0 and meta.get("height", 0) > 0:
                return True
            # Si ffprobe a extrait une durée mais pas de flux vidéo, il s'agit d'audio pur encapsulé
            if meta.get("duration", 0.0) > 0 and meta.get("width", 0) == 0:
                return False
            return True
        except Exception:
            return True
    return False

def route_video_to_videotheque(
    video_file: Path,
    preferred_artist: Optional[str] = None,
    preferred_title: Optional[str] = None,
    is_concert_hint: Optional[bool] = None
) -> Optional[Path]:
    """
    Déplace et range automatiquement un fichier vidéo dans la Vidéothèque locale :
    - Déduit le nom de l'artiste et le titre
    - Détecte clip vs concert (durée >= 10 min ou mots-clés)
    - Place dans Vidéothèque / Artiste / Concerts ou Vidéothèque / Artiste
    - Tague le fichier et déplace les miniatures compagnons
    """
    if not video_file.exists() or not video_file.is_file():
        return None
    try:
        video_dir = video_indexer.get_video_dir()
        meta = probe_video_metadata(video_file)
        dur_sec = meta.get("duration", 0.0)

        stem = video_file.stem
        artist = preferred_artist or ""
        title = preferred_title or ""

        if not artist or artist.lower() in {"inconnu", "unknown", "artiste inconnu", "singles & rips", "clips divers"}:
            try:
                t_meta = get_track_metadata(video_file)
                artist = clean_artist_name(t_meta.get("album_artist") or t_meta.get("artist") or "")
                if not title:
                    title = t_meta.get("title") or ""
            except Exception:
                pass

        if not artist or artist.lower() in {"inconnu", "unknown", "artiste inconnu", "singles & rips", "clips divers"}:
            if " - " in stem:
                parts = stem.split(" - ", 1)
                artist = clean_artist_name(parts[0].strip())
                if not title:
                    title = parts[1].strip()
            elif video_file.parent.name.lower() not in {"_imports", "singles & rips", "singles and rips", "temp"}:
                artist = clean_artist_name(video_file.parent.name)

        if not artist or artist.lower() in {"inconnu", "unknown", "artiste inconnu", "singles & rips", "clips divers"}:
            artist = "Artiste inconnu"

        if not title:
            if " - " in stem:
                title = stem.split(" - ", 1)[1].strip()
            else:
                title = stem

        title = clean_video_title(title)

        # Détection Concert vs Clip :
        # 1. Durée >= 10 minutes (600s) -> met la puce à l'oreille : c'est un concert et non un clip
        # 2. Mots-clés concert / live / tour / festival...
        # 3. Indice ou sous-dossier explicite
        has_concert_duration = dur_sec >= 600.0
        has_concert_keywords = bool(re.search(
            r"\b(concert|live|tour|festival|show|session|recital|spectacle|acoustique|unplugged|en\s+public|in\s+concert|full\s+concert|concert\s+complet)\b",
            f"{stem} {video_file.parent.name}",
            re.IGNORECASE
        ))
        is_concert = is_concert_hint if is_concert_hint is not None else (has_concert_duration or has_concert_keywords)

        target_dir = video_dir / artist / "Concerts" if is_concert else video_dir / artist
        target_dir.mkdir(parents=True, exist_ok=True)

        safe_title = sanitize_folder_name(title) or sanitize_folder_name(stem)
        target_file = target_dir / f"{safe_title}{video_file.suffix.lower()}"
        if target_file.exists() and target_file.resolve() != video_file.resolve():
            target_file = target_dir / f"{safe_title}_{int(time.time())}{video_file.suffix.lower()}"

        shutil.move(str(video_file), str(target_file))

        # Déplacer aussi la miniature compagnon éventuelle (.jpg, .png, .webp)
        for img_ext in [".jpg", ".png", ".webp"]:
            companion = video_file.with_suffix(img_ext)
            if companion.exists() and companion.is_file():
                comp_dest = target_dir / f"{safe_title}{img_ext}"
                try:
                    shutil.move(str(companion), str(comp_dest))
                except Exception:
                    pass

        tag_video_file(target_file, artist, title)
        video_indexer.invalidate_cache()

        dispatch_video_notification(
            "orange",
            "Rangement concert" if is_concert else "Rangement clip vidéo",
            f"'{title}' rangé sous '{artist}{'/Concerts' if is_concert else ''}'"
        )
        return target_file
    except Exception as e:
        logger.error(f"Erreur routage vidéo vers vidéothèque pour '{video_file.name}': {e}", exc_info=True)
        return None

def heal_imports_folder(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Scanne le sas '_imports' à la racine de la collection.
    Lit les métadonnées de chaque fichier audio ou vidéo.
    - Les vidéos sont immédiatement redirigées vers la Vidéothèque (Clips ou Concerts selon durée/mots-clés).
    - Les fichiers audio sont classés proprement vers 'Artiste / Album / XX - Titre.ext'.
    Isole les fichiers non-médias éventuels dans '_imports/_Hors_Analyse',
    nettoie les dossiers vides, et supprime '_imports' une fois vidé.
    """
    imports_dir = library_dir / "_imports"
    if not imports_dir.is_dir():
        return 0

    actions_count = 0
    video_items: List[Path] = []
    audio_items: List[Path] = []
    other_items: List[Path] = []

    for root, dirs, files in os.walk(str(imports_dir), onerror=lambda err: None):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() != "_hors_analyse"]
        for f in files:
            p = Path(root) / f
            try:
                if not _is_file_accessible(p):
                    continue
                ext = p.suffix.lower()
                if ext in VIDEO_EXTENSIONS:
                    if is_real_video_file(p):
                        video_items.append(p)
                    else:
                        audio_items.append(p)
                elif ext in AUDIO_EXTENSIONS:
                    audio_items.append(p)
                elif ext in IMAGE_EXTENSIONS or ext in {".lrc", ".cue", ".m3u", ".m3u8"}:
                    pass
                else:
                    other_items.append(p)
            except (FileNotFoundError, PermissionError, OSError) as e:
                logger.debug(f"Fichier import ignoré durant scan ({p.name}): {e}")

    # 1. Rangement immédiat des vidéos vers la Vidéothèque locale (clips ou concerts)
    for vf in video_items:
        if _sync_stop_requested.is_set():
            break
        dest = route_video_to_videotheque(vf)
        if dest:
            actions_count += 1

    if not audio_items and not video_items:
        _cleanup_empty_dirs(imports_dir)
        safe_clean_empty_artist_dir(imports_dir)
        return actions_count

    groups: Dict[Tuple[str, str], List[Tuple[Path, dict]]] = {}
    incomplete_groups: Dict[str, List[Path]] = {}
    for af in audio_items:
        try:
            meta = get_track_metadata(af)
            rel_parts = af.relative_to(imports_dir).parts

            if not _has_complete_audio_tags(meta):
                if len(rel_parts) >= 2:
                    sugg = rel_parts[0]
                elif len(audio_items) == 1:
                    sugg = af.stem
                else:
                    sugg = "Import_Explorateur"
                incomplete_groups.setdefault(sugg, []).append(af)
                continue

            artist = clean_artist_name(meta.get("album_artist") or meta.get("artist") or "")
            raw_alb = meta.get("raw_album", "").strip()
            album = raw_alb or meta.get("album", "").strip()

            key = (artist, album)
            if key not in groups:
                groups[key] = []
            groups[key].append((af, meta))
        except Exception as e:
            logger.warning(f"Erreur métadonnées import '{af.name}': {e}")

    for sugg_name, inc_files in incomplete_groups.items():
        if _sync_stop_requested.is_set():
            break
        routed = _route_to_temp_external(inc_files, sugg_name, notify_cb=notify_cb, source_root=imports_dir)
        if routed is not None:
            actions_count += 1

    for (artist, album), file_tuples in groups.items():
        if _sync_stop_requested.is_set():
            break
        try:
            safe_artist = sanitize_name(artist)
            safe_album = sanitize_name(album)
            target_album_dir = library_dir / safe_artist / safe_album
            target_album_dir.mkdir(parents=True, exist_ok=True)

            moved_in_group = 0
            for src_file, meta in file_tuples:
                if _sync_stop_requested.is_set():
                    break
                try:
                    if not src_file.exists():
                        continue
                    track_num_str = meta.get("track_number", "")
                    m_num = re.match(r"^(\d+)", str(track_num_str).strip())
                    track_num = int(m_num.group(1)) if m_num else None

                    raw_title = meta.get("title", "").strip() or src_file.stem
                    clean_title = clean_track_title(raw_title)

                    ext = src_file.suffix.lower()
                    dest_filename = _format_canonical_track_filename(track_num, clean_title, ext)

                    dest_file_path = target_album_dir / dest_filename
                    if dest_file_path.exists() and dest_file_path.resolve() != src_file.resolve():
                        dest_filename = f"{src_file.stem}_1{ext}"
                        dest_file_path = target_album_dir / dest_filename

                    if src_file.resolve() != dest_file_path.resolve():
                        if _safe_move_path(src_file, dest_file_path):
                            moved_in_group += 1
                except (FileNotFoundError, PermissionError, OSError) as move_err:
                    logger.debug(f"Piste import ignorée durant déplacement ({src_file.name}): {move_err}")

            for src_file, _ in file_tuples:
                src_parent = src_file.parent
                if src_parent.exists() and src_parent != library_dir and src_parent != imports_dir:
                    for cand in list(src_parent.iterdir()):
                        if cand.is_file():
                            c_ext = cand.suffix.lower()
                            if c_ext in IMAGE_EXTENSIONS:
                                target_cover = target_album_dir / "cover.jpg"
                                if not target_cover.exists():
                                    try:
                                        shutil.move(str(cand), str(target_cover))
                                    except Exception:
                                        pass
                                else:
                                    try:
                                        cand.unlink(missing_ok=True)
                                    except Exception:
                                        pass
                            elif c_ext in {".lrc", ".cue", ".m3u", ".m3u8"}:
                                target_aux = target_album_dir / cand.name
                                if not target_aux.exists():
                                    try:
                                        shutil.move(str(cand), str(target_aux))
                                    except Exception:
                                        pass

            consolidate_album_cover(target_album_dir, embed_in_tracks=False)
            sync_album_cover_to_tracks(
                target_album_dir,
                force=False,
                skip_singles_rips=True,
                strict=False,
                consolidate=False,
            )
            try:
                if "library_watcher" in globals() and library_watcher is not None:
                    library_watcher.refresh_signatures()
            except Exception:
                pass

            # Priorité absolue : intégration instantanée de l'album dans l'indexeur (~2ms)
            try:
                library_indexer.add_or_update_album(target_album_dir)
            except Exception as e:
                logger.debug(f"Erreur indexation immédiate album {target_album_dir.name}: {e}")

            if moved_in_group > 0:
                actions_count += 1
                msg = f"⚡ Import prioritaire : {moved_in_group} piste(s) intégrée(s) dans '{artist} / {album}'"
                logger.info(msg)
                if notify_cb:
                    notify_cb("green", msg, str(target_album_dir))

        except Exception as e:
            logger.error(f"Erreur classement groupe import '{artist} / {album}': {e}", exc_info=True)

    if other_items:
        quarantine_dir = imports_dir / "_Hors_Analyse"
        quarantine_dir.mkdir(parents=True, exist_ok=True)
        for non_media in other_items:
            try:
                if non_media.exists() and non_media.is_file():
                    dest_q = quarantine_dir / non_media.name
                    if not dest_q.exists():
                        shutil.move(str(non_media), str(dest_q))
            except Exception:
                pass

    _cleanup_empty_dirs(imports_dir)
    safe_clean_empty_artist_dir(imports_dir)

    # Déclencher le rafraîchissement immédiat de l'interface dès la fin de l'import prioritaire
    if actions_count > 0 and _global_library_updated_callback:
        try:
            _global_library_updated_callback()
        except Exception as e:
            logger.debug(f"Erreur callback mise à jour immédiate post-import: {e}")

    return actions_count

def heal_loose_tracks(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:

    """
    Détecte et range automatiquement les fichiers audio orphelins (déposés en vrac
    à la racine de la collection ou dans un dossier d'artiste sans sous-dossier album).
    """
    if not library_dir.is_dir():
        return 0

    actions_count = 0
    loose_files: List[Path] = []

    # 1. Pistes situées directement à la racine de la collection
    try:
        root_entries = list(library_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Impossible de lister {library_dir} dans heal_loose_tracks: {e}")
        return 0

    for item in root_entries:
        try:
            if item.is_file() and item.suffix.lower() in AUDIO_EXTENSIONS:
                if _is_file_accessible(item):
                    loose_files.append(item)
        except (FileNotFoundError, PermissionError, OSError):
            continue

    # 2. Pistes situées directement dans un dossier d'artiste de niveau 1 (sans dossier album)
    for artist_dir in root_entries:
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith(".") or artist_dir.name.lower() == "_imports":
                continue
            sub_entries = list(artist_dir.iterdir())
        except (FileNotFoundError, PermissionError, OSError):
            continue
        for item in sub_entries:
            try:
                if item.is_file() and item.suffix.lower() in AUDIO_EXTENSIONS:
                    if _is_file_accessible(item):
                        loose_files.append(item)
            except (FileNotFoundError, PermissionError, OSError):
                continue

    if not loose_files:
        return 0

    # Grouper les pistes par (Artiste, Album) et intercepter celles aux tags incomplets vers le Sas
    groups: Dict[Tuple[str, str], List[Tuple[Path, dict]]] = {}
    incomplete_by_parent: Dict[Tuple[Path, str], List[Path]] = {}
    for f in loose_files:
        try:
            meta = get_track_metadata(f)
            if not _has_complete_audio_tags(meta):
                if f.parent != library_dir and f.parent.name:
                    sugg_name = f.parent.name
                elif len(loose_files) == 1:
                    sugg_name = f.stem
                else:
                    sugg_name = "Import_Explorateur"
                incomplete_by_parent.setdefault((f.parent, sugg_name), []).append(f)
                continue

            artist = clean_artist_name(meta.get("album_artist") or meta.get("artist") or "")
            album = (meta.get("raw_album") or meta.get("album") or "").strip()

            key = (artist, album)
            if key not in groups:
                groups[key] = []
            groups[key].append((f, meta))
        except Exception as e:
            logger.warning(f"Erreur lecture métadonnées de piste orpheline '{f.name}': {e}")

    for (_p_dir, sugg_name), inc_files in incomplete_by_parent.items():
        if _sync_stop_requested.is_set():
            logger.info("heal_loose_tracks : arrêt propre demandé avant routage Sas.")
            break
        routed = _route_to_temp_external(inc_files, sugg_name, notify_cb=notify_cb, source_root=library_dir)
        if routed is not None:
            actions_count += 1

    # Rangement physique pour chaque groupe
    for (artist, album), file_tuples in groups.items():
        if _sync_stop_requested.is_set():
            logger.info("heal_loose_tracks : arrêt propre demandé à un point sûr.")
            break
        try:
            safe_artist = sanitize_name(artist)
            safe_album = sanitize_name(album)
            target_album_dir = library_dir / safe_artist / safe_album
            target_album_dir.mkdir(parents=True, exist_ok=True)

            moved_count = 0
            moved_dest_files: List[Path] = []
            for src_file, meta in file_tuples:
                if _sync_stop_requested.is_set():
                    logger.info("heal_loose_tracks : arrêt propre entre deux pistes.")
                    break
                try:
                    if not src_file.exists():
                        continue
                    track_num_str = meta.get("track_number", "")
                    m_num = re.match(r"^(\d+)", str(track_num_str).strip())
                    track_num = int(m_num.group(1)) if m_num else None

                    raw_title = meta.get("title", "").strip() or src_file.stem
                    clean_title = clean_track_title(raw_title)

                    ext = src_file.suffix.lower()
                    dest_filename = _format_canonical_track_filename(track_num, clean_title, ext)

                    dest_file_path = target_album_dir / dest_filename
                    
                    # Éviter d'écraser un fichier existant si collision
                    if dest_file_path.exists() and dest_file_path.resolve() != src_file.resolve():
                        dest_filename = f"{src_file.stem}_1{ext}"
                        dest_file_path = target_album_dir / dest_filename

                    if src_file.resolve() != dest_file_path.resolve():
                        if _safe_move_path(src_file, dest_file_path):
                            moved_count += 1
                            moved_dest_files.append(dest_file_path)
                except (FileNotFoundError, PermissionError, OSError) as move_err:
                    logger.debug(f"Piste orpheline ignorée durant déplacement ({src_file.name}): {move_err}")

            # Chercher si une image de pochette était présente aux côtés des fichiers orphelins
            for src_file, _ in file_tuples:
                for img_ext in [".jpg", ".jpeg", ".png", ".webp"]:
                    for img_name in ["cover", "folder", "front", src_file.stem]:
                        cand = src_file.parent / f"{img_name}{img_ext}"
                        if cand.exists() and cand.is_file() and not (target_album_dir / "cover.jpg").exists():
                            try:
                                shutil.copy2(str(cand), str(target_album_dir / "cover.jpg"))
                            except Exception:
                                pass

            # Consolider la pochette et propager uniquement sur les pistes nouvellement rattachées
            consolidate_album_cover(target_album_dir, embed_in_tracks=False)
            if moved_dest_files:
                sync_album_cover_to_tracks(
                    target_album_dir,
                    force=False,
                    target_files=moved_dest_files,
                    skip_singles_rips=True,
                    strict=False,
                    consolidate=False,
                )
                try:
                    if "library_watcher" in globals() and library_watcher is not None:
                        library_watcher.refresh_signatures()
                except Exception:
                    pass

            if moved_count > 0:
                actions_count += 1
                msg = f"📁 Rangement automatique : {moved_count} piste(s) orpheline(s) classée(s) dans '{artist} / {album}'"
                logger.info(msg)
                if notify_cb:
                    notify_cb("orange", msg, str(target_album_dir))

        except Exception as e:
            logger.error(f"Erreur lors du rangement des pistes orphelines ({artist} - {album}) : {e}", exc_info=True)

    return actions_count

def heal_untagged_new_albums(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Intercepte les nouveaux dossiers d'albums de niveau 2 (library_dir/<Artiste>/<Album>/)
    non encore indexés dans library_indexer dont les tags audio réels (Artiste / Album)
    sont manquants ou génériques, et les route vers temp_downloads/_external/.
    Ne touche jamais à un album déjà indexé dans library_indexer.
    """
    if not library_dir.is_dir():
        return 0

    actions_count = 0
    known_paths = {str(Path(a.path).resolve()).lower() for a in library_indexer.albums}

    try:
        artist_dirs = list(library_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Impossible de lister {library_dir} dans heal_untagged_new_albums: {e}")
        return 0

    for artist_dir in artist_dirs:
        if _sync_stop_requested.is_set():
            break
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith(".") or artist_dir.name.lower() == "_imports":
                continue
            album_dirs = list(artist_dir.iterdir())
        except (FileNotFoundError, PermissionError, OSError):
            continue

        for album_dir in album_dirs:
            if _sync_stop_requested.is_set():
                break
            try:
                if not album_dir.is_dir() or album_dir.name.startswith("."):
                    continue
                alb_key = str(album_dir.resolve()).lower()
                if alb_key in known_paths:
                    continue

                album_entries = list(album_dir.iterdir())
                audio_files = [f for f in album_entries if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                if not audio_files:
                    for sub in album_entries:
                        try:
                            if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                                audio_files.extend([f for f in sub.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])
                        except (FileNotFoundError, PermissionError, OSError):
                            continue
                if not audio_files:
                    continue

                sampled_metas = []
                for af in audio_files[:3]:
                    if not _is_file_accessible(af):
                        continue
                    try:
                        sampled_metas.append(get_track_metadata(af))
                    except Exception:
                        pass

                if not sampled_metas:
                    continue
                if any(_has_complete_audio_tags(m) for m in sampled_metas):
                    # Nouveau dossier niveau 2 hors index avec tags complets :
                    # consolider et propager cover.jpg dans ses pistes sans toucher aux albums déjà indexés.
                    sync_res = sync_album_cover_to_tracks(
                        album_dir,
                        force=False,
                        skip_singles_rips=True,
                        strict=False,
                        consolidate=True,
                    )
                    if sync_res.get("updated"):
                        actions_count += 1
                        try:
                            if "library_watcher" in globals() and library_watcher is not None:
                                library_watcher.refresh_signatures()
                        except Exception:
                            pass
                    continue

                art_label = artist_dir.name.strip()
                if art_label.lower() in {"artiste inconnu", "inconnu", "unknown", "unknown artist", ""}:
                    sugg_name = album_dir.name
                else:
                    sugg_name = f"{art_label} - {album_dir.name}"

                routed = _route_to_temp_external(
                    album_dir,
                    sugg_name,
                    notify_cb=notify_cb,
                    source_root=library_dir,
                )
                if routed is not None:
                    actions_count += 1
                    safe_clean_empty_artist_dir(artist_dir)
            except (FileNotFoundError, PermissionError, OSError):
                continue

    return actions_count


def heal_misplaced_albums(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Analyse les dossiers d'albums et détecte si le dossier parent d'artiste
    ne correspond pas à l'artiste issu des tags audio (ex: Renaud sous Francis Cabrel).
    Si discordance, déplace l'album vers le dossier d'artiste conforme.
    """
    if not library_dir.is_dir():
        return 0

    actions_count = 0

    # Dictionnaire mémoire instantané des albums déjà indexés pour éviter tout I/O disque
    known_map = {str(Path(a.path).resolve()).lower(): a for a in library_indexer.albums}

    # Parcourir les dossiers de niveau 1 (dossiers artistes supposés)
    try:
        artist_dirs = list(library_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Impossible de lister {library_dir} dans heal_misplaced_albums: {e}")
        return 0

    for artist_dir in artist_dirs:
        if _sync_stop_requested.is_set():
            logger.info("heal_misplaced_albums : arrêt propre demandé.")
            break
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith(".") or artist_dir.name.lower() == "_imports":
                continue
            parent_artist_name = artist_dir.name.strip()
            album_dirs = list(artist_dir.iterdir())
        except (FileNotFoundError, PermissionError, OSError):
            continue

        # Parcourir les sous-dossiers de cet artiste (dossiers albums)
        for album_dir in album_dirs:
            if _sync_stop_requested.is_set():
                break
            try:
                if not album_dir.is_dir() or album_dir.name.startswith("."):
                    continue

                # Fast-path instantané (< 0.01ms) via l'indexothèque en mémoire :
                # Si l'album est déjà indexé et que son artiste correspond au dossier parent,
                # on évite complètement d'ouvrir et lire les tags audio sur le disque Google Drive.
                alb_key = str(album_dir.resolve()).lower()
                indexed = known_map.get(alb_key)
                if indexed and indexed.artist:
                    norm_parent = normalize_text(parent_artist_name)
                    norm_indexed = normalize_text(clean_artist_name(indexed.artist))
                    if norm_parent.replace(" ", "") == norm_indexed.replace(" ", ""):
                        continue

                # Trouver des fichiers audio
                album_entries = list(album_dir.iterdir())
                audio_files = [f for f in album_entries if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                if not audio_files:
                    # Vérifier sous-dossiers CD 1, CD 2...
                    for sub in album_entries:
                        try:
                            if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                                audio_files.extend([f for f in sub.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])
                        except (FileNotFoundError, PermissionError, OSError):
                            continue
            except (FileNotFoundError, PermissionError, OSError):
                continue

            if not audio_files:
                continue

            # Échantillonner 3 fichiers audio pour identifier l'artiste réel
            sample_artists = []
            sample_albums = []
            for af in audio_files[:3]:
                try:
                    meta = get_track_metadata(af)
                    art = clean_artist_name(meta.get("album_artist") or meta.get("artist") or "")
                    alb = meta.get("album", "").strip()
                    if art:
                        sample_artists.append(art)
                    if alb:
                        sample_albums.append(alb)
                except Exception:
                    pass

            if not sample_artists:
                continue

            tag_artist = max(set(sample_artists), key=sample_artists.count)
            tag_album = max(set(sample_albums), key=sample_albums.count) if sample_albums else album_dir.name

            # Si l'artiste du dossier parent diverge de l'artiste des tags
            norm_parent = normalize_text(parent_artist_name)
            norm_tag = normalize_text(tag_artist)

            # Tolérance ponctuation / espaces sans slash (ex: 'ACDC' vs 'AC/DC')
            if norm_parent.replace(" ", "") == norm_tag.replace(" ", ""):
                continue

            if norm_tag in {"artiste inconnu", "inconnu", "unknown", "unknown artist"}:
                continue

            if norm_tag and norm_parent != norm_tag:
                # Éviter les faux-positifs 'Various Artists' pour les compilations multi-artistes
                if len(set(sample_artists)) > 1 and norm_parent in {"compilations", "various artists", "divers"}:
                    continue

                safe_tag_artist = sanitize_name(tag_artist)
                target_artist_dir = library_dir / safe_tag_artist
                target_album_dir = target_artist_dir / album_dir.name

                try:
                    target_artist_dir.mkdir(parents=True, exist_ok=True)

                    # Si le dossier de destination existe déjà (fusion d'albums)
                    if target_album_dir.exists() and target_album_dir.resolve() != album_dir.resolve():
                        # Déplacer fichier par fichier
                        for f in album_dir.iterdir():
                            dest_f = target_album_dir / f.name
                            if not dest_f.exists():
                                shutil.move(str(f), str(dest_f))
                        shutil.rmtree(str(album_dir), ignore_errors=True)
                    else:
                        shutil.move(str(album_dir), str(target_album_dir))

                    # Nettoyer l'ancien dossier artiste s'il est désormais vide
                    safe_clean_empty_artist_dir(artist_dir)
                    _remap_moved_album_references(album_dir, target_album_dir)

                    actions_count += 1
                    msg = f"🔄 Réalignement : '{album_dir.name}' replacé sous '{tag_artist}' (au lieu de '{parent_artist_name}')"
                    logger.info(msg)
                    if notify_cb:
                        notify_cb("orange", msg, str(target_album_dir))

                except Exception as e:
                    logger.error(f"Erreur déplacement album mal placé '{album_dir.name}': {e}", exc_info=True)

    return actions_count

def _remap_moved_album_references(old_dir: Path, new_dir: Path) -> None:
    """Met à jour les statistiques d'écoute et playlists utilisateur après déplacement/renommage d'album."""
    try:
        from backend.playback_stats import playback_stats
        playback_stats.remap_album_paths(old_dir, new_dir)
    except Exception:
        pass
    try:
        from backend.playlist_manager import playlist_manager
        playlist_manager.remap_album_paths(old_dir, new_dir)
    except Exception:
        pass


def heal_misnamed_albums(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Harmonise le nom du dossier de l'album s'il diverge du tag 'album' des pistes.
    Ex: dossier 'Renaud - Morgane' renommé en 'Morgane de toi'.
    """
    if not library_dir.is_dir():
        return 0

    actions_count = 0

    # Dictionnaire mémoire instantané des albums déjà indexés pour éviter tout I/O disque
    known_map = {str(Path(a.path).resolve()).lower(): a for a in library_indexer.albums}

    try:
        artist_dirs = list(library_dir.iterdir())
    except (FileNotFoundError, PermissionError, OSError) as e:
        logger.debug(f"Impossible de lister {library_dir} dans heal_misnamed_albums: {e}")
        return 0

    for artist_dir in artist_dirs:
        if _sync_stop_requested.is_set():
            logger.info("heal_misnamed_albums : arrêt propre demandé.")
            break
        try:
            if not artist_dir.is_dir() or artist_dir.name.startswith(".") or artist_dir.name.lower() == "_imports":
                continue
            album_dirs = list(artist_dir.iterdir())
        except (FileNotFoundError, PermissionError, OSError):
            continue

        for album_dir in album_dirs:
            if _sync_stop_requested.is_set():
                break
            try:
                if not album_dir.is_dir() or album_dir.name.startswith("."):
                    continue

                # Fast-path instantané (< 0.01ms) via l'indexothèque en mémoire :
                alb_key = str(album_dir.resolve()).lower()
                indexed = known_map.get(alb_key)
                if indexed and indexed.album:
                    safe_alb = sanitize_name(indexed.album)
                    if safe_alb and album_dir.name == safe_alb:
                        continue

                album_entries = list(album_dir.iterdir())
                audio_files = [f for f in album_entries if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                if not audio_files:
                    for sub in album_entries:
                        try:
                            if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                                audio_files.extend([f for f in sub.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])
                        except (FileNotFoundError, PermissionError, OSError):
                            continue
            except (FileNotFoundError, PermissionError, OSError):
                continue

            if not audio_files:
                continue

            sample_albums = []
            for af in audio_files[:3]:
                try:
                    meta = get_track_metadata(af)
                    alb = meta.get("album", "").strip()
                    if alb and alb.lower() not in {"singles & rips", "inconnu", "unknown album"}:
                        sample_albums.append(alb)
                except Exception:
                    pass

            if not sample_albums:
                continue

            tag_album = max(set(sample_albums), key=sample_albums.count)
            safe_album_name = sanitize_name(tag_album)

            # Si le nom du dossier est différent du tag album (en ignorant majuscules/minuscules strictes si équivalents)
            if safe_album_name and album_dir.name != safe_album_name:
                # Si le nom du dossier commence par "Artiste - " (format ancien pollué), le nettoyer
                norm_dir = normalize_text(album_dir.name)
                norm_tag = normalize_text(safe_album_name)

                # Si le dossier a une discordance réelle (ex: préfixé Artiste - Album dans un dossier artiste)
                should_rename = False
                if " - " in album_dir.name:
                    p = album_dir.name.split(" - ", 1)
                    if normalize_text(p[0].strip()) == normalize_text(artist_dir.name):
                        should_rename = True
                elif norm_dir != norm_tag:
                    should_rename = True

                if should_rename:
                    target_path = album_dir.parent / safe_album_name
                    is_case_only = target_path.resolve() == album_dir.resolve() and target_path.name != album_dir.name
                    if not target_path.exists() or is_case_only:
                        try:
                            if is_case_only:
                                from backend.tagger import _rename_dir_case_safe
                                _rename_dir_case_safe(album_dir, target_path)
                            else:
                                album_dir.rename(target_path)
                            _remap_moved_album_references(album_dir, target_path)
                            actions_count += 1
                            msg = f"✏️ Harmonisation : Dossier renommé en '{safe_album_name}' (au lieu de '{album_dir.name}')"
                            logger.info(msg)
                            if notify_cb:
                                notify_cb("orange", msg, str(target_path))
                        except Exception as e:
                            logger.warning(f"Impossible de renommer le dossier '{album_dir.name}' vers '{safe_album_name}': {e}")

    return actions_count

def heal_album_covers(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Phase 5 : Analyse et normalisation des jaquettes d'albums en plein carré 1:1 (Full Bleed).
    Élimine les bandes latérales pillarbox (issues des rips YouTube) et réinjecte
    l'image 1:1 dans les tags audio pour un affichage propre sur CloudBeats et les lecteurs mobiles.
    Grâce au fichier marqueur '.cover_normalized', cette passe est quasi-instantanée (< 5ms)
    sur les albums déjà traités.
    """
    if not library_dir.is_dir():
        return 0

    healed_count = 0
    known_paths = {str(Path(a.path).resolve()).lower() for a in library_indexer.albums}
    try:
        with os.scandir(str(library_dir)) as it_artists:
            for artist_entry in it_artists:
                if _sync_stop_requested.is_set():
                    break
                if not artist_entry.is_dir() or artist_entry.name.startswith(".") or artist_entry.name.lower() == "_imports":
                    continue

                try:
                    with os.scandir(artist_entry.path) as it_albums:
                        for album_entry in it_albums:
                            if _sync_stop_requested.is_set():
                                break
                            if not album_entry.is_dir() or album_entry.name.startswith("."):
                                continue

                            album_dir = Path(album_entry.path)
                            is_already_indexed = str(album_dir.resolve()).lower() in known_paths
                            cov = album_dir / "cover.jpg"
                            if not cov.exists():
                                cov_alt = album_dir / "folder.jpg"
                                if cov_alt.exists():
                                    cov = cov_alt

                            marker = album_dir / ".cover_normalized"
                            if cov.exists() and marker.exists():
                                try:
                                    if marker.stat().st_mtime >= cov.stat().st_mtime:
                                        continue
                                except Exception:
                                    pass

                            if not cov.exists():
                                try:
                                    cov_str = consolidate_album_cover(album_dir, embed_in_tracks=(not is_already_indexed))
                                    if cov_str:
                                        cov = Path(cov_str)
                                except Exception:
                                    continue

                            if cov.exists():
                                try:
                                    # Pour les albums déjà indexés, ne jamais déclencher de réécriture massive
                                    # d'un cover.jpg déjà 1:1 juste parce que .cover_embedded_state.json est absent.
                                    if normalize_cover_artwork(cov, embed_in_tracks=(not is_already_indexed)):
                                        healed_count += 1
                                        if notify_cb:
                                            notify_cb("orange", f"🖼️ Pochette 1:1 plein carré normalisée : {album_dir.name}", str(album_dir))
                                except Exception as err:
                                    logger.debug(f"Erreur heal_album_covers pour '{album_dir.name}': {err}")

                except Exception as err:
                    logger.debug(f"Erreur scan albums pour '{artist_entry.name}': {err}")

    except Exception as e:
        logger.warning(f"Erreur lors de la phase heal_album_covers: {e}")

    return healed_count

def _schedule_next_cover_backfill_pass(library_dir: Path, delay_sec: float = COVER_BACKFILL_CONTINUATION_DELAY_SEC) -> None:
    """Planifie une passe différée légère hors _sync_lock pour terminer le rattrapage sans intervention manuelle."""
    global _cover_backfill_timer
    with _cover_backfill_timer_lock:
        if _cover_backfill_timer is not None:
            try:
                _cover_backfill_timer.cancel()
            except Exception:
                pass
            _cover_backfill_timer = None
        if _sync_stop_requested.is_set():
            return

        def _run_deferred():
            try:
                if not _sync_stop_requested.is_set() and not _sync_lock.locked():
                    backfill_legacy_album_covers(library_dir, schedule_next=True)
            except Exception as err:
                logger.debug(f"Erreur passe différée backfill_legacy_album_covers : {err}")

        t = threading.Timer(max(0.5, float(delay_sec)), _run_deferred)
        t.daemon = True
        t.name = "CoverBackfillTimer"
        _cover_backfill_timer = t
        t.start()


def _is_album_cover_state_up_to_date(album_dir: Path) -> bool:
    """Vérification rapide (< 0.5 ms) si .cover_embedded_state.json est déjà aligné avec cover.jpg."""
    from backend.tagger_pkg.covers import COVER_STATE_FILENAME, _collect_album_audio_files, _compute_file_sha1, _file_sig, _rel_track_key

    cov = album_dir / "cover.jpg"
    state_path = album_dir / COVER_STATE_FILENAME
    if not cov.is_file() or not state_path.is_file():
        return False
    try:
        raw = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return False
        cov_sha1 = _compute_file_sha1(cov)
        if str(raw.get("cover_sha1") or "") != cov_sha1:
            return False
        if str(raw.get("skip_reason") or "") == "distinct_track_covers":
            return True
        prev_files = raw.get("files")
        if not isinstance(prev_files, dict):
            return False
        for af in _collect_album_audio_files(album_dir):
            key = _rel_track_key(album_dir, af)
            sig = _file_sig(af)
            if sig is None or prev_files.get(key) != sig:
                return False
        return True
    except Exception:
        return False


def backfill_legacy_album_covers(
    library_dir: Path,
    max_writes: Optional[int] = None,
    max_inspects: Optional[int] = None,
    schedule_next: bool = False,
) -> dict:
    """
    Rattrapage progressif et non bloquant (exécuté hors _sync_lock) des anciens albums
    déjà indexés dont des pistes n'ont pas encore la pochette cover.jpg embarquée.
    Respecte un quota par passe, _sync_stop_requested, un cooldown sur les fichiers verrouillés,
    et préserve Singles & Rips / .playlist_meta.json / pseudo-compilations.
    """
    stats = {
        "albums_updated": 0,
        "tracks_embedded": 0,
        "already_ok": 0,
        "locked_or_skipped": 0,
        "remaining": 0,
        "interrupted": False,
    }
    if not library_dir or not library_dir.is_dir():
        return stats
    if not _cover_backfill_lock.acquire(blocking=False):
        return stats

    eff_max_writes = COVER_BACKFILL_MAX_WRITES_PER_PASS if max_writes is None else max(1, int(max_writes))
    eff_max_inspects = COVER_BACKFILL_MAX_INSPECTS_PER_PASS if max_inspects is None else max(1, int(max_inspects))
    now = time.monotonic()

    try:
        candidates: List[Path] = []
        with os.scandir(str(library_dir)) as it_artists:
            for artist_entry in sorted(it_artists, key=lambda e: e.name.lower()):
                if not artist_entry.is_dir() or artist_entry.name.startswith(".") or artist_entry.name.lower() == "_imports":
                    continue
                try:
                    with os.scandir(artist_entry.path) as it_albums:
                        for album_entry in sorted(it_albums, key=lambda e: e.name.lower()):
                            if not album_entry.is_dir() or album_entry.name.startswith("."):
                                continue
                            alb_dir = Path(album_entry.path)
                            if alb_dir.name.strip().lower() in {"singles & rips", "singles and rips"}:
                                continue
                            if (alb_dir / ".playlist_meta.json").is_file():
                                continue
                            if not (alb_dir / "cover.jpg").is_file():
                                continue
                            alb_key = str(alb_dir.resolve()).lower()
                            if _cover_backfill_locked_until.get(alb_key, 0.0) > now:
                                continue
                            if _is_album_cover_state_up_to_date(alb_dir):
                                continue
                            candidates.append(alb_dir)
                except OSError:
                    continue

        inspects_done = 0
        for idx, alb_dir in enumerate(candidates):
            if _sync_stop_requested.is_set():
                stats["interrupted"] = True
                stats["remaining"] = len(candidates) - idx
                break
            if stats["albums_updated"] >= eff_max_writes or inspects_done >= eff_max_inspects:
                stats["remaining"] = len(candidates) - idx
                break

            inspects_done += 1
            with suspend_library_watcher(refresh_signatures=False):
                res = sync_album_cover_to_tracks(
                    alb_dir,
                    force=False,
                    skip_singles_rips=True,
                    strict=False,
                    consolidate=False,
                )

            if res.get("updated"):
                stats["albums_updated"] += 1
                stats["tracks_embedded"] += len(res["updated"])
            elif res.get("reason") == "distinct_track_covers":
                stats["locked_or_skipped"] += 1
            elif res.get("locked"):
                stats["locked_or_skipped"] += len(res["locked"])
                alb_key = str(alb_dir.resolve()).lower()
                _cover_backfill_locked_until[alb_key] = time.monotonic() + COVER_BACKFILL_LOCKED_COOLDOWN_SEC
            elif res.get("skipped") and not res.get("failed") and not res.get("unsupported"):
                stats["already_ok"] += 1
            elif res.get("unsupported") or res.get("failed"):
                stats["locked_or_skipped"] += len(res.get("unsupported") or []) + len(res.get("failed") or [])

        if stats["albums_updated"] > 0:
            try:
                if "library_watcher" in globals() and library_watcher is not None:
                    library_watcher.refresh_signatures()
            except Exception:
                pass

        if stats["albums_updated"] > 0 or stats["already_ok"] > 0 or stats["locked_or_skipped"] > 0:
            logger.info(
                f"Rattrapage jaquettes : {stats['albums_updated']} album(s) mis à jour, "
                f"{stats['tracks_embedded']} piste(s) embarquée(s), "
                f"{stats['already_ok']} déjà conforme(s), "
                f"{stats['locked_or_skipped']} ignorée(s)/verrouillée(s), "
                f"{stats['remaining']} restant(s)"
            )

        if schedule_next and stats["remaining"] > 0 and not stats["interrupted"] and not _sync_stop_requested.is_set():
            _schedule_next_cover_backfill_pass(library_dir)

        return stats
    finally:
        _cover_backfill_lock.release()


def heal_misplaced_videos(
    library_dir: Path,
    notify_cb: Optional[Callable[[str, str, str], None]] = None
) -> int:
    """
    Rapatrie automatiquement les fichiers vidéo qui auraient été déposés ou classés
    par erreur dans la bibliothèque audio (notamment sous 'Singles & Rips' ou à la racine d'un artiste)
    vers la Vidéothèque locale (clips ou concerts selon durée/mots-clés).
    """
    if not library_dir.is_dir():
        return 0

    actions_count = 0
    # Scanne tous les fichiers de la bibliothèque musicale
    for root, dirs, files in os.walk(str(library_dir), onerror=lambda err: None):
        if _sync_stop_requested.is_set():
            break
        dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in {"_hors_analyse", "_imports", "previews", "cache", ".cache"}]
        for f in files:
            p = Path(root) / f
            try:
                ext = p.suffix.lower()
                if ext in VIDEO_EXTENSIONS and is_real_video_file(p):
                    rel = p.relative_to(library_dir)
                    artist_hint = None
                    if len(rel.parts) >= 2 and rel.parts[0].lower() not in {"singles & rips", "temp", "_imports"}:
                        artist_hint = rel.parts[0]

                    dest = route_video_to_videotheque(p, preferred_artist=artist_hint)
                    if dest:
                        actions_count += 1
                        msg = f"🎬 Rapatriement vidéo vers la Vidéothèque : '{p.name}' rangé dans '{dest.parent.name}'"
                        logger.info(msg)
                        if notify_cb:
                            notify_cb("orange", msg, str(dest))

                        # Nettoyer le dossier parent s'il est devenu vide (ex: Singles & Rips vidé)
                        parent = p.parent
                        try:
                            if parent != library_dir and not any(parent.iterdir()):
                                parent.rmdir()
                        except Exception:
                            pass
            except (FileNotFoundError, PermissionError, OSError) as err:
                logger.debug(f"Fichier ignoré durant heal_misplaced_videos ({p.name}): {err}")
            except Exception as err:
                logger.debug(f"Erreur rapatriement vidéo {p.name}: {err}")

    if actions_count > 0:
        video_indexer.invalidate_cache()
    return actions_count

_QUARANTINE_COMPANION_EXTS = (".jpg", ".jpeg", ".png", ".webp", ".type")


def _next_unique_quarantine_dir(parent: Path, base_name: str) -> Path:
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


def quarantine_loose_library_media_to_sas(
    *,
    video_dir: Optional[str | Path] = None,
    library_dir: Optional[str | Path] = None,
    temp_dir: Optional[str | Path] = None,
) -> dict:
    """
    Intercepte les fichiers medias poses en vrac a la racine de la videotheque,
    a la racine de la bibliotheque musicale, ou dans <library_dir>/_imports/,
    et les deplace en brut dans temp_downloads/_external/<dossier>/ sans toucher
    aux sous-dossiers d'artistes ni aux fichiers verrouilles en cours de copie.
    """
    ext_root = Path(temp_dir or config.temp_download_dir) / "_external"
    all_media_exts = set(AUDIO_EXTENSIONS) | set(VIDEO_EXTENSIONS)
    video_moved = 0
    audio_moved = 0
    imports_moved = 0
    moved_paths: List[str] = []

    def _move_loose_file(item: Path) -> bool:
        ext_root.mkdir(parents=True, exist_ok=True)
        dest_dir = _next_unique_quarantine_dir(ext_root, item.stem)
        dest_dir.mkdir(parents=True, exist_ok=True)
        try:
            shutil.move(str(item), str(dest_dir / item.name))
        except (PermissionError, OSError) as err:
            logger.debug(f"Quarantaine Sas ignoree (fichier verrouille/inaccessible) '{item}': {err}")
            try:
                dest_dir.rmdir()
            except OSError:
                pass
            return False
        for c_ext in _QUARANTINE_COMPANION_EXTS:
            comp = item.with_suffix(c_ext)
            if comp.is_file():
                try:
                    shutil.move(str(comp), str(dest_dir / comp.name))
                except (PermissionError, OSError):
                    pass
        moved_paths.append(str(dest_dir.resolve()))
        return True

    # 1. Racine de la videotheque (fichiers directs uniquement, jamais les sous-dossiers artistes)
    if video_dir is not None:
        v_dir = Path(video_dir)
        if v_dir.is_dir():
            for item in list(v_dir.iterdir()):
                if not item.is_file() or item.name.startswith("."):
                    continue
                if item.suffix.lower() not in all_media_exts:
                    continue
                if _move_loose_file(item):
                    video_moved += 1
                    try:
                        from backend.video_indexer import video_indexer
                        video_indexer.remove_video_by_path(item)
                    except Exception:
                        pass
            if video_moved > 0:
                try:
                    from backend.video_indexer import video_indexer
                    video_indexer.prune_missing_from_disk_cache(v_dir)
                except Exception:
                    pass

    # 2. Racine de la bibliotheque musicale + dossier _imports/
    if library_dir is not None:
        l_dir = Path(library_dir)
        if l_dir.is_dir():
            for item in list(l_dir.iterdir()):
                if not item.is_file() or item.name.startswith("."):
                    continue
                if item.suffix.lower() not in all_media_exts:
                    continue
                if _move_loose_file(item):
                    audio_moved += 1

            imports_dir = l_dir / "_imports"
            if imports_dir.is_dir():
                for item in list(imports_dir.iterdir()):
                    if item.name.startswith(".") or item.name.lower() == "_hors_analyse":
                        continue
                    if item.is_dir():
                        has_media = any(
                            f.is_file() and f.suffix.lower() in all_media_exts
                            for f in item.rglob("*")
                        )
                        if not has_media:
                            continue
                        ext_root.mkdir(parents=True, exist_ok=True)
                        dest_dir = _next_unique_quarantine_dir(ext_root, item.name)
                        try:
                            shutil.move(str(item), str(dest_dir))
                            moved_paths.append(str(dest_dir.resolve()))
                            imports_moved += 1
                        except (PermissionError, OSError) as err:
                            logger.debug(f"Quarantaine _imports dossier ignoree '{item}': {err}")
                    elif item.is_file() and item.suffix.lower() in all_media_exts:
                        if _move_loose_file(item):
                            imports_moved += 1

    total_moved = video_moved + audio_moved + imports_moved
    if total_moved > 0:
        if _global_temp_updated_callback:
            try:
                _global_temp_updated_callback()
            except Exception:
                pass
        else:
            try:
                from backend.ws_manager import dispatch_temp_updated
                dispatch_temp_updated()
            except Exception:
                pass

    return {
        "moved_count": total_moved,
        "video_moved": video_moved,
        "audio_moved": audio_moved,
        "imports_moved": imports_moved,
        "moved_paths": moved_paths,
    }


def synchronize_collection(
    library_dir: Optional[str | Path] = None,
    notify_cb: Optional[Callable[[str, str, str], None]] = None,
    is_automatic: bool = False
) -> dict:
    """
    Exécute le cycle complet d'analyse, harmonisation et auto-réparation de la collection.
    Émet les événements oranges au fur et à mesure et l'événement vert final (sauf en veille automatique si 0 action).
    """
    global _global_event_callback
    eff_notify = notify_cb or _global_event_callback

    target_dir = Path(library_dir) if library_dir else (Path(config.library_dir) if config.library_dir else None)
    if not target_dir or not target_dir.is_dir():
        return {"status": "skipped", "reason": "no_library_dir", "actions_count": 0}

    # Empêcher les synchronisations concurrentes sur le même répertoire
    if not _sync_lock.acquire(blocking=False):
        logger.debug("Synchronisation déjà en cours, passe ignorée.")
        return {"status": "in_progress", "actions_count": 0}

    _sync_stop_requested.clear()
    total_actions = 0
    start_time = time.perf_counter()
    global _last_clean_sync_signature

    if _global_status_callback:
        try:
            _global_status_callback(True, "music_sync", "Collection Musique", f"Analyse & auto-organisation de {target_dir.name}...")
        except Exception:
            pass

    try:
        # Phase 0 : Interception vers le Sas temporaire des fichiers en vrac (racines Musique & Videos + _imports/)
        eff_video_dir = None
        _vid_idx = None
        try:
            from backend.video_indexer import video_indexer as _vid_idx
            eff_video_dir = _vid_idx.get_video_dir()
        except Exception:
            eff_video_dir = None
        q_res = quarantine_loose_library_media_to_sas(library_dir=target_dir, video_dir=eff_video_dir)
        if int(q_res.get("video_moved", 0) or 0) > 0 and _vid_idx is not None and eff_video_dir is not None:
            try:
                _vid_idx.prune_missing_from_disk_cache(eff_video_dir)
            except Exception:
                pass
        total_actions += int(q_res.get("moved_count", 0) or 0)

        # ── Optimisation Phase 125 : empreinte de structure ──────────────────────────
        # En mode automatique, si la structure des dossiers artiste/album n'a pas changé
        # depuis le dernier sync propre, on saute les phases heal_* coûteuses (qui lisent
        # les tags audio) et on ne fait qu'un scan incrémental ultra-rapide.
        # En mode manuel (bouton Synchroniser), on force toujours le cycle complet.
        current_fingerprint = _compute_structure_fingerprint(target_dir)
        structure_unchanged = (
            is_automatic
            and current_fingerprint is not None
            and _last_clean_sync_signature is not None
            and current_fingerprint == _last_clean_sync_signature
        )

        if structure_unchanged:
            logger.debug("Sync auto : structure inchangée — phases heal skippées, scan incrémental uniquement.")
            # Phase 4 légère : nettoyer les dossiers vides (audio + vidéo)
            total_actions += heal_empty_artist_dirs(target_dir)
            pruned_empty = prune_empty_library_dirs(library_dir=target_dir, video_dir=eff_video_dir)
            total_actions += pruned_empty
            if pruned_empty > 0 and _vid_idx is not None and eff_video_dir is not None:
                try:
                    _vid_idx.prune_missing_from_disk_cache(eff_video_dir)
                except Exception:
                    pass
        else:
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 0 (_imports).")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 0.5 : Rapatriement automatique des vidéos égarées dans la collection audio vers la Vidéothèque
            total_actions += heal_misplaced_videos(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 0.5 (vidéos).")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 1 : Rangement des pistes orphelines (en vrac)
            total_actions += heal_loose_tracks(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 1.")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 1.5 : Interception vers le Sas des nouveaux dossiers niveau 2 sans tags complets
            total_actions += heal_untagged_new_albums(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("Arrêt propre LibrarySync validé après Phase 1.5 (Sas).")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 2 : Réalignement des dossiers d'albums mal placés
            total_actions += heal_misplaced_albums(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 2.")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 3 : Harmonisation des noms de dossiers d'albums
            total_actions += heal_misnamed_albums(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 3.")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 4 : Nettoyage automatique des dossiers artistes orphelins ou vides
            total_actions += heal_empty_artist_dirs(target_dir)

            # Phase 5 : Normalisation plein carré 1:1 des jaquettes (anti-pillarbox)
            total_actions += heal_album_covers(target_dir, eff_notify)
            if _sync_stop_requested.is_set():
                logger.info("🛑 Arrêt propre LibrarySync validé après Phase 5.")
                return {"status": "interrupted_cleanly", "actions_count": total_actions}

            # Phase 6 : Balayage global des dossiers vides / résidus sûrs (audio + vidéo)
            pruned_empty = prune_empty_library_dirs(library_dir=target_dir, video_dir=eff_video_dir)
            total_actions += pruned_empty
            if pruned_empty > 0 and _vid_idx is not None and eff_video_dir is not None:
                try:
                    _vid_idx.prune_missing_from_disk_cache(eff_video_dir)
                except Exception:
                    pass

        # Mémoriser la signature si le cycle complet n'a généré aucune action
        if total_actions == 0 and current_fingerprint is not None:
            _last_clean_sync_signature = current_fingerprint
            _save_persisted_fingerprint(current_fingerprint)
        elif total_actions > 0:
            # La structure a changé (heals ont agi) → invalider la signature pour forcer le prochain cycle complet
            _last_clean_sync_signature = None
            _save_persisted_fingerprint(None)

        # Mesurer l'état avant réconciliation
        prev_albums_count = len(library_indexer.albums)

        # Si l'arrêt n'a pas été demandé, mettre à jour l'index incrémentalement.
        # Phase 125 : on utilise force=False — le scan incrémental est désormais fiable
        # (vérifie mtime AVANT de lire les fichiers audio → quasi-instantané si rien n'a changé).
        # Les phases heal_* précédentes ont déjà déplacé/renommé les dossiers concernés,
        # ce qui met à jour leur mtime → ils seront correctement re-scannés.
        if not _sync_stop_requested.is_set():
            library_indexer.scan(force=False, custom_dir=str(target_dir))
            if _global_library_updated_callback:
                try:
                    _global_library_updated_callback()
                except Exception as e:
                    logger.debug(f"Erreur callback _global_library_updated_callback: {e}")

        new_albums_count = len(library_indexer.albums)
        duration = time.perf_counter() - start_time
        logger.info(f"Synchronisation de la collection terminée : {total_actions} action(s) menée(s), {new_albums_count} albums indexés en {duration:.2f}s.")

        # Notification finale verte (silencieuse en mode automatique si aucune modification physique ni action requise)
        if eff_notify:
            if total_actions > 0:
                final_msg = f"Collection 100% synchronisée : {total_actions} élément(s) remis en ordre conforme aux tags !"
                eff_notify("green", final_msg, str(target_dir))
            elif new_albums_count != prev_albums_count:
                diff = new_albums_count - prev_albums_count
                if diff > 0:
                    final_msg = f"Collection actualisée : +{diff} nouvel(s) album(s) détecté(s) ({new_albums_count} au total)"
                else:
                    final_msg = f"Collection actualisée : {abs(diff)} album(s) retiré(s) ({new_albums_count} au total)"
                eff_notify("green", final_msg, str(target_dir))
            elif not is_automatic:
                final_msg = f"Collection 100% synchronisée : Tous les dossiers et fichiers sont conformes ({new_albums_count} albums)"
                eff_notify("green", final_msg, str(target_dir))

        return {
            "status": "success",
            "actions_count": total_actions,
            "albums_count": new_albums_count,
            "duration_seconds": round(duration, 2),
            "library_dir": str(target_dir)
        }

    except Exception as e:
        logger.error(f"Erreur durant la synchronisation de collection : {e}", exc_info=True)
        return {"status": "error", "error": str(e), "actions_count": total_actions}
    finally:
        _sync_stop_requested.clear()
        _sync_lock.release()
        if _global_status_callback:
            try:
                _global_status_callback(False, "music_sync", "Collection Musique", "Synchronisation terminée")
            except Exception:
                pass
        # Planifier le rattrapage progressif des jaquettes hors _sync_lock (sans bloquer les éditions)
        if target_dir and target_dir.is_dir():
            _schedule_next_cover_backfill_pass(target_dir, delay_sec=2.0)

class LibraryWatcher(threading.Thread):
    """
    Moniteur d'arrière-plan silencieux et basse consommation (0% CPU).
    Surveille périodiquement les modifications externes sur le répertoire de collection
    en comparant les signatures de surface des fichiers audio (taille, mtime) et de la structure de dossiers,
    sans être perturbé par les timestamps mtime volatils des dossiers modifiés par Windows/Google Drive.
    """
    def __init__(self, check_interval: float = 2.0):
        super().__init__(name="LibraryWatcherThread", daemon=True)
        self.check_interval = check_interval
        self._stop_event = threading.Event()
        self._poll_lock = threading.Lock()
        self._last_signature: Optional[Tuple] = None
        self._last_temp_signature: Optional[Tuple] = None

    @property
    def _running(self) -> bool:
        return not self._stop_event.is_set()

    @_running.setter
    def _running(self, value: bool) -> None:
        if value:
            self._stop_event.clear()
        else:
            self._stop_event.set()

    def stop(self, wait: bool = False, timeout: float = 2.0):
        self._stop_event.set()
        if wait and self.is_alive() and threading.current_thread() is not self:
            self.join(timeout=timeout)

    def compute_signature(self, target_dir: Path) -> Optional[Tuple]:
        """
        Calcule une signature légère de surface (< 4ms) sans ouvrir les tags audio :
        - Dossiers : simple nom de structure (l'évolution du mtime dossier est ignorée pour éliminer les faux positifs).
        - Fichiers audio : nom, taille et mtime réel (à tous les niveaux : racine, artiste, album et sous-dossiers disque).
        """
        if not target_dir.is_dir():
            return None
        entries = []
        try:
            with os.scandir(str(target_dir)) as it:
                for entry in it:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir():
                            entries.append((entry.name, "", 1, 0, 0))
                            with os.scandir(entry.path) as sub_it:
                                for sub in sub_it:
                                    if sub.name.startswith("."):
                                        continue
                                    try:
                                        if sub.is_dir():
                                            entries.append((entry.name, sub.name, 1, 0, 0))
                                            with os.scandir(sub.path) as album_it:
                                                for item in album_it:
                                                    if item.name.startswith("."):
                                                        continue
                                                    try:
                                                        if item.is_file():
                                                            if Path(item.name).suffix.lower() in AUDIO_EXTENSIONS:
                                                                ist = item.stat()
                                                                entries.append((entry.name, f"{sub.name}/{item.name}", 0, round(ist.st_mtime), ist.st_size))
                                                        elif item.is_dir():
                                                            entries.append((entry.name, f"{sub.name}/{item.name}", 1, 0, 0))
                                                            with os.scandir(item.path) as disc_it:
                                                                for d_item in disc_it:
                                                                    try:
                                                                        if not d_item.name.startswith(".") and d_item.is_file():
                                                                            if Path(d_item.name).suffix.lower() in AUDIO_EXTENSIONS:
                                                                                dst = d_item.stat()
                                                                                entries.append((entry.name, f"{sub.name}/{item.name}/{d_item.name}", 0, round(dst.st_mtime), dst.st_size))
                                                                    except (FileNotFoundError, PermissionError, OSError):
                                                                        pass
                                                    except (FileNotFoundError, PermissionError, OSError):
                                                        pass
                                        elif sub.is_file():
                                            if Path(sub.name).suffix.lower() in AUDIO_EXTENSIONS:
                                                sub_st = sub.stat()
                                                entries.append((entry.name, sub.name, 0, round(sub_st.st_mtime), sub_st.st_size))
                                    except (FileNotFoundError, PermissionError, OSError):
                                        pass
                        elif entry.is_file():
                            if Path(entry.name).suffix.lower() in AUDIO_EXTENSIONS:
                                st = entry.stat()
                                entries.append((entry.name, "", 0, round(st.st_mtime), st.st_size))
                    except (FileNotFoundError, PermissionError, OSError):
                        pass
        except (FileNotFoundError, PermissionError, OSError):
            return None
        entries.sort()
        return tuple(entries)

    def refresh_signatures(self) -> None:
        """Recalcule et mémorise silencieusement les signatures courantes de library_dir et temp_downloads."""
        try:
            lib_dir = config.library_dir
            if lib_dir and os.path.isdir(lib_dir):
                self._last_signature = self.compute_signature(Path(lib_dir))
        except Exception:
            pass
        try:
            temp_dir = getattr(config, "temp_download_dir", None) or getattr(config, "temp_dir", None)
            if temp_dir and os.path.isdir(temp_dir):
                self._last_temp_signature = self.compute_signature(Path(temp_dir))
        except Exception:
            pass

    def poll_once(self, settle_delay: bool = True) -> Tuple[bool, bool]:
        """
        Effectue un cycle de vérification sur library_dir et temp_downloads.
        Retourne (lib_changed, temp_changed).
        Un changement uniquement dans temp_downloads déclenche _global_temp_updated_callback
        sans jamais déclencher _global_library_updated_callback.
        Si suspend_library_watcher() est actif ou qu'un poll est déjà en cours, le cycle est immédiatement court-circuité.
        """
        if is_library_watcher_suspended():
            return False, False
        if not self._poll_lock.acquire(blocking=False):
            return False, False

        try:
            if is_library_watcher_suspended():
                return False, False

            lib_changed = False
            temp_changed = False

            # 1. Surveillance de la Collection musicale
            lib_dir = config.library_dir
            if lib_dir and os.path.isdir(lib_dir):
                target_path = Path(lib_dir)
                sig = self.compute_signature(target_path)

                if is_library_watcher_suspended():
                    return False, False

                if self._last_signature is None:
                    self._last_signature = sig
                    # Réconciliation proactive au démarrage : vérifier si des fichiers ont été ajoutés/supprimés hors ligne.
                    prev_cnt = len(library_indexer.albums)
                    scan_res = library_indexer.scan(force=False, custom_dir=str(target_path))
                    new_cnt = scan_res.get("albums_count", len(library_indexer.albums))
                    if new_cnt != prev_cnt:
                        logger.info(f"Réconciliation hors-ligne au démarrage : {prev_cnt} -> {new_cnt} album(s).")
                        if _global_library_updated_callback:
                            try:
                                _global_library_updated_callback()
                            except Exception:
                                pass
                    # Exécuter aussi une vérification d'auto-organisation silencieuse si nécessaire
                    synchronize_collection(target_path, is_automatic=True)
                    self._last_signature = self.compute_signature(target_path)
                elif sig is not None and sig != self._last_signature:
                    if settle_delay:
                        is_deletion = bool(self._last_signature is not None and len(sig) < len(self._last_signature))
                        delay_s = 0.1 if is_deletion else 1.2
                        if self._stop_event.wait(timeout=delay_s):
                            return False, False
                    if is_library_watcher_suspended():
                        return False, False
                    lib_changed = True
                    is_deletion = bool(self._last_signature is not None and len(sig) < len(self._last_signature))
                    logger.info(f"Changement détecté dans la collection musicale (suppression={is_deletion})...")

                    res = synchronize_collection(target_path, is_automatic=True)
                    if res.get("status") != "in_progress":
                        self._last_signature = self.compute_signature(target_path)

            # 2. Surveillance du Dossier Temporaire / Sas de Téléchargement de l'Atelier
            temp_dir = getattr(config, "temp_download_dir", None) or getattr(config, "temp_dir", None)
            if temp_dir and os.path.isdir(temp_dir):
                target_temp = Path(temp_dir)
                temp_sig = self.compute_signature(target_temp)
                if self._last_temp_signature is None:
                    self._last_temp_signature = temp_sig
                elif temp_sig != self._last_temp_signature:
                    temp_changed = True
                    logger.info("Changement externe détecté dans le dossier temporaire (temp_downloads)...")
                    self._last_temp_signature = temp_sig
                    cb = _global_temp_updated_callback if _global_temp_updated_callback is not None else _global_library_updated_callback
                    if cb:
                        try:
                            cb()
                        except Exception:
                            pass

            return lib_changed, temp_changed
        finally:
            self._poll_lock.release()

    def run(self):
        logger.info(f"Démarrage du moniteur d'arrière-plan de collection (intervalle: {self.check_interval}s).")
        # Attendre 2 secondes au démarrage initial (interrompable immédiatement par stop())
        if self._stop_event.wait(timeout=2.0):
            return

        stable_cycles = 0
        while not self._stop_event.is_set():
            had_change = False
            try:
                lib_changed, temp_changed = self.poll_once(settle_delay=True)
                had_change = lib_changed or temp_changed
            except Exception as e:
                logger.debug(f"Exception dans LibraryWatcher: {e}")

            if had_change:
                stable_cycles = 0
            else:
                stable_cycles += 1

            # Rythme adaptatif éco-responsable (évite le matraquage disque en cas d'inactivité de 1h-2h) :
            if stable_cycles > 60:
                current_interval = 30.0
            elif stable_cycles > 30:
                current_interval = 15.0
            elif stable_cycles > 10:
                current_interval = 5.0
            else:
                current_interval = self.check_interval

            # Veille interrompable instantanément par stop()
            if self._stop_event.wait(timeout=current_interval):
                break

# Instance singleton du moniteur
library_watcher = LibraryWatcher()
