"""
Module d'édition, suppression sécurisée et réorganisation atomique de la collection.

Garantit le principe de vérité issue des tags (Tag-First Truth) :
- Chaque modification d'artiste, d'album ou de titre répercute immédiatement les tags Kid3,
  renomme/déplace les fichiers et dossiers selon la hiérarchie SoundStash, nettoie les
  dossiers devenus vides, met à jour l'indexothèque, les playlists, les statistiques
  d'écoute et actualise la signature de LibraryWatcher pour éviter tout conflit ou retour arrière.
"""

from contextlib import contextmanager
import ctypes
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import time
from typing import Any, Dict, List, Optional, Tuple

from backend.config import KID3_CLI_PATH, config
import backend.library_sync as library_sync_mod
from backend.library_indexer import DISC_SUBFOLDER_RE, library_indexer, normalize_text
from backend.logger import get_logger
from backend.playback_stats import playback_stats
from backend.playlist_manager import playlist_manager
from backend.tagger import (
    AUDIO_EXTENSIONS,
    _kid3_escape,
    _rename_dir_case_safe,
    apply_tags_to_album,
    clean_artist_name,
    clean_track_title,
    consolidate_album_cover,
    extract_4digit_year,
    get_album_tracks_metadata_batch,
    get_track_metadata,
    invalidate_album_cache,
    is_empty_or_na,
    parse_track_filename,
    safe_rmtree,
    sanitize_folder_name,
    sync_album_cover_to_tracks,
)
from backend.tagger_pkg.fs_utils import check_writable_media_files
from backend.video_indexer import VIDEO_EXTENSIONS, video_indexer

logger = get_logger(__name__)

_RESIDUAL_FILES = {
    "desktop.ini",
    "thumbs.db",
    "ehthumbs.db",
    ".ds_store",
    "cover.jpg",
    "cover.jpeg",
    "cover.png",
    "cover.webp",
    "folder.jpg",
    "folder.jpeg",
    "folder.png",
    "folder.webp",
    "poster.jpg",
    "poster.jpeg",
    "poster.png",
    "poster.webp",
    "front.jpg",
    ".album_meta.json",
    ".album_type",
    ".cover_normalized",
    ".editor_draft.json",
    ".playlist_meta.json",
}

_VIDEO_RESIDUAL_EXTENSIONS = {".type", ".srt", ".vtt", ".nfo", ".jpg", ".jpeg", ".png", ".webp"}

_PROTECTED_VIDEO_CATEGORY_DIRS = {"clips", "concerts", "spectacles"}


def _clear_readonly_and_system_attrs(path: Path) -> None:
    """Retire les attributs Lecture seule / Cache / Systeme (Windows d-r--- et ---hs-)."""
    try:
        if os.name == "nt":
            res = ctypes.windll.kernel32.SetFileAttributesW(str(path), 0x80)
            if not res:
                os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
        else:
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
    except Exception:
        try:
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
        except Exception:
            pass


def _rmdir_with_retry(directory: Path, retries: int = 4, delay_sec: float = 0.12) -> bool:
    """Supprime un dossier vide avec retry et retrait des attributs lecture seule (Windows/Google Drive)."""
    last_exc: Optional[OSError] = None
    for attempt in range(max(1, retries)):
        if not directory.exists():
            return True
        try:
            _clear_readonly_and_system_attrs(directory)
            directory.rmdir()
            return True
        except OSError as exc:
            last_exc = exc
            try:
                if any(directory.iterdir()):
                    return False
            except OSError:
                pass
            if attempt < retries - 1:
                time.sleep(delay_sec)
    if directory.exists() and last_exc is not None:
        logger.warning(f"Impossible de supprimer le dossier vide {directory}: {last_exc}")
    return not directory.exists()

_FEAT_RE = re.compile(r"(\s+(?:feat\.?|ft\.?|featuring)\s+.+)$", re.IGNORECASE)


class CollectionEditBusyError(RuntimeError):
    """Levée lorsque la synchronisation de la bibliothèque reste occupée."""


def _format_size(num_bytes: int) -> str:
    if num_bytes < 1024 * 1024:
        return f"{num_bytes / 1024:.1f} Ko"
    if num_bytes < 1024 * 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.1f} Mo"
    return f"{num_bytes / (1024 * 1024 * 1024):.2f} Go"


def _get_allowed_roots(include_video: bool = True) -> List[Path]:
    candidates: List[Any] = [
        getattr(config, "library_dir", None),
        getattr(config, "temp_download_dir", None),
        getattr(config, "export_dir", None),
    ]
    if include_video:
        candidates.extend([
            getattr(config, "video_library_dir", None),
            getattr(config, "video_export_dir", None),
        ])
        try:
            candidates.append(video_indexer.get_video_dir())
        except Exception:
            pass
    roots: List[Path] = []
    seen = set()
    for raw in candidates:
        if not raw:
            continue
        try:
            p = Path(raw).resolve()
            key = str(p).lower()
            if p.exists() and key not in seen:
                seen.add(key)
                roots.append(p)
        except Exception:
            continue
    return roots


def _validate_target_path(raw_path: str | Path, include_video: bool = True) -> Path:
    if not raw_path or not str(raw_path).strip():
        raise ValueError("Chemin requis.")
    p = Path(raw_path).resolve()
    roots = _get_allowed_roots(include_video=include_video)
    root_keys = {str(r).lower() for r in roots}
    if str(p).lower() in root_keys:
        raise PermissionError("Opération interdite sur un dossier racine.")
    if not any(p.is_relative_to(r) for r in roots):
        raise PermissionError("Chemin hors des répertoires autorisés.")
    return p


def _is_inside_library(p: Path) -> Optional[Path]:
    lib_dir = getattr(config, "library_dir", None)
    if not lib_dir:
        return None
    try:
        lib_root = Path(lib_dir).resolve()
        if lib_root.exists() and p.resolve().is_relative_to(lib_root) and p.resolve() != lib_root:
            return lib_root
    except Exception:
        pass
    return None


def _move_to_recycle_bin(target_path: Path) -> bool:
    """Déplace un fichier ou dossier vers la Corbeille Windows."""
    if not target_path.exists():
        return True
    try:
        esc_path = str(target_path.resolve()).replace("'", "''")
        if target_path.is_dir():
            ps_code = (
                "Add-Type -AssemblyName Microsoft.VisualBasic; "
                f"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('{esc_path}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        else:
            ps_code = (
                "Add-Type -AssemblyName Microsoft.VisualBasic; "
                f"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('{esc_path}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_code],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        return not target_path.exists()
    except Exception as e:
        logger.warning(f"Erreur PowerShell SendToRecycleBin pour {target_path}: {e}")
        return False


_DELETE_RETRY_WINERRORS = (5, 32, 145)
_DELETE_RETRY_DELAYS = (0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.40, 0.40)


def _is_retryable_delete_error(exc: BaseException) -> bool:
    if isinstance(exc, PermissionError):
        return True
    if isinstance(exc, OSError):
        return getattr(exc, "winerror", None) in _DELETE_RETRY_WINERRORS
    return False


def _clear_readonly_and_retry(func, path_str: str, _exc_info) -> None:
    try:
        os.chmod(path_str, stat.S_IWRITE | stat.S_IREAD)
    except Exception:
        pass
    func(path_str)


def _robust_rmtree(target_path: Path) -> bool:
    """Supprime un dossier (incluant sous-dossiers CD 1/CD 2) avec retries et retrait read-only."""
    if not target_path.exists():
        return True
    last_exc: Optional[BaseException] = None
    for attempt in range(len(_DELETE_RETRY_DELAYS) + 1):
        try:
            shutil.rmtree(str(target_path), onerror=_clear_readonly_and_retry)
            if not target_path.exists():
                return True
        except Exception as exc:
            last_exc = exc
            if not _is_retryable_delete_error(exc) or attempt >= len(_DELETE_RETRY_DELAYS):
                break
            delay = _DELETE_RETRY_DELAYS[attempt]
            logger.debug(
                f"Retry suppression dossier {attempt + 1}/{len(_DELETE_RETRY_DELAYS)} "
                f"pour '{target_path}' après erreur verrou ({exc})"
            )
            time.sleep(delay)
    if target_path.exists():
        logger.error(
            f"Échec suppression définitive du dossier '{target_path}' après "
            f"{len(_DELETE_RETRY_DELAYS) + 1} tentatives : {last_exc}"
        )
        return False
    return True


def _robust_unlink(target_path: Path) -> bool:
    """Supprime un fichier avec retries à backoff court et retrait de l'attribut lecture seule."""
    if not target_path.exists():
        return True
    last_exc: Optional[BaseException] = None
    for attempt in range(len(_DELETE_RETRY_DELAYS) + 1):
        try:
            os.chmod(str(target_path), stat.S_IWRITE | stat.S_IREAD)
        except Exception:
            pass
        try:
            target_path.unlink(missing_ok=True)
            if not target_path.exists():
                return True
        except Exception as exc:
            last_exc = exc
            if not _is_retryable_delete_error(exc) or attempt >= len(_DELETE_RETRY_DELAYS):
                break
            delay = _DELETE_RETRY_DELAYS[attempt]
            logger.debug(
                f"Retry suppression fichier {attempt + 1}/{len(_DELETE_RETRY_DELAYS)} "
                f"pour '{target_path}' après erreur verrou ({exc})"
            )
            time.sleep(delay)
    if target_path.exists():
        logger.error(
            f"Échec suppression définitive du fichier '{target_path}' après "
            f"{len(_DELETE_RETRY_DELAYS) + 1} tentatives : {last_exc}"
        )
        return False
    return True


def _remove_fs_target(target_path: Path, permanent: bool = False) -> bool:
    if not target_path.exists():
        return True
    if permanent:
        if target_path.is_dir():
            return _robust_rmtree(target_path)
        return _robust_unlink(target_path)
    for attempt, delay in enumerate((0.0, 0.15, 0.25, 0.35), start=1):
        if delay > 0:
            time.sleep(delay)
        if _move_to_recycle_bin(target_path):
            return True
        if not target_path.exists():
            return True
        logger.debug(f"Retry corbeille {attempt}/4 pour '{target_path}'")
    logger.error(f"Échec mise à la corbeille de '{target_path}' après 4 tentatives.")
    return False


def _list_album_media_files(album_dir: Path) -> List[Path]:
    """Liste tous les fichiers audio/média d'un dossier album (y compris sous-dossiers CD1/CD2)."""
    files: List[Path] = []
    if not album_dir.exists() or not album_dir.is_dir():
        return files
    for entry in sorted(album_dir.iterdir(), key=lambda x: x.name.lower()):
        if entry.is_file() and entry.suffix.lower() in AUDIO_EXTENSIONS:
            files.append(entry)
        elif entry.is_dir() and DISC_SUBFOLDER_RE.match(entry.name):
            for sub in sorted(entry.iterdir(), key=lambda x: x.name.lower()):
                if sub.is_file() and sub.suffix.lower() in AUDIO_EXTENSIONS:
                    files.append(sub)
    return files


def _resolve_album_dir_from_track(track_path: Path) -> Path:
    """Remonte au dossier album racine si la piste est dans un sous-dossier CD1/CD2."""
    parent = track_path.parent
    lib_root = _is_inside_library(track_path)
    if DISC_SUBFOLDER_RE.match(parent.name):
        grandparent = parent.parent
        if lib_root is None or (grandparent.resolve() != lib_root.resolve() and grandparent.resolve().is_relative_to(lib_root.resolve())):
            return grandparent
    return parent


def _cleanup_empty_disc_subdirs(album_dir: Path):
    if not album_dir.exists() or not album_dir.is_dir():
        return
    for entry in list(album_dir.iterdir()):
        if entry.is_dir() and DISC_SUBFOLDER_RE.match(entry.name):
            media_left = [f for f in entry.rglob("*") if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
            if not media_left:
                _robust_rmtree(entry)


def _detect_album_separator(audio_files: List[Path]) -> str:
    dash_count = 0
    space_count = 0
    for f in audio_files:
        if re.match(r"^\d+\s+-\s+", f.name):
            dash_count += 1
        elif re.match(r"^\d+\s+", f.name):
            space_count += 1
    if dash_count > 0:
        return " - "
    if space_count > 0:
        return " "
    return " - "


def _safe_folder_label(name: str) -> str:
    cleaned = sanitize_folder_name((name or "").strip())
    return cleaned if cleaned else "Inconnu"


def _get_album_meta_map(audio_files: List[Path]) -> Dict[str, dict]:
    """Indexe le résultat liste de get_album_tracks_metadata_batch par chemin normalisé."""
    meta_list = get_album_tracks_metadata_batch(audio_files)
    meta_map: Dict[str, dict] = {}
    for idx, af in enumerate(audio_files):
        entry = meta_list[idx] if idx < len(meta_list) else {}
        fp = entry.get("filepath") or str(af.resolve())
        try:
            key = str(Path(fp).resolve()).lower()
        except Exception:
            key = str(fp).lower()
        meta_map[key] = entry
        meta_map[str(af.resolve()).lower()] = entry
    return meta_map


def _format_track_number_tag(track_num: int, total: int) -> str:
    """Formate le tag numéro de piste en '01/03' avec borne anti-incohérence (total >= track_num)."""
    safe_num = max(1, int(track_num))
    safe_total = max(safe_num, int(total))
    return f"{safe_num:02d}/{safe_total:02d}"


def _ensure_media_files_writable(file_paths: List[Path], context: str) -> None:
    """
    Vérifie l'accessibilité en écriture des fichiers médias avant écriture/déplacement.
    Effectue un court retry supplémentaire (350 ms) pour absorber un verrou passager
    (relâchement lecteur audio ou synchronisation cloud).
    """
    if not file_paths:
        return
    locked = check_writable_media_files(file_paths)
    if locked:
        time.sleep(0.35)
        locked = check_writable_media_files(file_paths)
    if locked:
        logger.warning(f"FILE_LOCKED lors de {context} : {locked}")
        raise PermissionError(
            f"Impossible d'enregistrer les tags : le fichier « {locked[0]} » est temporairement "
            "verrouillé par la lecture audio ou une autre application."
        )


def _execute_kid3_batch_or_raise(commands: List[str], cwd: Path, context: str) -> None:
    """Exécute un lot kid3-cli et remonte une erreur explicite loggée en cas d'échec."""
    ok, err = _run_kid3_batch(commands, cwd)
    if not ok:
        detail = (err or "").strip() or "erreur d'exécution kid3-cli"
        logger.error(f"Échec écriture tags Kid3 ({context}) dans '{cwd.name}' : {detail}")
        raise RuntimeError(f"Échec de l'écriture des tags audio ({context}) : {detail}")


def _normalize_album_disc_track_totals(album_dir: Path, strict: bool = False) -> bool:
    """
    Recalcule et harmonise le tag 'track number' au format '01/NN' pour toutes les pistes
    de chaque disque d'un album (un tag discnumber absent est traité comme disque 1).
    Ne réécrit que les fichiers dont le tag actuel diverge de la valeur normalisée.
    """
    audio_files = _list_album_media_files(album_dir)
    if not audio_files:
        return True

    from backend.library_indexer import _infer_disc_from_dir_name

    meta_map = _get_album_meta_map(audio_files)
    per_disc: Dict[int, List[Tuple[Path, int, str]]] = {}

    for idx, af in enumerate(audio_files, start=1):
        tmeta = meta_map.get(str(af.resolve()).lower(), {})
        raw_dn = tmeta.get("disc_number")
        disc_num: Optional[int] = None
        if raw_dn is not None and str(raw_dn).strip():
            try:
                disc_num = max(1, int(str(raw_dn).split("/")[0].strip()))
            except Exception:
                disc_num = None
        if disc_num is None and af.parent.resolve() != album_dir.resolve():
            disc_num = _infer_disc_from_dir_name(af.parent.name)
        eff_disc = disc_num or 1

        raw_tn = str(tmeta.get("track_number") or "").strip()
        tn_head = raw_tn.split("/")[0].strip() if raw_tn else ""
        if tn_head.isdigit() and int(tn_head) > 0:
            t_num = int(tn_head)
        else:
            fn_num, _ = parse_track_filename(af.name)
            t_num = fn_num if (fn_num and fn_num > 0) else idx

        per_disc.setdefault(eff_disc, []).append((af, t_num, raw_tn))

    commands: List[str] = []
    files_to_update: List[Path] = []
    last_dir: Optional[Path] = None

    for _disc, items in sorted(per_disc.items()):
        disc_count = len(items)
        max_num = max((tn for _, tn, _ in items), default=disc_count)
        effective_total = max(disc_count, max_num)

        for af, t_num, raw_tn in items:
            expected = _format_track_number_tag(t_num, effective_total)
            if raw_tn == expected:
                continue
            af_dir = af.parent.resolve()
            if af_dir != last_dir:
                commands.append(f'cd "{af_dir}"')
                last_dir = af_dir
            commands.append("select none")
            commands.append(f'select "{af.name}"')
            commands.append(f'set \'track number\' "{expected}"')
            commands.append("save")
            files_to_update.append(af)

    if not commands:
        return True

    locked = check_writable_media_files(files_to_update)
    if locked:
        msg = (
            f"Recalcul des totaux de pistes ignoré/bloqué dans '{album_dir.name}' : "
            f"fichier verrouillé ({locked[0]})."
        )
        logger.warning(msg)
        if strict:
            raise PermissionError(msg)
        return False

    ok, err = _run_kid3_batch(commands, album_dir)
    if not ok:
        detail = (err or "").strip() or "erreur kid3-cli"
        if strict:
            logger.error(f"Échec normalisation tracktotal dans '{album_dir.name}' : {detail}")
            raise RuntimeError(f"Échec de la normalisation des numéros de pistes : {detail}")
        logger.warning(f"Échec non bloquant de la normalisation tracktotal dans '{album_dir.name}' : {detail}")
        return False

    return True


def _run_kid3_batch(commands: List[str], cwd: Path) -> Tuple[bool, str]:
    if not commands:
        return True, ""
    cmd_lines = list(commands) + ["exit"]
    input_text = "\n".join(cmd_lines) + "\n"
    try:
        proc = subprocess.run(
            [KID3_CLI_PATH],
            input=input_text,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
        )
        if proc.returncode != 0:
            logger.warning(f"kid3-cli batch warning ({cwd.name}): {proc.stderr}")
        return proc.returncode == 0, proc.stderr or ""
    except Exception as e:
        logger.error(f"Erreur exécution kid3-cli batch sur '{cwd}': {e}")
        return False, str(e)


def _update_album_meta_json(album_dir: Path, **fields):
    meta_json = album_dir / ".album_meta.json"
    if not meta_json.is_file():
        return
    try:
        with open(meta_json, "r", encoding="utf-8") as mf:
            md = json.load(mf)
        for k, v in fields.items():
            if v is not None and str(v).strip() != "":
                md[k] = str(v).strip()
        with open(meta_json, "w", encoding="utf-8") as mf:
            json.dump(md, mf, indent=2, ensure_ascii=False)
    except Exception as e:
        logger.debug(f"Mise à jour .album_meta.json ignorée ({album_dir.name}): {e}")


def _calc_path_stats(p: Path) -> Tuple[int, int]:
    total_bytes = 0
    file_count = 0
    if not p.exists():
        return 0, 0
    if p.is_dir():
        for root, _, files in os.walk(str(p)):
            for f in files:
                try:
                    total_bytes += (Path(root) / f).stat().st_size
                    file_count += 1
                except Exception:
                    pass
    else:
        try:
            total_bytes = p.stat().st_size
            file_count = 1
        except Exception:
            pass
    return total_bytes, file_count


def _refresh_watcher_and_fingerprint():
    lib_dir = getattr(config, "library_dir", None)
    if lib_dir and os.path.isdir(lib_dir):
        lib_p = Path(lib_dir)
        try:
            library_sync_mod.library_watcher._last_signature = (
                library_sync_mod.library_watcher.compute_signature(lib_p)
            )
        except Exception as e:
            logger.debug(f"Erreur rafraîchissement signature LibraryWatcher: {e}")
        try:
            fp = library_sync_mod._compute_structure_fingerprint(lib_p)
            library_sync_mod._last_clean_sync_signature = fp
            library_sync_mod._save_persisted_fingerprint(fp)
        except Exception as e:
            logger.debug(f"Erreur sauvegarde empreinte structurelle: {e}")
    cb = getattr(library_sync_mod, "_global_library_updated_callback", None)
    if cb:
        try:
            cb()
        except Exception as e:
            logger.debug(f"Erreur callback _global_library_updated_callback: {e}")


@contextmanager
def _sync_mutation_guard(timeout: float = 15.0):
    """Sérialise les éditions de collection avec LibrarySync et actualise la signature du watcher."""
    lock = library_sync_mod._sync_lock
    acquired = lock.acquire(blocking=False)
    if not acquired:
        logger.info("CollectionEditor : LibrarySync actif, demande d'arrêt propre avant édition...")
        library_sync_mod.request_library_sync_stop()
        acquired = lock.acquire(blocking=True, timeout=timeout)
    if not acquired:
        raise CollectionEditBusyError(
            "La synchronisation de la collection est actuellement occupée. Réessayez dans quelques secondes."
        )
    try:
        yield
        _refresh_watcher_and_fingerprint()
    finally:
        lock.release()


def _find_artist_albums(artist_name: str, lib_root: Path) -> List[Path]:
    target_norm = normalize_text(clean_artist_name(artist_name))
    target_raw_norm = normalize_text(artist_name)
    matched: List[Path] = []
    seen = set()

    for alb in list(library_indexer.albums):
        try:
            ap = Path(alb.path).resolve()
            if not ap.exists() or not ap.is_relative_to(lib_root):
                continue
            alb_art_norm = normalize_text(clean_artist_name(alb.artist or ""))
            alb_raw_norm = normalize_text(alb.artist or "")
            if alb_art_norm == target_norm or alb_raw_norm == target_raw_norm:
                key = str(ap).lower()
                if key not in seen:
                    seen.add(key)
                    matched.append(ap)
        except Exception:
            continue

    # Vérifier également si un dossier portant le nom d'artiste existe directement
    safe_art = _safe_folder_label(artist_name)
    direct_dir = lib_root / safe_art
    if direct_dir.exists() and direct_dir.is_dir():
        for sub in direct_dir.iterdir():
            if sub.is_dir() and not sub.name.startswith("."):
                key = str(sub.resolve()).lower()
                if key not in seen and _list_album_media_files(sub):
                    seen.add(key)
                    matched.append(sub.resolve())

    return matched


def _replace_artist_preserving_feat(track_artist: str, old_artist: str, new_artist: str) -> str:
    cur = (track_artist or "").strip()
    if not cur:
        return new_artist
    norm_cur = normalize_text(cur)
    norm_old = normalize_text(old_artist)
    if norm_cur == norm_old or norm_cur == normalize_text(clean_artist_name(old_artist)):
        return new_artist
    feat_match = _FEAT_RE.search(cur)
    if feat_match:
        base = cur[:feat_match.start()].strip()
        if normalize_text(base) == norm_old or normalize_text(clean_artist_name(base)) == norm_old:
            return f"{new_artist}{feat_match.group(1)}"
    return cur


def _would_artist_dir_be_empty(artist_dir: Path, lib_root: Optional[Path], removing_albums: List[Path]) -> bool:
    if not artist_dir or not artist_dir.exists() or not artist_dir.is_dir():
        return False
    if lib_root and artist_dir.resolve() == lib_root.resolve():
        return False
    rem_keys = {str(a.resolve()).lower() for a in removing_albums}
    try:
        for entry in artist_dir.iterdir():
            if entry.name.startswith(".") or entry.name.lower() in {"desktop.ini", "thumbs.db", "ehthumbs.db"}:
                continue
            if str(entry.resolve()).lower() in rem_keys:
                continue
            return False
        return True
    except Exception:
        return False


def get_delete_preview(
    target_path: Optional[str] = None,
    item_type: str = "album",
    artist_name: Optional[str] = None,
) -> dict:
    """Calcule la prévisualisation exacte d'une suppression (taille, fichiers, cascades)."""
    itype = (item_type or "album").strip().lower()

    if itype == "artist":
        if not artist_name or not artist_name.strip():
            raise ValueError("Nom d'artiste requis.")
        lib_dir = getattr(config, "library_dir", None)
        if not lib_dir or not os.path.isdir(lib_dir):
            raise ValueError("Collection musicale non configurée.")
        lib_root = Path(lib_dir).resolve()
        albums = _find_artist_albums(artist_name.strip(), lib_root)
        total_bytes = 0
        total_files = 0
        for ap in albums:
            b, c = _calc_path_stats(ap)
            total_bytes += b
            total_files += c
        size_str = _format_size(total_bytes)
        artist_dir = lib_root / _safe_folder_label(artist_name.strip())
        return {
            "name": artist_name.strip(),
            "path": str(artist_dir if artist_dir.exists() else lib_root),
            "exists": bool(albums) or artist_dir.exists(),
            "is_dir": True,
            "type": "artist",
            "albums_count": len(albums),
            "paths": [str(a) for a in albums],
            "file_count": total_files,
            "files_count": total_files,
            "size_bytes": total_bytes,
            "size_formatted": size_str,
            "size_str": size_str,
            "cascade_album_delete": len(albums) > 0,
            "cascade_artist_cleanup": True,
        }

    p = _validate_target_path(target_path or "", include_video=True)
    if not p.exists():
        raise FileNotFoundError("Élément introuvable sur le disque.")

    total_bytes, file_count = _calc_path_stats(p)
    if p.is_file():
        if p.suffix.lower() in VIDEO_EXTENSIONS and itype not in ("track", "video"):
            itype = "video"
        elif p.suffix.lower() in AUDIO_EXTENSIONS and itype != "video":
            itype = "track"
    elif p.is_dir():
        itype = "album"

    lib_root = _is_inside_library(p)
    cascade_album_delete = False
    cascade_artist_cleanup = False
    album_dir = None
    artist_dir = None

    if itype == "track":
        album_dir = _resolve_album_dir_from_track(p)
        remaining = [f for f in _list_album_media_files(album_dir) if f.resolve() != p.resolve()]
        cascade_album_delete = len(remaining) == 0
        if lib_root and album_dir.resolve().is_relative_to(lib_root):
            artist_dir = album_dir.parent
            if cascade_album_delete:
                cascade_artist_cleanup = _would_artist_dir_be_empty(artist_dir, lib_root, [album_dir])
    elif itype == "album":
        album_dir = p
        if lib_root and album_dir.resolve().is_relative_to(lib_root):
            artist_dir = album_dir.parent
            cascade_artist_cleanup = _would_artist_dir_be_empty(artist_dir, lib_root, [album_dir])
    elif itype == "video":
        for ext_img in (".jpg", ".jpeg", ".png", ".webp", ".type"):
            comp = p.with_suffix(ext_img)
            if comp.is_file():
                cb, cc = _calc_path_stats(comp)
                total_bytes += cb
                file_count += cc
        artist_dir = p.parent

    size_str = _format_size(total_bytes)
    return {
        "name": p.name,
        "path": str(p),
        "exists": True,
        "is_dir": p.is_dir(),
        "type": itype,
        "file_count": file_count,
        "files_count": file_count,
        "size_bytes": total_bytes,
        "size_formatted": size_str,
        "size_str": size_str,
        "cascade_album_delete": cascade_album_delete,
        "cascade_artist_cleanup": cascade_artist_cleanup,
        "album_dir": str(album_dir) if album_dir else None,
        "artist_dir": str(artist_dir) if artist_dir else None,
    }


def delete_collection_entity(
    target_path: Optional[str] = None,
    item_type: str = "album",
    artist_name: Optional[str] = None,
    permanent: bool = False,
    already_trashed: bool = False,
) -> dict:
    """Supprime proprement un titre, album, artiste ou vidéo avec cascade complète et nettoyage."""
    itype = (item_type or "album").strip().lower()
    deleted_targets: List[str] = []
    freed_bytes = 0
    cleaned_albums: List[str] = []
    cleaned_artists: List[str] = []

    with _sync_mutation_guard():
        if itype == "artist":
            if not artist_name or not artist_name.strip():
                raise ValueError("Nom d'artiste requis.")
            lib_dir = getattr(config, "library_dir", None)
            if not lib_dir or not os.path.isdir(lib_dir):
                raise ValueError("Collection musicale non configurée.")
            lib_root = Path(lib_dir).resolve()
            albums = _find_artist_albums(artist_name.strip(), lib_root)
            artist_dirs_to_check = set()

            for alb_p in albums:
                artist_dirs_to_check.add(alb_p.parent)
                b, _ = _calc_path_stats(alb_p)
                if not _remove_fs_target(alb_p, permanent=permanent):
                    raise RuntimeError(
                        f"Impossible de supprimer le dossier album '{alb_p.name}'. "
                        "Vérifiez qu'aucun fichier n'est verrouillé ou essayez la suppression définitive."
                    )
                freed_bytes += b
                deleted_targets.append(str(alb_p))
                cleaned_albums.append(str(alb_p))
                invalidate_album_cache(alb_p)
                library_indexer.remove_album_by_path(alb_p)

            direct_artist_dir = lib_root / _safe_folder_label(artist_name.strip())
            if direct_artist_dir.exists() and direct_artist_dir.is_dir():
                artist_dirs_to_check.add(direct_artist_dir)

            for ad in artist_dirs_to_check:
                if ad.resolve() != lib_root.resolve() and ad.resolve().is_relative_to(lib_root.resolve()):
                    if library_sync_mod.safe_clean_empty_artist_dir(ad):
                        cleaned_artists.append(str(ad))

        else:
            p = _validate_target_path(target_path or "", include_video=True)
            lib_root = _is_inside_library(p)

            if p.exists():
                b, _ = _calc_path_stats(p)
                freed_bytes += b
                if not _remove_fs_target(p, permanent=permanent):
                    raise RuntimeError(
                        f"Impossible de supprimer '{p.name}'. "
                        "Vérifiez qu'aucun fichier n'est verrouillé ou essayez la suppression définitive."
                    )
            elif not already_trashed:
                # Même si déjà supprimé hors appli, on purge index et cascades
                pass

            deleted_targets.append(str(p))

            if itype == "track":
                album_dir = _resolve_album_dir_from_track(p)
                # Nettoyer un sous-dossier CD1/CD2 s'il est devenu vide
                if p.parent != album_dir and p.parent.exists() and p.parent.is_dir():
                    disc_media = [f for f in p.parent.rglob("*") if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                    if not disc_media:
                        safe_rmtree(p.parent)

                remaining = _list_album_media_files(album_dir)
                if len(remaining) == 0:
                    if album_dir.exists():
                        b_res, _ = _calc_path_stats(album_dir)
                        freed_bytes += b_res
                        _remove_fs_target(album_dir, permanent=permanent)
                        if album_dir.exists():
                            safe_rmtree(album_dir)
                    deleted_targets.append(str(album_dir))
                    cleaned_albums.append(str(album_dir))
                    invalidate_album_cache(album_dir)
                    library_indexer.remove_album_by_path(album_dir)
                    if lib_root:
                        artist_dir = album_dir.parent
                        if artist_dir.resolve() != lib_root.resolve() and artist_dir.resolve().is_relative_to(lib_root.resolve()):
                            if library_sync_mod.safe_clean_empty_artist_dir(artist_dir):
                                cleaned_artists.append(str(artist_dir))
                else:
                    _normalize_album_disc_track_totals(album_dir, strict=False)
                    invalidate_album_cache(album_dir)
                    if lib_root and album_dir.exists():
                        library_indexer.add_or_update_album(album_dir)

            elif itype == "album":
                invalidate_album_cache(p)
                library_indexer.remove_album_by_path(p)
                cleaned_albums.append(str(p))
                if lib_root:
                    artist_dir = p.parent
                    if artist_dir.resolve() != lib_root.resolve() and artist_dir.resolve().is_relative_to(lib_root.resolve()):
                        if library_sync_mod.safe_clean_empty_artist_dir(artist_dir):
                            cleaned_artists.append(str(artist_dir))

            elif itype == "video":
                for ext_img in (".jpg", ".jpeg", ".png", ".webp", ".type", ".srt", ".vtt", ".nfo"):
                    comp = p.with_suffix(ext_img)
                    if comp.is_file():
                        cb, _ = _calc_path_stats(comp)
                        _clear_readonly_and_system_attrs(comp)
                        if _remove_fs_target(comp, permanent=permanent):
                            freed_bytes += cb
                        else:
                            logger.warning(f"Impossible de supprimer le compagnon video {comp}")
                video_indexer.remove_video_by_path(p)
                v_dir = video_indexer.get_video_dir()
                parent = p.parent
                try:
                    if v_dir and parent.exists():
                        v_root_res = v_dir.resolve()
                        protected_roots = {v_root_res}
                        for cat_name in ("Clips", "Concerts", "Spectacles"):
                            protected_roots.add((v_root_res / cat_name).resolve())
                        if lib_root:
                            protected_roots.add(lib_root.resolve())

                        def _is_protected_video_dir(d: Path) -> bool:
                            d_res = d.resolve()
                            if d_res in protected_roots:
                                return True
                            if d_res.parent == v_root_res and d_res.name.lower() in _PROTECTED_VIDEO_CATEGORY_DIRS:
                                return True
                            return False

                        all_media_exts = VIDEO_EXTENSIONS | AUDIO_EXTENSIONS

                        def _purge_dir_residuals(d: Path) -> int:
                            removed_bytes = 0
                            entries = list(d.iterdir())
                            has_media = any(
                                f.is_file() and f.suffix.lower() in all_media_exts
                                for f in entries
                            )
                            has_subdirs = any(f.is_dir() for f in entries)
                            if not has_media and not has_subdirs:
                                for res_f in entries:
                                    if res_f.is_file() and (
                                        res_f.name.lower() in _RESIDUAL_FILES
                                        or res_f.suffix.lower() in _VIDEO_RESIDUAL_EXTENSIONS
                                    ):
                                        rb, _ = _calc_path_stats(res_f)
                                        _clear_readonly_and_system_attrs(res_f)
                                        if _remove_fs_target(res_f, permanent=permanent):
                                            removed_bytes += rb
                                        else:
                                            try:
                                                res_f.unlink()
                                                removed_bytes += rb
                                            except OSError as exc:
                                                logger.warning(f"Impossible de supprimer le fichier residuel {res_f}: {exc}")
                            return removed_bytes

                        cur = parent
                        while cur.exists() and cur.resolve().is_relative_to(v_root_res) and not _is_protected_video_dir(cur):
                            freed_bytes += _purge_dir_residuals(cur)
                            if not _rmdir_with_retry(cur):
                                break
                            cur = cur.parent
                except Exception as exc:
                    logger.warning(f"Erreur nettoyage dossiers video autour de {parent}: {exc}")

        try:
            playlist_manager.remove_paths(deleted_targets)
        except Exception as e:
            logger.warning(f"Erreur nettoyage playlists après suppression: {e}")

        try:
            playback_stats.remove_paths(deleted_targets)
            playback_stats.prune_missing_files()
        except Exception as e:
            logger.warning(f"Erreur nettoyage stats après suppression: {e}")

    action_label = "supprimé définitivement" if permanent else "déplacé vers la Corbeille Windows"
    logger.info(f"Suppression ({itype}) : {deleted_targets} ({action_label}, {_format_size(freed_bytes)})")
    return {
        "success": True,
        "type": itype,
        "permanent": permanent,
        "deleted_paths": deleted_targets,
        "cleaned_albums": cleaned_albums,
        "cleaned_artists": cleaned_artists,
        "freed_bytes": freed_bytes,
        "freed_formatted": _format_size(freed_bytes),
        "message": f"Élément {action_label}.",
    }


def rename_collection_artist(old_artist: str, new_artist: str) -> dict:
    """Renomme un artiste sur l'ensemble de ses albums (tags Kid3, dossiers, playlists, stats, index)."""
    raw_old = (old_artist or "").strip()
    raw_new = (new_artist or "").strip()
    if not raw_old or not raw_new:
        raise ValueError("Les noms d'artiste actuel et nouveau sont requis.")

    final_artist = clean_artist_name(raw_new)
    if not final_artist or is_empty_or_na(final_artist):
        raise ValueError("Le nouveau nom d'artiste est invalide.")

    lib_dir = getattr(config, "library_dir", None)
    if not lib_dir or not os.path.isdir(lib_dir):
        raise ValueError("Collection musicale non configurée.")
    lib_root = Path(lib_dir).resolve()

    album_mappings: Dict[str, str] = {}
    file_mappings: Dict[str, str] = {}
    meta_updates: Dict[str, Dict[str, Any]] = {}
    updated_albums = 0

    with _sync_mutation_guard():
        albums = _find_artist_albums(raw_old, lib_root)
        if not albums:
            raise FileNotFoundError(f"Aucun album trouvé pour l'artiste '{raw_old}'.")

        safe_new_artist = _safe_folder_label(final_artist)
        target_artist_dir = lib_root / safe_new_artist
        old_artist_dirs = set()
        case_renamed_parents = set()

        for album_dir in albums:
            if not album_dir.exists():
                remapped_cand = target_artist_dir / album_dir.name
                if remapped_cand.exists():
                    album_dir = remapped_cand
                else:
                    continue
            old_artist_dirs.add(album_dir.parent)
            audio_files = _list_album_media_files(album_dir)
            if not audio_files:
                continue

            is_playlist_dir = (
                (album_dir / ".playlist_meta.json").is_file()
                or "[playlist]" in album_dir.name.lower()
            )

            # Lire les métadonnées pour préserver les feat. et artistes invités
            meta_map = _get_album_meta_map(audio_files)
            commands: List[str] = []
            last_dir: Optional[Path] = None
            track_new_artists: Dict[str, str] = {}
            esc_album_artist = _kid3_escape(final_artist)

            for af in audio_files:
                af_dir = af.parent.resolve()
                if af_dir != last_dir:
                    commands.append(f'cd "{af_dir}"')
                    last_dir = af_dir
                commands.append("select none")
                commands.append(f'select "{af.name}"')
                commands.append(f'set \'album artist\' "{esc_album_artist}"')

                tmeta = meta_map.get(str(af.resolve()).lower(), {})
                cur_t_artist = (tmeta.get("artist") or "").strip()
                if is_playlist_dir:
                    new_t_artist = _replace_artist_preserving_feat(cur_t_artist, raw_old, final_artist)
                else:
                    replaced = _replace_artist_preserving_feat(cur_t_artist, raw_old, final_artist)
                    if replaced == cur_t_artist and (
                        not cur_t_artist
                        or is_empty_or_na(cur_t_artist)
                        or normalize_text(cur_t_artist) == normalize_text(album_dir.parent.name)
                    ):
                        new_t_artist = final_artist
                    else:
                        new_t_artist = replaced

                track_new_artists[str(af.resolve())] = new_t_artist
                commands.append(f'set artist "{_kid3_escape(new_t_artist)}"')
                commands.append("save")

            ok, err = _run_kid3_batch(commands, album_dir)
            if not ok:
                logger.warning(f"Kid3 warning rename_artist sur '{album_dir.name}': {err}")

            _update_album_meta_json(album_dir, artist=final_artist, album_artist=final_artist)

            old_alb_str = str(album_dir.resolve())
            old_parent = album_dir.parent.resolve()
            dest_album_dir = target_artist_dir / album_dir.name

            # Déplacer/renommer le dossier album vers le dossier du nouvel artiste
            final_album_dir = album_dir.resolve()
            if old_parent == target_artist_dir.resolve():
                parent_key = str(old_parent).lower()
                if old_parent.name != target_artist_dir.name and parent_key not in case_renamed_parents:
                    _rename_dir_case_safe(old_parent, target_artist_dir)
                    case_renamed_parents.add(parent_key)
                final_album_dir = target_artist_dir / album_dir.name
            else:
                target_artist_dir.mkdir(parents=True, exist_ok=True)
                if not dest_album_dir.exists():
                    shutil.move(str(album_dir), str(dest_album_dir))
                    final_album_dir = dest_album_dir.resolve()
                else:
                    # Fusion si un album du même nom existe déjà chez l'artiste cible
                    for item in list(album_dir.iterdir()):
                        dest_item = dest_album_dir / item.name
                        if not dest_item.exists():
                            shutil.move(str(item), str(dest_item))
                        elif item.is_file() and item.suffix.lower() in AUDIO_EXTENSIONS:
                            stem = item.stem
                            ext = item.suffix
                            counter = 2
                            while (dest_album_dir / f"{stem}_{counter}{ext}").exists():
                                counter += 1
                            shutil.move(str(item), str(dest_album_dir / f"{stem}_{counter}{ext}"))
                    if not [x for x in album_dir.iterdir() if x.name.lower() not in _RESIDUAL_FILES]:
                        safe_rmtree(album_dir)
                    final_album_dir = dest_album_dir.resolve()

            new_alb_str = str(final_album_dir)
            if old_alb_str.lower() != new_alb_str.lower() or old_alb_str != new_alb_str:
                album_mappings[old_alb_str] = new_alb_str
                try:
                    playback_stats.remap_album_paths(old_alb_str, new_alb_str)
                    playlist_manager.remap_album_paths(old_alb_str, new_alb_str)
                except Exception as e:
                    logger.warning(f"Erreur remappage album après rename_artist: {e}")

            for af in audio_files:
                old_af = str(af.resolve())
                try:
                    rel = af.resolve().relative_to(Path(old_alb_str))
                    new_af = str((final_album_dir / rel).resolve())
                except Exception:
                    new_af = str((final_album_dir / af.name).resolve())
                file_mappings[old_af] = new_af
                new_t_art = track_new_artists.get(old_af, final_artist)
                meta_updates[old_af] = {"artist": new_t_art}

            invalidate_album_cache(old_alb_str)
            invalidate_album_cache(new_alb_str)
            if Path(old_alb_str).resolve() != final_album_dir.resolve():
                library_indexer.remove_album_by_path(old_alb_str)
            library_indexer.add_or_update_album(final_album_dir)
            updated_albums += 1

        try:
            playlist_manager.remap_file_paths(file_mappings, meta_updates)
            playback_stats.remap_file_paths(file_mappings, meta_updates)
        except Exception as e:
            logger.warning(f"Erreur remappage pistes après rename_artist: {e}")

        for old_ad in old_artist_dirs:
            try:
                if old_ad.resolve() != lib_root.resolve() and old_ad.resolve() != target_artist_dir.resolve():
                    library_sync_mod.safe_clean_empty_artist_dir(old_ad)
            except Exception:
                pass

    logger.info(f"Artiste renommé : '{raw_old}' -> '{final_artist}' ({updated_albums} album(s))")
    return {
        "success": True,
        "old_artist": raw_old,
        "new_artist": final_artist,
        "updated_albums_count": updated_albums,
        "album_mappings": album_mappings,
        "file_mappings": file_mappings,
        "message": f"Artiste renommé en « {final_artist} » ({updated_albums} album(s) synchronisés).",
    }


def _two_phase_rename_tracks(
    rename_plan: List[Tuple[Path, Path]],
) -> Dict[str, str]:
    """Renomme un ensemble de fichiers audio en deux phases pour éviter toute collision ou écrasement."""
    file_mappings: Dict[str, str] = {}
    pid = os.getpid()
    staged: List[Tuple[Path, Path, Path]] = []  # (orig, temp, final)

    # Normaliser les chemins cibles pour détecter les doublons exacts de nom de destination
    used_dest: set[str] = set()
    final_plan: List[Tuple[Path, Path]] = []
    for src, dst in rename_plan:
        candidate = dst
        key = str(candidate.resolve()).lower() if candidate.parent.exists() else str(candidate).lower()
        if key in used_dest:
            stem = dst.stem
            ext = dst.suffix
            idx = 2
            while True:
                candidate = dst.parent / f"{stem} ({idx}){ext}"
                ck = str(candidate.resolve()).lower() if candidate.parent.exists() else str(candidate).lower()
                if ck not in used_dest:
                    key = ck
                    break
                idx += 1
        used_dest.add(key)
        final_plan.append((src, candidate))

    # Phase 1 : déplacer vers des noms temporaires uniques (audio + éventuel .lrc associé)
    staged_lrc: List[Tuple[Path, Path, Path]] = []
    for i, (src, dst) in enumerate(final_plan):
        src_res = src.resolve()
        dst_res = dst.resolve()
        if str(src_res) == str(dst_res) and src.name == dst.name:
            file_mappings[str(src_res)] = str(src_res)
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = dst.parent / f"__ss_reorg_{pid}_{i}_{time.time_ns()}{src.suffix.lower()}"
        src_lrc = src_res.with_suffix(".lrc")
        try:
            shutil.move(str(src_res), str(tmp_path))
            staged.append((src_res, tmp_path, dst))
            if src_lrc.is_file():
                tmp_lrc = tmp_path.with_suffix(".lrc")
                shutil.move(str(src_lrc), str(tmp_lrc))
                staged_lrc.append((src_lrc, tmp_lrc, dst.with_suffix(".lrc")))
        except Exception as e:
            logger.error(f"Erreur phase 1 renommage '{src.name}' -> '{tmp_path.name}': {e}")
            # Rollback des éléments déjà déplacés
            for prev_orig_lrc, prev_tmp_lrc, _ in staged_lrc:
                try:
                    if prev_tmp_lrc.exists():
                        shutil.move(str(prev_tmp_lrc), str(prev_orig_lrc))
                except Exception:
                    pass
            for prev_orig, prev_tmp, _ in staged:
                try:
                    if prev_tmp.exists():
                        shutil.move(str(prev_tmp), str(prev_orig))
                except Exception:
                    pass
            raise

    # Phase 2 : déplacer des noms temporaires vers les noms finaux
    lrc_by_tmp = {str(tmp_p): (orig_lrc, tmp_lrc) for orig_lrc, tmp_lrc, _ in staged_lrc}
    for orig, tmp_path, dst in staged:
        try:
            if dst.exists() and dst.resolve() != tmp_path.resolve():
                stem = dst.stem
                ext = dst.suffix
                idx = 2
                while (dst.parent / f"{stem} ({idx}){ext}").exists():
                    idx += 1
                dst = dst.parent / f"{stem} ({idx}){ext}"
            shutil.move(str(tmp_path), str(dst))
            file_mappings[str(orig)] = str(dst.resolve())
            lrc_pair = lrc_by_tmp.get(str(tmp_path.with_suffix(".lrc")))
            if lrc_pair:
                _, tmp_lrc = lrc_pair
                if tmp_lrc.exists():
                    try:
                        shutil.move(str(tmp_lrc), str(dst.with_suffix(".lrc")))
                    except Exception as lrc_err:
                        logger.warning(f"Déplacement .lrc associé ignoré ({tmp_lrc.name}): {lrc_err}")
        except Exception as e:
            logger.error(f"Erreur phase 2 renommage '{tmp_path.name}' -> '{dst.name}': {e}")
            try:
                if tmp_path.exists():
                    shutil.move(str(tmp_path), str(orig))
            except Exception:
                pass
            raise

    return file_mappings


def update_and_reorganize_album(
    album_dir: str,
    title: str,
    artist: str,
    year: Optional[str] = None,
    genre: Optional[str] = None,
    album_type: Optional[str] = None,
    tracks: Optional[List[dict]] = None,
    allow_merge: bool = False,
    multi_disc: Optional[bool] = None,
) -> dict:
    """Met à jour et réorganise atomiquement un album (métadonnées, artiste, dossier, ordre et noms de pistes)."""
    src_dir = _validate_target_path(album_dir, include_video=False)
    if not src_dir.exists() or not src_dir.is_dir():
        raise FileNotFoundError("Dossier d'album introuvable.")

    raw_title = (title or "").strip()
    raw_artist = (artist or "").strip()
    if not raw_title:
        raise ValueError("Le titre de l'album est requis.")
    if not raw_artist:
        raise ValueError("L'artiste de l'album est requis.")

    final_artist = clean_artist_name(raw_artist)
    final_year = extract_4digit_year(str(year).strip()) if year and str(year).strip() else ""
    final_genre = (genre or "").strip() if genre is not None else ""
    eff_type = (album_type or "").strip().lower() or None

    was_playlist = (src_dir / ".playlist_meta.json").is_file() or "[playlist]" in src_dir.name.lower()
    if eff_type == "playlist":
        is_playlist = True
    elif eff_type in ("album", "single", "rip"):
        is_playlist = False
    else:
        is_playlist = was_playlist

    final_album = raw_title
    if is_playlist and not re.search(r"\s*\[playlist\]\s*$", final_album, flags=re.IGNORECASE):
        final_album = f"{final_album} [Playlist]"
    elif not is_playlist and was_playlist and eff_type in ("album", "single", "rip"):
        final_album = re.sub(r"\s*\[playlist\]\s*$", "", final_album, flags=re.IGNORECASE).strip() or raw_title

    lib_root = _is_inside_library(src_dir)
    old_parent = src_dir.parent.resolve()

    if lib_root:
        target_artist_dir = lib_root / _safe_folder_label(final_artist)
        target_album_dir = target_artist_dir / _safe_folder_label(final_album)
    else:
        folder_label = f"{final_artist} - {final_album}" if final_artist else final_album
        target_artist_dir = old_parent
        target_album_dir = old_parent / _safe_folder_label(folder_label)

    # Vérifier le conflit d'album cible avant d'acquérir ou de modifier quoi que ce soit
    is_same_dir_case_only = (
        target_album_dir.resolve() == src_dir.resolve()
        and str(target_album_dir) != str(src_dir)
    )
    if (
        target_album_dir.exists()
        and target_album_dir.resolve() != src_dir.resolve()
        and not allow_merge
    ):
        return {
            "success": False,
            "conflict": "album_exists",
            "target_album_dir": str(target_album_dir),
            "message": f"L'album « {final_album} » existe déjà sous « {final_artist} ». Souhaitez-vous fusionner les pistes ?",
        }

    with _sync_mutation_guard():
        audio_files = _list_album_media_files(src_dir)
        if not audio_files:
            raise ValueError("Aucun fichier audio trouvé dans ce dossier d'album.")

        _ensure_media_files_writable(audio_files, f"update_and_reorganize_album:{src_dir.name}")

        sep = _detect_album_separator(audio_files)
        meta_map = _get_album_meta_map(audio_files)
        files_by_key = {str(af.resolve()).lower(): af.resolve() for af in audio_files}
        files_by_name = {af.name.lower(): af.resolve() for af in audio_files}

        # Construire la liste ordonnée des pistes à traiter
        ordered_entries: List[Tuple[Path, dict]] = []
        seen_paths = set()

        if tracks:
            for item in tracks:
                raw_fp = item.get("filepath") or item.get("path") or ""
                raw_fn = item.get("filename") or ""
                matched_p: Optional[Path] = None
                if raw_fp:
                    try:
                        k = str(Path(raw_fp).resolve()).lower()
                        matched_p = files_by_key.get(k)
                    except Exception:
                        pass
                if not matched_p and raw_fn:
                    matched_p = files_by_name.get(Path(raw_fn).name.lower())
                if matched_p and str(matched_p).lower() not in seen_paths:
                    seen_paths.add(str(matched_p).lower())
                    ordered_entries.append((matched_p, item))

        # Ajouter tout fichier audio omis en fin de liste pour ne jamais en perdre
        for af in audio_files:
            ak = str(af.resolve()).lower()
            if ak not in seen_paths:
                seen_paths.add(ak)
                ordered_entries.append((af.resolve(), {}))

        from backend.library_indexer import _infer_disc_from_dir_name

        total_tracks = len(ordered_entries)
        has_disc_subdirs = any(
            p.parent.resolve() != src_dir.resolve() and DISC_SUBFOLDER_RE.match(p.parent.name)
            for p, _ in ordered_entries
        )

        # Déterminer le numéro de disque de chaque piste et le mode multi-disques effectif
        entry_disc_nums: List[int] = []
        for af, item in ordered_entries:
            tmeta = meta_map.get(str(af).lower(), {})
            raw_dn = item.get("disc_number") if item else None
            parsed_dn: Optional[int] = None
            if raw_dn is not None and str(raw_dn).strip():
                try:
                    parsed_dn = max(1, int(str(raw_dn).split("/")[0].strip()))
                except Exception:
                    parsed_dn = None
            if parsed_dn is None:
                tm_dn = tmeta.get("disc_number")
                if tm_dn is not None:
                    try:
                        parsed_dn = max(1, int(str(tm_dn).split("/")[0].strip()))
                    except Exception:
                        parsed_dn = None
            if parsed_dn is None and af.parent.resolve() != src_dir.resolve():
                parsed_dn = _infer_disc_from_dir_name(af.parent.name)
            entry_disc_nums.append(parsed_dn or 1)

        if multi_disc is not None:
            effective_multi_disc = bool(multi_disc)
        else:
            effective_multi_disc = bool(
                has_disc_subdirs
                or len(set(entry_disc_nums)) > 1
                or any(d > 1 for d in entry_disc_nums)
            )

        disc_counts: Dict[int, int] = {}
        if effective_multi_disc:
            for d_n in entry_disc_nums:
                disc_counts[d_n] = disc_counts.get(d_n, 0) + 1
            disc_total = max(max(disc_counts.keys(), default=1), len(disc_counts), 1)
        else:
            disc_total = 1

        # Phase A : Écriture groupée des tags Kid3 sur tous les fichiers
        commands: List[str] = []
        last_dir: Optional[Path] = None
        prepared_tracks: List[Tuple[Path, str, str, int, Path]] = []
        meta_updates_by_old: Dict[str, Dict[str, Any]] = {}

        esc_album = _kid3_escape(final_album)
        esc_alb_art = _kid3_escape(final_artist)
        esc_year = _kid3_escape(final_year) if final_year else ""
        esc_genre = _kid3_escape(final_genre) if final_genre else ""
        disc_seq_counter: Dict[int, int] = {}

        for idx, ((af, item), d_num) in enumerate(zip(ordered_entries, entry_disc_nums), start=1):
            tmeta = meta_map.get(str(af).lower(), {})
            raw_t_title = (item.get("title") if item else None)
            if raw_t_title is None or not str(raw_t_title).strip():
                t_title = (tmeta.get("title") or parse_track_filename(af.name)[1] or af.stem).strip()
            else:
                t_title = str(raw_t_title).strip()

            raw_t_artist = (item.get("artist") if item else None)
            if raw_t_artist is None or not str(raw_t_artist).strip():
                cur_ta = (tmeta.get("artist") or "").strip()
                if is_playlist and cur_ta:
                    t_artist = cur_ta
                else:
                    t_artist = final_artist
            else:
                t_artist = clean_artist_name(str(raw_t_artist).strip())

            eff_d = d_num if effective_multi_disc else 1
            disc_seq_counter[eff_d] = disc_seq_counter.get(eff_d, 0) + 1
            default_t_num = disc_seq_counter[eff_d] if effective_multi_disc else idx

            t_num = default_t_num
            if item and item.get("track_number") is not None and str(item.get("track_number")).strip():
                try:
                    parsed_tn = int(str(item["track_number"]).split("/")[0].strip())
                    if parsed_tn > 0:
                        t_num = parsed_tn
                except Exception:
                    t_num = default_t_num

            total_for_this_disc = max(
                disc_counts.get(eff_d, total_tracks) if effective_multi_disc else total_tracks,
                t_num,
            )
            disc_tag_val = f"{eff_d}/{disc_total}" if effective_multi_disc else "1/1"

            af_dir = af.parent.resolve()
            if af_dir != last_dir:
                commands.append(f'cd "{af_dir}"')
                last_dir = af_dir
            commands.append("select none")
            commands.append(f'select "{af.name}"')
            commands.append(f'set title "{_kid3_escape(t_title)}"')
            commands.append(f'set artist "{_kid3_escape(t_artist)}"')
            commands.append(f'set \'album artist\' "{esc_alb_art}"')
            commands.append(f'set album "{esc_album}"')
            commands.append(f'set \'track number\' "{_format_track_number_tag(t_num, total_for_this_disc)}"')
            commands.append(f'set \'disc number\' "{disc_tag_val}"')
            if final_year:
                commands.append(f'set year "{esc_year}"')
                commands.append(f'set date "{esc_year}"')
            if final_genre:
                commands.append(f'set genre "{esc_genre}"')
            commands.append("save")

            target_parent = (src_dir / f"CD {eff_d}") if effective_multi_disc else src_dir
            ext = af.suffix.lower()
            safe_t_title = _safe_folder_label(clean_track_title(t_title) if not t_title else t_title)
            new_filename = f"{t_num:02d}{sep}{safe_t_title}{ext}"
            prepared_tracks.append((af, t_title, t_artist, t_num, target_parent / new_filename))
            meta_updates_by_old[str(af)] = {
                "title": t_title,
                "artist": t_artist,
                "album_title": final_album,
                "album": final_album,
                "genre": final_genre or tmeta.get("genre", ""),
                "disc_number": eff_d,
                "disc_total": disc_total,
            }

        _execute_kid3_batch_or_raise(commands, src_dir, f"update_and_reorganize_album:{src_dir.name}")

        # Phase B : Renommage en deux phases sans collision (création CD <N>/ ou remontée racine + .lrc)
        rename_plan = [(af, dst) for af, _, _, _, dst in prepared_tracks]
        inner_file_map = _two_phase_rename_tracks(rename_plan)

        # Nettoyer tout sous-dossier CD <N>/ devenu vide (multi -> mono ou réaffectation)
        _cleanup_empty_disc_subdirs(src_dir)

        # Phase C : Marqueurs de métadonnées (.playlist_meta.json, .album_type, .album_meta.json)
        meta_file = src_dir / ".playlist_meta.json"
        if is_playlist:
            try:
                with open(meta_file, "w", encoding="utf-8") as mf:
                    json.dump({"is_playlist": True, "playlist_title": final_album}, mf, ensure_ascii=False)
            except Exception:
                pass
        elif meta_file.exists():
            try:
                meta_file.unlink()
            except Exception:
                pass

        type_file = src_dir / ".album_type"
        if eff_type in ("album", "single", "rip", "playlist"):
            try:
                type_file.write_text(eff_type, encoding="utf-8")
            except Exception:
                pass
        elif eff_type == "auto" and type_file.exists():
            try:
                type_file.unlink()
            except Exception:
                pass

        _update_album_meta_json(
            src_dir,
            artist=final_artist,
            album_artist=final_artist,
            album=final_album,
            title=final_album,
            year=final_year or None,
            genre=final_genre or None,
        )

        draft_file = src_dir / ".editor_draft.json"
        if draft_file.exists():
            try:
                draft_file.unlink()
            except Exception:
                pass

        # Phase D : Renommage / déplacement / fusion des dossiers artiste et album
        old_alb_str = str(src_dir.resolve())
        current_dir = src_dir.resolve()
        final_file_mappings: Dict[str, str] = {}

        if lib_root and target_artist_dir.resolve() == old_parent and old_parent.name != target_artist_dir.name:
            _rename_dir_case_safe(old_parent, target_artist_dir)
            old_parent = target_artist_dir.resolve()
            current_dir = (target_artist_dir / current_dir.name).resolve()

        if is_same_dir_case_only:
            current_dir = _rename_dir_case_safe(current_dir, target_album_dir).resolve()
        elif target_album_dir.resolve() != current_dir.resolve():
            target_artist_dir.mkdir(parents=True, exist_ok=True)
            if not target_album_dir.exists():
                shutil.move(str(current_dir), str(target_album_dir))
                current_dir = target_album_dir.resolve()
            else:
                # Fusion autorisée (allow_merge == True)
                merged_map: Dict[str, str] = {}
                for item in list(current_dir.iterdir()):
                    dest_item = target_album_dir / item.name
                    if item.is_file() and item.suffix.lower() in AUDIO_EXTENSIONS:
                        if dest_item.exists():
                            stem = item.stem
                            ext = item.suffix
                            c = 2
                            while (target_album_dir / f"{stem} ({c}){ext}").exists():
                                c += 1
                            dest_item = target_album_dir / f"{stem} ({c}){ext}"
                        old_mid = str(item.resolve())
                        shutil.move(str(item), str(dest_item))
                        merged_map[old_mid] = str(dest_item.resolve())
                    elif not dest_item.exists():
                        shutil.move(str(item), str(dest_item))
                consolidate_album_cover(target_album_dir, embed_in_tracks=False)
                merged_dest_files = [Path(v) for v in merged_map.values() if Path(v).is_file()]
                if merged_dest_files:
                    sync_album_cover_to_tracks(
                        target_album_dir,
                        force=False,
                        target_files=merged_dest_files,
                        skip_singles_rips=True,
                        strict=False,
                        consolidate=False,
                    )
                safe_rmtree(current_dir)
                current_dir = target_album_dir.resolve()

                # Remapper inner_file_map vers les chemins fusionnés
                for orig_k, mid_v in list(inner_file_map.items()):
                    inner_file_map[orig_k] = merged_map.get(mid_v, str(current_dir / Path(mid_v).name))

        # Construire le mapping final orig_file -> final_file
        for orig_k, mid_v in inner_file_map.items():
            mid_p = Path(mid_v)
            if mid_p.exists():
                final_file_mappings[orig_k] = str(mid_p.resolve())
            else:
                try:
                    rel = mid_p.relative_to(Path(old_alb_str))
                    final_file_mappings[orig_k] = str((current_dir / rel).resolve())
                except Exception:
                    final_file_mappings[orig_k] = str((current_dir / mid_p.name).resolve())

        new_alb_str = str(current_dir.resolve())
        album_mappings = {old_alb_str: new_alb_str} if old_alb_str != new_alb_str else {}

        # Nettoyer l'ancien dossier artiste s'il est vide
        if lib_root and old_parent != lib_root.resolve() and old_parent != target_artist_dir.resolve():
            library_sync_mod.safe_clean_empty_artist_dir(old_parent)

        # Phase E : Invalidation cache, mise à jour indexothèque, playlists et stats
        invalidate_album_cache(old_alb_str)
        invalidate_album_cache(new_alb_str)
        if old_alb_str.lower() != new_alb_str.lower():
            library_indexer.remove_album_by_path(old_alb_str)
        if lib_root:
            library_indexer.add_or_update_album(new_alb_str)

        try:
            playlist_manager.remap_file_paths(final_file_mappings, meta_updates_by_old)
            playback_stats.remap_file_paths(final_file_mappings, meta_updates_by_old)
            if old_alb_str.lower() != new_alb_str.lower():
                playlist_manager.remap_album_paths(old_alb_str, new_alb_str)
                playback_stats.remap_album_paths(old_alb_str, new_alb_str)
        except Exception as e:
            logger.warning(f"Erreur remappage playlists/stats après update_and_reorganize_album: {e}")

    logger.info(
        f"Album mis à jour & réorganisé : '{old_alb_str}' -> '{new_alb_str}' "
        f"(Artiste='{final_artist}', Album='{final_album}', Pistes={len(final_file_mappings)})"
    )
    return {
        "success": True,
        "old_album_dir": old_alb_str,
        "new_album_dir": new_alb_str,
        "album": final_album,
        "artist": final_artist,
        "year": final_year,
        "genre": final_genre,
        "album_mappings": album_mappings,
        "file_mappings": final_file_mappings,
        "message": f"Album « {final_album} » enregistré et synchronisé sur le disque.",
    }


def reorder_album_tracks_quick(album_dir: str, ordered_filepaths: List[str]) -> dict:
    """Réordonne rapidement les pistes d'un album (renumérotation tags Kid3 + renommage deux phases)."""
    target_dir = _validate_target_path(album_dir, include_video=False)
    if not target_dir.exists() or not target_dir.is_dir():
        raise FileNotFoundError("Dossier d'album introuvable.")

    with _sync_mutation_guard():
        audio_files = _list_album_media_files(target_dir)
        if not audio_files:
            raise ValueError("Aucun fichier audio trouvé dans cet album.")

        _ensure_media_files_writable(audio_files, f"reorder_album_tracks_quick:{target_dir.name}")

        sep = _detect_album_separator(audio_files)
        meta_map = _get_album_meta_map(audio_files)
        files_by_key = {str(af.resolve()).lower(): af.resolve() for af in audio_files}
        files_by_name = {af.name.lower(): af.resolve() for af in audio_files}

        ordered: List[Path] = []
        seen = set()
        for raw_fp in ordered_filepaths or []:
            matched = None
            if raw_fp:
                try:
                    matched = files_by_key.get(str(Path(raw_fp).resolve()).lower())
                except Exception:
                    pass
                if not matched:
                    matched = files_by_name.get(Path(raw_fp).name.lower())
            if matched and str(matched).lower() not in seen:
                seen.add(str(matched).lower())
                ordered.append(matched)

        for af in audio_files:
            ak = str(af.resolve()).lower()
            if ak not in seen:
                seen.add(ak)
                ordered.append(af.resolve())

        from backend.library_indexer import _infer_disc_from_dir_name

        total = len(ordered)
        has_disc_subdirs = any(p.parent.resolve() != target_dir.resolve() for p in ordered)
        ordered_discs: List[int] = []
        for af in ordered:
            tmeta = meta_map.get(str(af).lower(), {})
            raw_dn = tmeta.get("disc_number")
            d_num: Optional[int] = None
            if raw_dn is not None and str(raw_dn).strip():
                try:
                    d_num = max(1, int(str(raw_dn).split("/")[0].strip()))
                except Exception:
                    d_num = None
            if d_num is None and af.parent.resolve() != target_dir.resolve():
                d_num = _infer_disc_from_dir_name(af.parent.name)
            ordered_discs.append(d_num or 1)

        is_multi_disc = has_disc_subdirs or len(set(ordered_discs)) > 1 or any(d > 1 for d in ordered_discs)
        disc_counts: Dict[int, int] = {}
        if is_multi_disc:
            for d_n in ordered_discs:
                disc_counts[d_n] = disc_counts.get(d_n, 0) + 1
            disc_total = max(max(disc_counts.keys(), default=1), len(disc_counts), 1)
        else:
            disc_total = 1
        disc_seq: Dict[int, int] = {}

        commands: List[str] = []
        last_dir: Optional[Path] = None
        rename_plan: List[Tuple[Path, Path]] = []
        meta_updates: Dict[str, Dict[str, Any]] = {}

        for idx, (af, d_n) in enumerate(zip(ordered, ordered_discs), start=1):
            tmeta = meta_map.get(str(af).lower(), {})
            t_title = (tmeta.get("title") or parse_track_filename(af.name)[1] or af.stem).strip()
            eff_d = d_n if is_multi_disc else 1
            if is_multi_disc:
                disc_seq[eff_d] = disc_seq.get(eff_d, 0) + 1
                t_num = disc_seq[eff_d]
                t_total = disc_counts.get(eff_d, total)
            else:
                t_num = idx
                t_total = total

            af_dir = af.parent.resolve()
            if af_dir != last_dir:
                commands.append(f'cd "{af_dir}"')
                last_dir = af_dir
            commands.append("select none")
            commands.append(f'select "{af.name}"')
            commands.append(f'set \'track number\' "{_format_track_number_tag(t_num, t_total)}"')
            if is_multi_disc:
                commands.append(f'set \'disc number\' "{eff_d}/{disc_total}"')
            commands.append("save")

            safe_title = _safe_folder_label(t_title)
            dest_parent = (target_dir / f"CD {eff_d}") if is_multi_disc else af_dir
            rename_plan.append((af, dest_parent / f"{t_num:02d}{sep}{safe_title}{af.suffix.lower()}"))
            meta_updates[str(af)] = {"title": t_title}

        _execute_kid3_batch_or_raise(commands, target_dir, f"reorder_album_tracks_quick:{target_dir.name}")
        file_mappings = _two_phase_rename_tracks(rename_plan)

        if is_multi_disc:
            _cleanup_empty_disc_subdirs(target_dir)

        invalidate_album_cache(target_dir)
        if _is_inside_library(target_dir):
            library_indexer.add_or_update_album(target_dir)

        try:
            playlist_manager.remap_file_paths(file_mappings, meta_updates)
            playback_stats.remap_file_paths(file_mappings, meta_updates)
        except Exception as e:
            logger.warning(f"Erreur remappage playlists/stats après réordonnancement: {e}")

    logger.info(f"Pistes réordonnées dans '{target_dir.name}' ({total} pistes).")
    return {
        "success": True,
        "album_dir": str(target_dir),
        "tracks_count": total,
        "file_mappings": file_mappings,
        "message": "Ordre des pistes mis à jour et synchronisé sur le disque.",
    }


def update_or_move_track(
    track_path: str,
    title: str,
    artist: Optional[str] = None,
    album_artist: Optional[str] = None,
    album: Optional[str] = None,
    track_number: Optional[int] = None,
    year: Optional[str] = None,
    genre: Optional[str] = None,
) -> dict:
    """Modifie un titre et/ou le déplace vers un autre album ou artiste avec nettoyage cascade."""
    src_file = _validate_target_path(track_path, include_video=False)
    if not src_file.exists() or not src_file.is_file():
        raise FileNotFoundError("Fichier audio introuvable sur le disque.")

    clean_title = (title or "").strip()
    if not clean_title:
        raise ValueError("Le titre du morceau est requis.")

    src_album_dir = _resolve_album_dir_from_track(src_file)
    lib_root = _is_inside_library(src_file)
    src_artist_dir = src_album_dir.parent.resolve()

    with _sync_mutation_guard():
        cur_meta = get_track_metadata(src_file)
        cur_artist = (cur_meta.get("artist") or "").strip()
        cur_alb_artist = (cur_meta.get("album_artist") or cur_artist or src_artist_dir.name).strip()
        cur_album = (cur_meta.get("album") or src_album_dir.name).strip()
        cur_year = (cur_meta.get("year") or "").strip()
        cur_genre = (cur_meta.get("genre") or "").strip()
        cur_num_raw = str(cur_meta.get("track_number") or "").split("/")[0].strip()
        cur_num = int(cur_num_raw) if cur_num_raw.isdigit() else None

        final_artist = clean_artist_name(artist.strip()) if artist and artist.strip() else cur_artist or cur_alb_artist
        final_alb_artist = (
            clean_artist_name(album_artist.strip())
            if album_artist and album_artist.strip()
            else (cur_alb_artist if not (artist and artist.strip() and normalize_text(cur_alb_artist) == normalize_text(cur_artist)) else final_artist)
        )
        final_album = album.strip() if album and album.strip() else cur_album
        final_year = extract_4digit_year(str(year).strip()) if year is not None and str(year).strip() else cur_year
        final_genre = genre.strip() if genre is not None and genre.strip() else cur_genre

        if lib_root:
            dest_artist_dir = lib_root / _safe_folder_label(final_alb_artist)
            dest_album_dir = dest_artist_dir / _safe_folder_label(final_album)
        else:
            dest_artist_dir = src_artist_dir
            dest_album_dir = src_album_dir

        moving_album = bool(lib_root and dest_album_dir.resolve() != src_album_dir.resolve())

        _ensure_media_files_writable([src_file], f"update_or_move_track:{src_file.name}")

        if moving_album:
            dest_album_dir.mkdir(parents=True, exist_ok=True)
            existing_dest_files = _list_album_media_files(dest_album_dir)
            existing_nums = set()
            for ef in existing_dest_files:
                en, _ = parse_track_filename(ef.name)
                if en:
                    existing_nums.add(en)
            if track_number is not None and track_number > 0 and track_number not in existing_nums:
                final_num = int(track_number)
            elif track_number is not None and track_number > 0 and cur_num != track_number:
                final_num = int(track_number)
            elif not existing_nums:
                final_num = 1
            else:
                final_num = max(existing_nums) + 1
            sep = _detect_album_separator(existing_dest_files) if existing_dest_files else " - "
            target_total = max(len(existing_dest_files) + 1, final_num)
        else:
            src_media = _list_album_media_files(src_album_dir)
            sep = _detect_album_separator(src_media)
            final_num = int(track_number) if (track_number is not None and track_number > 0) else (cur_num or 1)
            target_total = max(len(src_media), final_num)

        # Phase 1 : Écriture des tags Kid3 sur le fichier source
        commands = [
            f'cd "{src_file.parent.resolve()}"',
            "select none",
            f'select "{src_file.name}"',
            f'set title "{_kid3_escape(clean_title)}"',
            f'set artist "{_kid3_escape(final_artist)}"',
            f'set \'album artist\' "{_kid3_escape(final_alb_artist)}"',
            f'set album "{_kid3_escape(final_album)}"',
            f'set \'track number\' "{_format_track_number_tag(final_num, target_total)}"',
        ]
        if final_year:
            commands.append(f'set year "{_kid3_escape(final_year)}"')
            commands.append(f'set date "{_kid3_escape(final_year)}"')
        if final_genre:
            commands.append(f'set genre "{_kid3_escape(final_genre)}"')
        commands.append("save")
        _execute_kid3_batch_or_raise(commands, src_file.parent.resolve(), f"update_or_move_track:{src_file.name}")

        # Phase 2 : Déplacement / renommage fichier
        ext = src_file.suffix.lower()
        safe_title = _safe_folder_label(clean_title)
        new_filename = f"{final_num:02d}{sep}{safe_title}{ext}" if final_num and final_num > 0 else f"{safe_title}{ext}"
        dest_parent = dest_album_dir if moving_album else src_file.parent.resolve()
        dest_file = dest_parent / new_filename

        old_file_str = str(src_file.resolve())
        if dest_file.resolve() == src_file.resolve():
            if dest_file.name != src_file.name:
                tmp = src_file.parent / f"__ss_case_{os.getpid()}_{time.time_ns()}{ext}"
                src_file.rename(tmp)
                tmp.rename(dest_file)
        else:
            if dest_file.exists():
                stem = dest_file.stem
                c = 2
                while (dest_parent / f"{stem} ({c}){ext}").exists():
                    c += 1
                dest_file = dest_parent / f"{stem} ({c}){ext}"
            shutil.move(str(src_file), str(dest_file))

        new_file_str = str(dest_file.resolve())
        source_album_deleted = False
        cleaned_artists: List[str] = []

        if moving_album:
            # Copier cover.jpg vers le nouvel album s'il n'en possède pas encore
            dest_cover = dest_album_dir / "cover.jpg"
            src_cover = src_album_dir / "cover.jpg"
            if not dest_cover.exists() and src_cover.is_file():
                try:
                    shutil.copy2(str(src_cover), str(dest_cover))
                except Exception:
                    pass
            consolidate_album_cover(dest_album_dir, embed_in_tracks=False)
            sync_album_cover_to_tracks(
                dest_album_dir,
                force=False,
                target_files=[dest_file],
                skip_singles_rips=True,
                strict=False,
                consolidate=False,
            )

            if src_file.parent.resolve() != src_album_dir.resolve() and src_file.parent.exists():
                _cleanup_empty_disc_subdirs(src_album_dir)

            remaining = _list_album_media_files(src_album_dir)
            if len(remaining) == 0:
                safe_rmtree(src_album_dir)
                source_album_deleted = True
                invalidate_album_cache(src_album_dir)
                library_indexer.remove_album_by_path(src_album_dir)
                if lib_root and src_artist_dir != lib_root.resolve() and src_artist_dir != dest_artist_dir.resolve():
                    if library_sync_mod.safe_clean_empty_artist_dir(src_artist_dir):
                        cleaned_artists.append(str(src_artist_dir))
            else:
                _normalize_album_disc_track_totals(src_album_dir, strict=False)
                invalidate_album_cache(src_album_dir)
                library_indexer.add_or_update_album(src_album_dir)

            _normalize_album_disc_track_totals(dest_album_dir, strict=False)
            invalidate_album_cache(dest_album_dir)
            library_indexer.add_or_update_album(dest_album_dir)
        else:
            _normalize_album_disc_track_totals(src_album_dir, strict=False)
            invalidate_album_cache(src_album_dir)
            if lib_root:
                library_indexer.add_or_update_album(src_album_dir)

        file_mappings = {old_file_str: new_file_str}
        meta_updates = {
            old_file_str: {
                "title": clean_title,
                "artist": final_artist,
                "album_title": final_album,
                "album": final_album,
                "genre": final_genre,
            }
        }
        try:
            playlist_manager.remap_file_paths(file_mappings, meta_updates)
            playback_stats.remap_file_paths(file_mappings, meta_updates)
        except Exception as e:
            logger.warning(f"Erreur remappage playlists/stats après update_or_move_track: {e}")

    logger.info(
        f"Piste mise à jour : '{old_file_str}' -> '{new_file_str}' "
        f"(déplacée={moving_album}, album_source_supprimé={source_album_deleted})"
    )
    return {
        "success": True,
        "old_path": old_file_str,
        "new_path": new_file_str,
        "old_album_dir": str(src_album_dir.resolve()),
        "new_album_dir": str(dest_album_dir.resolve()),
        "moved_album": moving_album,
        "source_album_deleted": source_album_deleted,
        "cleaned_artists": cleaned_artists,
        "title": clean_title,
        "artist": final_artist,
        "album_artist": final_alb_artist,
        "album": final_album,
        "track_number": final_num,
        "year": final_year,
        "genre": final_genre,
        "file_mappings": file_mappings,
        "message": (
            f"Titre « {clean_title} » déplacé vers « {final_alb_artist} / {final_album} »."
            if moving_album
            else f"Titre « {clean_title} » mis à jour et synchronisé sur le disque."
        ),
    }


def rename_collection_genre(old_genre: str, new_genre: str) -> dict:
    """Renomme un genre musical sur tous les albums correspondants de la collection."""
    raw_old = (old_genre or "").strip()
    clean_new = (new_genre or "").strip()
    if not clean_new:
        raise ValueError("Le nouveau nom de genre est requis.")

    lib_dir = getattr(config, "library_dir", None)
    if not lib_dir or not os.path.isdir(lib_dir):
        raise ValueError("Collection musicale non configurée.")
    lib_root = Path(lib_dir).resolve()

    is_unclassified = raw_old.lower() in {"", "non classé", "non classe", "unclassified"}
    updated_albums = 0
    total_tracks = 0
    errors = []

    with _sync_mutation_guard():
        targets: List[Path] = []
        for alb in list(library_indexer.albums):
            try:
                ap = Path(alb.path).resolve()
                if not ap.exists() or not ap.is_relative_to(lib_root):
                    continue
                g = (alb.genre or "").strip()
                if is_unclassified:
                    if not g:
                        targets.append(ap)
                elif g.lower() == raw_old.lower():
                    targets.append(ap)
            except Exception:
                continue

        if not targets:
            raise FileNotFoundError(f"Aucun album trouvé pour le genre '{raw_old}'.")

        for ap in targets:
            res = apply_tags_to_album(ap, genre=clean_new)
            if res.get("success"):
                updated_albums += 1
                total_tracks += int(res.get("tracks_updated", 0))
            else:
                errors.append({"album": str(ap), "error": res.get("message", "Erreur")})

    logger.info(f"Genre renommé : '{raw_old}' -> '{clean_new}' ({updated_albums} album(s), {total_tracks} piste(s))")
    return {
        "success": True,
        "old_genre": raw_old,
        "new_genre": clean_new,
        "updated_albums_count": updated_albums,
        "total_tracks_updated": total_tracks,
        "errors": errors,
        "message": f"Genre renommé en « {clean_new} » sur {updated_albums} album(s).",
    }
