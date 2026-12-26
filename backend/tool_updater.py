import os
import re
import shutil
import subprocess
import asyncio
import logging
import time
import json
from pathlib import Path
from typing import Dict, Any, Optional

from backend.config import YT_DLP_PATH, CONFIG_DIR
from backend.logger import get_logger

logger = get_logger(__name__)

YT_DLP_UPDATE_STATE_FILE = CONFIG_DIR / "yt_dlp_update_state.json"

_update_lock = asyncio.Lock()
_is_updating = False

def _atomic_replace(src: Path, dst: Path, retries: int = 5) -> None:
    """Remplacement atomique avec court retry Windows (PermissionError / WinError 5, 32)."""
    for attempt in range(retries):
        try:
            os.replace(src, dst)
            return
        except OSError as e:
            winerr = getattr(e, "winerror", None)
            if attempt < retries - 1 and (isinstance(e, PermissionError) or winerr in (5, 32)):
                time.sleep(0.05 * (attempt + 1))
                continue
            raise


def _parse_version_tuple(version: str) -> tuple[int, ...]:
    """Convertit une version yt-dlp (ex: '2026.12.18.232715', 'nightly@2026.12.18', 'v7.10.0') en tuple comparable."""
    if not version or not isinstance(version, str):
        return ()
    cleaned = version.strip()
    if cleaned.lower() == "inconnue":
        return ()
    if "@" in cleaned:
        cleaned = cleaned.split("@", 1)[1].strip()
    cleaned = re.sub(r'^[vV\.\s]+', '', cleaned)
    parts = cleaned.split(".")
    if not parts or not all(p.isdigit() for p in parts):
        return ()
    return tuple(int(p) for p in parts)


def get_yt_dlp_version() -> str:
    """Récupère la version actuelle de yt-dlp."""
    try:
        res = subprocess.run(
            [YT_DLP_PATH, "--version"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False
        )
        if res.returncode == 0:
            return res.stdout.strip()
    except Exception as e:
        logger.warning(f"Impossible de lire la version de yt-dlp: {e}")
    return "Inconnue"

def load_update_state() -> Dict[str, Any]:
    if YT_DLP_UPDATE_STATE_FILE.exists():
        try:
            with open(YT_DLP_UPDATE_STATE_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {
        "last_check_timestamp": 0,
        "last_check_status": "Jamais vérifié",
        "last_version": None
    }

def save_update_state(state: Dict[str, Any]):
    tmp_file = YT_DLP_UPDATE_STATE_FILE.with_name(f"{YT_DLP_UPDATE_STATE_FILE.name}.tmp")
    try:
        YT_DLP_UPDATE_STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(tmp_file, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        _atomic_replace(tmp_file, YT_DLP_UPDATE_STATE_FILE)
    except Exception as e:
        try:
            if tmp_file.exists():
                tmp_file.unlink()
        except OSError:
            pass
        logger.warning(f"Impossible de sauvegarder l'état de mise à jour: {e}")

def get_yt_dlp_status() -> Dict[str, Any]:
    state = load_update_state()
    current_ver = get_yt_dlp_version()
    last_check_ts = state.get("last_check_timestamp", 0)
    last_check_date = time.strftime("%d/%m/%Y %H:%M", time.localtime(last_check_ts)) if last_check_ts > 0 else "Jamais"
    return {
        "path": YT_DLP_PATH,
        "version": current_ver,
        "last_check_timestamp": last_check_ts,
        "last_check_date": last_check_date,
        "last_check_status": state.get("last_check_status", "Prêt"),
        "is_updating": _is_updating
    }

def _cleanup_file(path: Optional[Path]) -> None:
    if not path:
        return
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def _detect_yt_dlp_network_issue(output: str) -> tuple[bool, bool]:
    """Retourne (rate_limited, offline) d'après la sortie de yt-dlp -U."""
    low = (output or "").lower()
    rate_limited = any(
        tok in low for tok in ("http error 403", "http error 429", "rate limit", "too many requests")
    )
    offline = any(
        tok in low for tok in ("getaddrinfo failed", "name or service not known", "network is unreachable", "connection refused", "timed out", "unable to obtain version info")
    )
    return rate_limited, offline


async def update_yt_dlp(force: bool = False) -> Dict[str, Any]:
    global _is_updating
    if _is_updating or _update_lock.locked():
        return {
            "success": False,
            "message": "Une vérification ou mise à jour de yt-dlp est déjà en cours."
        }

    async with _update_lock:
        _is_updating = True
        old_version = get_yt_dlp_version()
        state = load_update_state()
        bin_path = Path(YT_DLP_PATH) if YT_DLP_PATH else None
        backup_path: Optional[Path] = None
        try:
            # Sauvegarde préventive pour restaurer le binaire existant si yt-dlp -U échoue ou le corrompt
            if bin_path and bin_path.is_file():
                try:
                    if bin_path.stat().st_size > 0:
                        candidate = bin_path.with_name(f"{bin_path.name}.ss_bak")
                        shutil.copy2(bin_path, candidate)
                        backup_path = candidate
                except OSError as e:
                    logger.warning(f"Sauvegarde préventive yt-dlp impossible: {e}")

            logger.info("Démarrage de la vérification de mise à jour yt-dlp...")
            loop = asyncio.get_running_loop()

            def run_update():
                return subprocess.run(
                    [YT_DLP_PATH, "-U"],
                    capture_output=True,
                    text=True,
                    timeout=90,
                    check=False
                )

            res = await loop.run_in_executor(None, run_update)
            output = (res.stdout or "") + (res.stderr or "")
            new_version = get_yt_dlp_version()

            # Restaure le binaire précédent s'il a disparu, est vide ou est devenu illisible après -U
            bin_corrupted = bool(
                backup_path
                and (not bin_path.is_file() or bin_path.stat().st_size <= 0 or (res.returncode != 0 and new_version == "Inconnue"))
            )
            if bin_corrupted and backup_path and backup_path.is_file():
                logger.warning("Binaire yt-dlp absent ou invalide après mise à jour — restauration de la sauvegarde.")
                _atomic_replace(backup_path, bin_path)
                backup_path = None
                new_version = get_yt_dlp_version()

            rate_limited, offline = _detect_yt_dlp_network_issue(output)
            was_updated = (
                res.returncode == 0
                and not bin_corrupted
                and ("Updated" in output or "Updating to" in output or (new_version != old_version and new_version != "Inconnue"))
            )
            is_up_to_date = "is up to date" in output.lower() or "latest version" in output.lower()

            if was_updated:
                status_msg = f"Mis à jour vers {new_version}"
                logger.info(f"yt-dlp mis à jour avec succès : {old_version} -> {new_version}")
            elif is_up_to_date:
                status_msg = f"À jour ({new_version})"
                logger.info(f"yt-dlp est déjà à jour ({new_version})")
            elif res.returncode == 0:
                status_msg = f"Vérifié ({new_version})"
            elif rate_limited:
                status_msg = "Limite GitHub atteinte (403/429)"
                logger.warning(f"Rate-limit GitHub lors de la mise à jour yt-dlp: {output}")
            elif offline:
                status_msg = "Hors-ligne / erreur réseau"
                logger.warning(f"Erreur réseau lors de la mise à jour yt-dlp: {output}")
            else:
                status_msg = f"Erreur code {res.returncode}"
                logger.warning(f"Erreur mise à jour yt-dlp: {output}")

            if res.returncode == 0 and not bin_corrupted:
                state["last_check_timestamp"] = int(time.time())
                if new_version != "Inconnue":
                    state["last_version"] = new_version
            state["last_check_status"] = status_msg
            save_update_state(state)

            result: Dict[str, Any] = {
                "success": res.returncode == 0 and not bin_corrupted,
                "updated": was_updated,
                "is_up_to_date": is_up_to_date,
                "old_version": old_version,
                "new_version": new_version,
                "output": output.strip(),
                "status_msg": status_msg
            }
            if rate_limited:
                result["rate_limited"] = True
            if offline:
                result["offline"] = True
            return result
        except subprocess.TimeoutExpired:
            logger.error("Délai d'attente dépassé (timeout) lors de la mise à jour de yt-dlp.")
            if backup_path and backup_path.is_file() and bin_path and (not bin_path.is_file() or bin_path.stat().st_size <= 0):
                _atomic_replace(backup_path, bin_path)
                backup_path = None
            state["last_check_status"] = "Délai dépassé (timeout réseau)"
            save_update_state(state)
            return {
                "success": False,
                "timeout": True,
                "message": "Délai réseau dépassé lors de la vérification de yt-dlp."
            }
        except Exception as e:
            logger.error(f"Exception lors de la mise à jour yt-dlp: {e}")
            if backup_path and backup_path.is_file() and bin_path and (not bin_path.is_file() or bin_path.stat().st_size <= 0):
                _atomic_replace(backup_path, bin_path)
                backup_path = None
            state["last_check_status"] = f"Erreur: {str(e)[:50]}"
            save_update_state(state)
            return {
                "success": False,
                "message": f"Erreur lors de la mise à jour : {str(e)}"
            }
        finally:
            _cleanup_file(backup_path)
            _is_updating = False

async def background_startup_check(cooldown_seconds: int = 86400):
    """
    Vérification asynchrone au démarrage de l'app :
    - Attend 8 secondes après le lancement pour libérer complètement le CPU et le réseau lors du boot
    - Vérifie le cooldown de 24h
    - Met à jour yt-dlp en arrière-plan sans bloquer
    """
    try:
        await asyncio.sleep(8)
        state = load_update_state()
        last_check = state.get("last_check_timestamp", 0)
        now = int(time.time())
        current_ver = get_yt_dlp_version()
        last_ver = state.get("last_version")
        current_tuple = _parse_version_tuple(current_ver)
        last_tuple = _parse_version_tuple(last_ver or "")
        is_regression = bool(current_tuple and last_tuple and current_tuple < last_tuple)

        if is_regression:
            logger.info(f"Régression yt-dlp détectée ({current_ver} < {last_ver}) — mise à jour immédiate malgré le cooldown.")
        elif (now - last_check) < cooldown_seconds:
            logger.info(f"Vérification yt-dlp ignorée (dernier check il y a {(now - last_check) // 3600}h, cooldown {cooldown_seconds // 3600}h)")
            return

        logger.info("Vérification planifiée de yt-dlp en arrière-plan...")
        res = await update_yt_dlp(force=is_regression)
        if res.get("updated"):
            logger.info(f"✨ Auto-Update yt-dlp terminé : {res.get('new_version')}")
    except Exception as e:
        logger.debug(f"Vérification yt-dlp en tâche de fond ignorée ou échouée: {e}")
