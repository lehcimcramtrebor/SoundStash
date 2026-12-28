"""Utilitaires système de fichiers : suppression robuste, renommage insensible à la casse, chemins, explorateur Windows."""
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path
from backend.tagger_pkg.common import logger


def safe_rmtree(target_path: str | Path) -> bool:
    """Supprime un dossier récursivement sous Windows en déverrouillant les attributs de lecture seule et permissions."""
    p = Path(target_path)
    if not p.exists():
        return True

    def on_rm_error(func, path, exc_info):
        try:
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
            func(path)
        except Exception:
            pass

    for attempt in range(4):
        try:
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
