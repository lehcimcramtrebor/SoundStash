"""
Module de détection et mise à jour applicative de SoundStash via GitHub Releases.
Dépôt officiel : https://github.com/lehcimcramtrebor/SoundStash
"""

import os
import sys
import re
import json
import time
import hashlib
import asyncio
import logging
import subprocess
import webbrowser
from pathlib import Path
from typing import Dict, Any, Optional
from urllib.parse import urlparse

import httpx

from backend.config import config, CONFIG_DIR, TEMP_DOWNLOAD_DIR, APP_VERSION
from backend.logger import get_logger

logger = get_logger(__name__)

def get_current_app_version() -> str:
    """Récupère la version actuelle depuis APP_VERSION."""
    return APP_VERSION

CURRENT_APP_VERSION = get_current_app_version()
GITHUB_REPO = "lehcimcramtrebor/SoundStash"
GITHUB_API_URL = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
GITHUB_RELEASES_URL = f"https://github.com/{GITHUB_REPO}/releases"

def get_updates_dir() -> Path:
    """Retourne dynamiquement le dossier de mises à jour selon la configuration active."""
    base_temp = config.temp_download_dir if config.temp_download_dir else TEMP_DOWNLOAD_DIR
    return Path(base_temp) / "updates"


_download_lock = asyncio.Lock()
_update_download_task: Optional[asyncio.Task] = None

_update_progress: Dict[str, Any] = {
    "status": "idle",       # "idle", "downloading", "completed", "error"
    "downloaded_bytes": 0,
    "total_bytes": 0,
    "percent": 0.0,
    "percentage": 0.0,
    "installer_path": "",
    "version": "",
    "error": ""
}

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


def _is_github_rate_limited(resp: httpx.Response) -> bool:
    """Détecte une limitation de débit GitHub API (HTTP 429 ou HTTP 403 rate-limit)."""
    if resp.status_code == 429:
        return True
    if resp.status_code == 403:
        if resp.headers.get("x-ratelimit-remaining") == "0":
            return True
        body_lower = (resp.text or "").lower()
        if "rate limit" in body_lower or "secondary rate limit" in body_lower:
            return True
    return False


def _format_rate_limit_error(resp: httpx.Response) -> str:
    """Construit un message explicite en cas de rate-limit GitHub."""
    retry_after = resp.headers.get("retry-after")
    if retry_after:
        return f"Limite de requêtes GitHub atteinte (HTTP {resp.status_code}, réessayer dans {retry_after}s)."
    return f"Limite de requêtes GitHub atteinte (HTTP {resp.status_code}). Veuillez réessayer plus tard."


def _normalize_sha256(value: Optional[str]) -> str:
    """Normalise une empreinte SHA-256 optionnelle (retire le préfixe 'sha256:')."""
    if not value or not isinstance(value, str):
        return ""
    cleaned = value.strip().lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned[len("sha256:"):].strip()
    return cleaned if re.fullmatch(r"[0-9a-f]{64}", cleaned) else ""


def parse_semver(ver_str: str) -> tuple:
    """Extrait un tuple (major, minor, patch) depuis une chaîne comme 'v7.10.0', 'v.3.2.6' ou '3.2-beta1'."""
    if not ver_str or not isinstance(ver_str, str):
        return (0, 0, 0)
    clean = re.sub(r'^[vV\.\s]+', '', ver_str.strip())
    # Ignore les suffixes pré-release / build ('-beta1', '+build.42') pour ne pas fausser patch
    core = re.split(r'[-+]', clean, maxsplit=1)[0]
    matches = re.findall(r'\d+', core)
    if not matches:
        return (0, 0, 0)
    nums = [int(m) for m in matches[:3]]
    while len(nums) < 3:
        nums.append(0)
    return tuple(nums)


async def check_app_update(current_version: Optional[str] = None) -> Dict[str, Any]:
    """
    Interroge l'API GitHub pour récupérer la dernière release publiée.
    Compare sémantiquement avec la version locale.
    """
    local_version = current_version or get_current_app_version()
    try:
        headers = {
            "User-Agent": f"SoundStash/{local_version}",
            "Accept": "application/vnd.github.v3+json"
        }
        timeout = httpx.Timeout(10.0, connect=5.0, read=10.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.get(GITHUB_API_URL, headers=headers)
            if _is_github_rate_limited(resp):
                return {
                    "status": "error",
                    "error": _format_rate_limit_error(resp),
                    "rate_limited": True,
                    "current_version": local_version,
                    "update_available": False
                }
            if resp.status_code != 200:
                return {
                    "status": "error",
                    "error": f"GitHub API HTTP {resp.status_code}",
                    "current_version": local_version,
                    "update_available": False
                }
            data = resp.json()
            if not isinstance(data, dict):
                return {
                    "status": "error",
                    "error": "Réponse GitHub API invalide.",
                    "current_version": local_version,
                    "update_available": False
                }

        tag_name = (data.get("tag_name") or "").strip()
        clean_tag = re.sub(r'^[vV\.\s]+', '', tag_name)
        remote_semver = parse_semver(clean_tag)
        current_semver = parse_semver(local_version)

        update_available = (remote_semver > current_semver)

        # Recherche de l'asset d'installation Windows (.exe) en excluant les archives portables
        assets = data.get("assets") or []
        exe_assets = [
            a for a in assets
            if isinstance(a, dict)
            and (a.get("name") or "").lower().endswith(".exe")
            and "portable" not in (a.get("name") or "").lower()
        ]
        installer_asset = None
        for a in exe_assets:
            name = (a.get("name") or "").lower()
            if "setup" in name or "installer" in name:
                installer_asset = a
                break
        if not installer_asset:
            for a in exe_assets:
                if "soundstash" in (a.get("name") or "").lower():
                    installer_asset = a
                    break
        if not installer_asset and exe_assets:
            installer_asset = exe_assets[0]

        asset_sha256 = _normalize_sha256(installer_asset.get("digest")) if installer_asset else ""

        return {
            "status": "success",
            "update_available": update_available,
            "current_version": local_version,
            "latest_version": clean_tag,
            "latest_tag": tag_name,
            "release_name": data.get("name") or f"SoundStash {tag_name}",
            "release_notes": data.get("body") or "",
            "html_url": data.get("html_url") or GITHUB_RELEASES_URL,
            "published_at": data.get("published_at") or "",
            "download_url": installer_asset.get("browser_download_url") if installer_asset else "",
            "asset_name": installer_asset.get("name") if installer_asset else "",
            "asset_size": installer_asset.get("size", 0) if installer_asset else 0,
            "asset_sha256": asset_sha256,
            "has_installer": bool(installer_asset)
        }
    except httpx.TimeoutException as e:
        logger.warning(f"Timeout vérification mise à jour SoundStash: {e}")
        return {
            "status": "error",
            "error": "Délai réseau dépassé lors de la vérification de mise à jour.",
            "timeout": True,
            "current_version": local_version,
            "update_available": False
        }
    except httpx.RequestError as e:
        logger.warning(f"Erreur réseau vérification mise à jour SoundStash: {e}")
        return {
            "status": "error",
            "error": f"Impossible de joindre GitHub (hors-ligne ou erreur réseau) : {e}",
            "offline": True,
            "current_version": local_version,
            "update_available": False
        }
    except Exception as e:
        logger.warning(f"Erreur vérification mise à jour SoundStash: {e}")
        return {
            "status": "error",
            "error": str(e),
            "current_version": local_version,
            "update_available": False
        }


_ALLOWED_UPDATE_HOSTS = {
    "github.com",
    "www.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
}


def _is_allowed_update_url(raw_url: str) -> bool:
    try:
        parsed = urlparse((raw_url or "").strip())
        return parsed.scheme == "https" and (parsed.hostname or "").lower() in _ALLOWED_UPDATE_HOSTS
    except Exception:
        return False


async def start_download_update(
    download_url: str,
    asset_name: str,
    version: str,
    expected_sha256: Optional[str] = None
) -> Dict[str, Any]:
    """Télécharge le fichier d'installation en tâche de fond (.part + remplacement atomique)."""
    global _update_progress, _update_download_task

    if not _is_allowed_update_url(download_url):
        return {"status": "error", "error": "URL de téléchargement invalide (HTTPS GitHub requis)."}

    normalized_hash = _normalize_sha256(expected_sha256)
    if expected_sha256 and not normalized_hash:
        return {"status": "error", "error": "Empreinte SHA-256 attendue invalide."}

    async with _download_lock:
        if _update_progress["status"] == "downloading":
            return {"status": "already_downloading", "progress": dict(_update_progress)}

        updates_dir = get_updates_dir().resolve()
        updates_dir.mkdir(parents=True, exist_ok=True)
        safe_asset = Path(asset_name).name if asset_name else ""
        if not safe_asset or safe_asset in {".", ".."} or not safe_asset.lower().endswith(".exe"):
            safe_ver = re.sub(r'[^A-Za-z0-9._-]', '', Path(version or 'latest').name) or 'latest'
            safe_asset = f"SoundStash-Setup-{safe_ver}.exe"
        target_file = (updates_dir / safe_asset).resolve()
        try:
            target_file.relative_to(updates_dir)
        except ValueError:
            return {"status": "error", "error": "Chemin d'installation hors du dossier de mises à jour."}

        part_file = target_file.with_name(f"{target_file.name}.part")

        _update_progress = {
            "status": "downloading",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "percent": 0.0,
            "percentage": 0.0,
            "installer_path": str(target_file),
            "version": version,
            "error": ""
        }

        def _cleanup_part() -> None:
            try:
                if part_file.exists():
                    part_file.unlink()
            except OSError as cleanup_err:
                logger.warning(f"Impossible de supprimer le fichier temporaire {part_file}: {cleanup_err}")

        async def _download_worker():
            try:
                _cleanup_part()
                headers = {"User-Agent": f"SoundStash/{get_current_app_version()}"}
                timeout = httpx.Timeout(180.0, connect=10.0, read=30.0)
                hasher = hashlib.sha256() if normalized_hash else None
                downloaded = 0
                total = 0

                async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                    async with client.stream("GET", download_url.strip(), headers=headers) as resp:
                        if _is_github_rate_limited(resp):
                            raise RuntimeError(_format_rate_limit_error(resp))
                        if resp.status_code != 200:
                            raise RuntimeError(f"HTTP {resp.status_code} lors du téléchargement de l'exécutable")

                        try:
                            total = max(0, int(resp.headers.get("content-length", 0)))
                        except (TypeError, ValueError):
                            total = 0
                        _update_progress["total_bytes"] = total

                        with open(part_file, "wb") as f:
                            async for chunk in resp.aiter_bytes(chunk_size=65536):
                                if not chunk:
                                    continue
                                f.write(chunk)
                                if hasher is not None:
                                    hasher.update(chunk)
                                downloaded += len(chunk)
                                _update_progress["downloaded_bytes"] = downloaded
                                if total > 0:
                                    p = round((downloaded / total) * 100, 1)
                                    _update_progress["percent"] = p
                                    _update_progress["percentage"] = p
                            f.flush()
                            os.fsync(f.fileno())

                if downloaded <= 0:
                    raise RuntimeError("Le fichier téléchargé est vide (0 octet).")
                if total > 0 and downloaded != total:
                    raise RuntimeError(
                        f"Téléchargement incomplet ({downloaded}/{total} octets)."
                    )
                if hasher is not None and hasher.hexdigest().lower() != normalized_hash:
                    raise RuntimeError("Vérification d'intégrité SHA-256 échouée.")

                _atomic_replace(part_file, target_file)
                _update_progress["status"] = "completed"
                _update_progress["percent"] = 100.0
                _update_progress["percentage"] = 100.0
                logger.info(f"Téléchargement mise à jour réussi : {target_file}")
            except asyncio.CancelledError:
                _cleanup_part()
                _update_progress["status"] = "error"
                _update_progress["error"] = "Téléchargement annulé."
                raise
            except httpx.TimeoutException as e:
                _cleanup_part()
                logger.error(f"Timeout téléchargement mise à jour : {e}")
                _update_progress["status"] = "error"
                _update_progress["error"] = "Délai réseau dépassé lors du téléchargement."
            except httpx.RequestError as e:
                _cleanup_part()
                logger.error(f"Erreur réseau téléchargement mise à jour : {e}")
                _update_progress["status"] = "error"
                _update_progress["error"] = f"Erreur réseau : {e}"
            except Exception as e:
                _cleanup_part()
                logger.error(f"Erreur téléchargement mise à jour : {e}")
                _update_progress["status"] = "error"
                _update_progress["error"] = str(e)
            finally:
                _cleanup_part()

        _update_download_task = asyncio.create_task(_download_worker())
        return {"status": "started", "progress": dict(_update_progress)}


def get_download_progress() -> Dict[str, Any]:
    return dict(_update_progress)


def launch_installer(installer_path: Optional[str] = None) -> Dict[str, Any]:
    """Exécute l'installeur téléchargé et prépare l'arrêt propre de SoundStash."""
    path_to_run = installer_path or _update_progress.get("installer_path")
    if not path_to_run:
        return {"success": False, "status": "error", "error": "Fichier d'installation introuvable sur le disque"}
    try:
        updates_dir = get_updates_dir().resolve()
        resolved_target = Path(path_to_run).resolve()
        resolved_target.relative_to(updates_dir)
        if resolved_target.suffix.lower() != ".exe" or not resolved_target.is_file():
            return {"success": False, "status": "error", "error": "Chemin d'installation non autorisé"}
        if resolved_target.stat().st_size <= 0:
            return {"success": False, "status": "error", "error": "Fichier d'installation vide ou corrompu"}
    except ValueError:
        return {"success": False, "status": "error", "error": "Chemin d'installation hors du dossier de mises à jour"}
    except OSError as e:
        return {"success": False, "status": "error", "error": str(e)}

    # Protection anti-corruption : refuser le lancement de l'installeur si un téléchargement est en cours
    from backend.downloader import download_manager
    if download_manager.is_downloading or (download_manager.queue and len(download_manager.queue) > 0):
        return {
            "success": False,
            "status": "downloading_active",
            "error": "Un téléchargement de contenu musical est actuellement en cours. Veuillez patienter qu'il se termine avant de lancer la mise à jour."
        }

    try:
        if sys.platform == "win32":
            os.startfile(str(resolved_target))
        else:
            subprocess.Popen([str(resolved_target)], close_fds=True)
        return {"success": True, "status": "success", "message": "Installeur lancé avec succès"}
    except Exception as e:
        logger.error(f"Erreur lancement installeur {resolved_target}: {e}")
        return {"success": False, "status": "error", "error": str(e)}

def open_release_in_browser(url: Optional[str] = None) -> Dict[str, Any]:
    """Ouvre l'URL de la release GitHub dans le navigateur Web de l'utilisateur."""
    target_url = url or GITHUB_RELEASES_URL
    if not _is_allowed_update_url(target_url):
        return {"status": "error", "error": "URL de release non autorisée (HTTPS GitHub requis)."}
    try:
        webbrowser.open(target_url)
        return {"status": "success", "url": target_url}
    except Exception as e:
        logger.error(f"Erreur ouverture navigateur pour {target_url}: {e}")
        return {"status": "error", "error": str(e)}
