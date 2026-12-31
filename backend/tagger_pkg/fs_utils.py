"""Utilitaires système de fichiers : suppression robuste, renommage insensible à la casse, chemins, explorateur Windows."""
import ctypes
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path
from typing import Iterable, List
from backend.tagger_pkg.common import logger

SAFE_RESIDUAL_FILENAMES = frozenset({
    "desktop.ini",
    "thumbs.db",
    "ehthumbs.db",
    ".ds_store",
    ".album_meta.json",
    ".album_type",
    ".cover_normalized",
    ".editor_draft.json",
    ".playlist_meta.json",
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
    "front.jpeg",
    "front.png",
    "front.webp",
    "back.jpg",
    "back.jpeg",
    "back.png",
    "back.webp",
})

SAFE_RESIDUAL_EXTENSIONS = frozenset({
    ".type",
    ".cue",
    ".log",
    ".m3u",
    ".m3u8",
    ".sfv",
    ".md5",
    ".nfo",
    ".lrc",
    ".srt",
    ".vtt",
    ".ass",
    ".ssa",
    ".sub",
    ".idx",
})

_IMAGE_RESIDUAL_EXTENSIONS = frozenset({".jpg", ".jpeg", ".png", ".webp"})

AUDIO_COMPANION_SUFFIXES = (
    ".lrc",
    ".srt",
    ".vtt",
    ".ass",
    ".ssa",
    ".sub",
    ".idx",
    ".nfo",
    ".info.json",
)

VIDEO_COMPANION_SUFFIXES = (
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".type",
    ".srt",
    ".vtt",
    ".ass",
    ".ssa",
    ".sub",
    ".idx",
    ".nfo",
    ".info.json",
    ".lrc",
)


def is_safe_residual_file(path: Path, allow_any_image: bool = False) -> bool:
    """Indique si un fichier appartient à la liste blanche des résidus sûrs pouvant être purgés."""
    name_low = path.name.lower()
    if name_low in SAFE_RESIDUAL_FILENAMES:
        return True
    if name_low.endswith(".info.json"):
        return True
    ext_low = path.suffix.lower()
    if ext_low in SAFE_RESIDUAL_EXTENSIONS:
        return True
    if allow_any_image and ext_low in _IMAGE_RESIDUAL_EXTENSIONS:
        return True
    return False


def iter_companion_files(media_path: Path, suffixes: Iterable[str]) -> List[Path]:
    """Retourne les fichiers compagnons existants partageant le même stem que media_path."""
    found: List[Path] = []
    seen = set()
    parent = media_path.parent
    stem = media_path.stem
    for suffix in suffixes:
        cand = (parent / f"{stem}{suffix}") if suffix.count(".") > 1 else media_path.with_suffix(suffix)
        key = str(cand).lower()
        if key in seen:
            continue
        seen.add(key)
        try:
            if cand.is_file():
                found.append(cand)
        except OSError:
            continue
    return found


def clear_readonly_and_system_attrs(path: str | Path) -> None:
    """Retire les attributs Lecture seule / Caché / Système (Windows d-r--- et ---hs-)."""
    p_str = str(path)
    try:
        if os.name == "nt":
            res = ctypes.windll.kernel32.SetFileAttributesW(p_str, 0x80)
            if not res:
                os.chmod(p_str, stat.S_IWRITE | stat.S_IREAD)
        else:
            os.chmod(p_str, stat.S_IWRITE | stat.S_IREAD)
    except Exception:
        try:
            os.chmod(p_str, stat.S_IWRITE | stat.S_IREAD)
        except Exception:
            pass


def rmdir_with_retry(directory: str | Path, retries: int = 4, delay: float = 0.12) -> bool:
    """Supprime un dossier vide avec retry et retrait des attributs Windows/Google Drive."""
    p = Path(directory)
    last_exc = None
    for attempt in range(max(1, retries)):
        if not p.exists():
            return True
        try:
            clear_readonly_and_system_attrs(p)
            p.rmdir()
            return True
        except OSError as exc:
            last_exc = exc
            try:
                if any(p.iterdir()):
                    return False
            except OSError:
                pass
            if attempt < retries - 1:
                time.sleep(delay)
    if p.exists() and last_exc is not None:
        logger.warning(f"Impossible de supprimer le dossier vide {p}: {last_exc}")
    return not p.exists()


def safe_rmtree(target_path: str | Path) -> bool:
    """Supprime un dossier récursivement sous Windows en déverrouillant les attributs de lecture seule, caché et système."""
    p = Path(target_path)
    if not p.exists():
        return True

    def on_rm_error(func, path, exc_info):
        try:
            clear_readonly_and_system_attrs(path)
            func(path)
        except Exception:
            pass

    for attempt in range(4):
        try:
            clear_readonly_and_system_attrs(p)
            shutil.rmtree(str(p), onerror=on_rm_error)
            if not p.exists():
                return True
        except Exception:
            pass

        if p.exists():
            try:
                subprocess.run(["cmd.exe", "/c", "rmdir", "/s", "/q", str(p.resolve())], capture_output=True, timeout=5)
                if not p.exists():
                    return True
            except Exception:
                pass

        if p.exists() and attempt < 3:
            import gc
            gc.collect()
            time.sleep(0.3 * (attempt + 1))

    if p.exists():
        logger.warning(f"Impossible de supprimer le dossier : {p}")
        return False

    return True


def check_writable_media_files(file_paths: list[Path]) -> list[str]:
    """
    Vérifie que chaque fichier média est réellement accessible en écriture sous Windows
    avant d'invoquer kid3-cli (qui échoue silencieusement avec code retour 0 sur un fichier verrouillé).
    Effectue un court retry (60/120/220 ms) pour absorber le relâchement d'un lecteur audio.
    Retourne la liste des noms de fichiers verrouillés (vide si tous sont accessibles).
    """
    locked_names: list[str] = []
    delays = (0.06, 0.12, 0.22)
    for fp in file_paths:
        p = Path(fp)
        if not p.is_file():
            continue
        try:
            mode = p.stat().st_mode
            if not (mode & stat.S_IWRITE):
                os.chmod(str(p), mode | stat.S_IWRITE | stat.S_IREAD)
        except Exception:
            pass

        is_locked = False
        for attempt in range(len(delays) + 1):
            try:
                with open(p, "r+b"):
                    is_locked = False
                    break
            except PermissionError:
                is_locked = True
                if attempt < len(delays):
                    time.sleep(delays[attempt])
            except OSError as exc:
                if getattr(exc, "winerror", None) in (5, 32, 33):
                    is_locked = True
                    if attempt < len(delays):
                        time.sleep(delays[attempt])
                else:
                    is_locked = True
                    break
        if is_locked:
            locked_names.append(p.name)
    return locked_names


def _rename_dir_case_safe(src_dir: Path, dst_dir: Path) -> Path:
    """Renomme un dossier en gérant les changements purement de casse sous Windows/NTFS."""
    if src_dir.resolve() == dst_dir.resolve():
        if src_dir.name == dst_dir.name:
            return src_dir
        tmp_dir = src_dir.parent / f"__case_tmp_{os.getpid()}_{time.time_ns()}"
        src_dir.rename(tmp_dir)
        tmp_dir.rename(dst_dir)
        return dst_dir
    src_dir.rename(dst_dir)
    return dst_dir


def sanitize_path(path_input: str | Path) -> Path:
    """Nettoie un chemin complet en remplaçant les caractères interdits sous Windows dans chaque sous-dossier."""
    p = Path(path_input)
    parts = list(p.parts)
    if not parts:
        return p
    clean_parts = []
    if p.is_absolute():
        clean_parts.append(parts[0]) # Préserve la racine (ex: C:\)
        start_idx = 1
    else:
        start_idx = 0
    for part in parts[start_idx:]:
        clean_part = re.sub(r'[<>:"/\\|?*]', '_', part).strip()
        clean_parts.append(clean_part if clean_part else '_')
    return Path(*clean_parts)


def open_in_explorer(path: str) -> bool:
    """Ouvre l'explorateur Windows sur le dossier spécifié et l'amène au premier plan."""
    target = Path(path).resolve()
    if not target.exists():
        return False
    try:
        subprocess.Popen(["explorer.exe", str(target)])
        env = os.environ.copy()
        env["STASH_EXPLORER_TITLE"] = target.name
        ps_cmd = (
            "$ws = New-Object -ComObject WScript.Shell; "
            "for ($i = 0; $i -lt 8; $i++) { "
            "  Start-Sleep -Milliseconds 150; "
            "  if ($ws.AppActivate($env:STASH_EXPLORER_TITLE)) { break } "
            "}"
        )
        subprocess.Popen(["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd], env=env)
        return True
    except Exception as e:
        logger.error(f"Ouverture explorateur: {e}")
        return False
