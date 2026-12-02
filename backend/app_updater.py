"""
Module de détection et mise à jour applicative de SoundStash via GitHub Releases.
Dépôt officiel : https://github.com/lehcimcramtrebor/SoundStash
"""

import os
import sys
import re
import json
import asyncio
import logging
import subprocess
import webbrowser
from pathlib import Path
from typing import Dict, Any, Optional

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

def parse_semver(ver_str: str) -> tuple:
    """Extrait un tuple de nombres (major, minor, patch) depuis une chaîne comme 'v3.2.0', 'v.3.2.6' ou '3.2.1-beta'."""
    clean = re.sub(r'^[vV\.\s]+', '', ver_str.strip())
    matches = re.findall(r'\d+', clean)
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
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            resp = await client.get(GITHUB_API_URL, headers=headers)
            if resp.status_code != 200:
                return {
                    "status": "error",
                    "error": f"GitHub API HTTP {resp.status_code}",
                    "current_version": local_version,
                    "update_available": False
                }
            data = resp.json()

        tag_name = data.get("tag_name", "").strip()
        clean_tag = re.sub(r'^[vV\.\s]+', '', tag_name)
        remote_semver = parse_semver(clean_tag)
        current_semver = parse_semver(local_version)

        update_available = (remote_semver > current_semver)

        # Recherche de l'asset d'installation Windows (.exe) en excluant les archives portables
        assets = data.get("assets", [])
        exe_assets = [
            a for a in assets
            if a.get("name", "").lower().endswith(".exe") and "portable" not in a.get("name", "").lower()
        ]
        installer_asset = None
        for a in exe_assets:
            name = a.get("name", "").lower()
            if "setup" in name or "installer" in name:
                installer_asset = a
                break
        if not installer_asset:
            for a in exe_assets:
                if "soundstash" in a.get("name", "").lower():
                    installer_asset = a
                    break
        if not installer_asset and exe_assets:
            installer_asset = exe_assets[0]

        return {
            "status": "success",
            "update_available": update_available,
            "current_version": local_version,
            "latest_version": clean_tag,
            "latest_tag": tag_name,
            "release_name": data.get("name") or f"SoundStash {tag_name}",
            "release_notes": data.get("body", ""),
            "html_url": data.get("html_url") or GITHUB_RELEASES_URL,
            "published_at": data.get("published_at", ""),
            "download_url": installer_asset.get("browser_download_url") if installer_asset else "",
            "asset_name": installer_asset.get("name") if installer_asset else "",
            "asset_size": installer_asset.get("size", 0) if installer_asset else 0,
            "has_installer": bool(installer_asset)
        }
    except Exception as e:
        logger.warning(f"Erreur vérification mise à jour SoundStash: {e}")
        return {
            "status": "error",
            "error": str(e),
            "current_version": local_version,
            "update_available": False
        }

async def start_download_update(download_url: str, asset_name: str, version: str) -> Dict[str, Any]:
    """Télécharge le fichier d'installation en tâche de fond avec suivi de progression."""
    global _update_progress, _update_download_task

    if not download_url or not download_url.strip().startswith("https://"):
        return {"status": "error", "error": "URL de téléchargement invalide (HTTPS requis)."}

    async with _download_lock:
        if _update_progress["status"] == "downloading":
            return {"status": "already_downloading", "progress": _update_progress}

        updates_dir = get_updates_dir()
        updates_dir.mkdir(parents=True, exist_ok=True)
        safe_asset = Path(asset_name).name if asset_name else ""
        if not safe_asset or safe_asset in {".", ".."} or not safe_asset.lower().endswith(".exe"):
            safe_asset = f"SoundStash-Setup-{Path(version or 'latest').name}.exe"
        target_file = updates_dir / safe_asset

        _update_progress = {
            "status": "downloading",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "percent": 0.0,
            "percentage": 0.0,
            "installer_path": str(target_file.resolve()),
            "version": version,
            "error": ""
        }

        async def _download_worker():
            try:
                headers = {"User-Agent": f"SoundStash/{CURRENT_APP_VERSION}"}
                async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
                    async with client.stream("GET", download_url.strip(), headers=headers) as resp:
                        if resp.status_code != 200:
                            raise Exception(f"HTTP {resp.status_code} lors du téléchargement de l'exécutable")

                        total = int(resp.headers.get("content-length", 0))
                        _update_progress["total_bytes"] = total
                        downloaded = 0

                        with open(target_file, "wb") as f:
                            async for chunk in resp.aiter_bytes(chunk_size=65536):
                                if not chunk:
                                    continue
                                f.write(chunk)
                                downloaded += len(chunk)
                                _update_progress["downloaded_bytes"] = downloaded
                                if total > 0:
                                    p = round((downloaded / total) * 100, 1)
                                    _update_progress["percent"] = p
                                    _update_progress["percentage"] = p

                _update_progress["status"] = "completed"
                _update_progress["percent"] = 100.0
                _update_progress["percentage"] = 100.0
                logger.info(f"Téléchargement mise à jour réussi : {target_file}")
            except Exception as e:
                logger.error(f"Erreur téléchargement mise à jour : {e}")
                _update_progress["status"] = "error"
                _update_progress["error"] = str(e)

        _update_download_task = asyncio.create_task(_download_worker())
        return {"status": "started", "progress": _update_progress}

def get_download_progress() -> Dict[str, Any]:
    return _update_progress

def launch_installer(installer_path: Optional[str] = None) -> Dict[str, Any]:
    """Exécute l'installeur téléchargé et prépare l'arrêt propre de SoundStash."""
    path_to_run = installer_path or _update_progress.get("installer_path")
    if not path_to_run or not os.path.isfile(path_to_run):
        return {"success": False, "status": "error", "error": "Fichier d'installation introuvable sur le disque"}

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
            # Détachement absolu de l'arbre de processus Windows via flags du noyau Win32
            DETACHED_PROCESS = 0x00000008
            CREATE_NEW_PROCESS_GROUP = 0x00000200
            subprocess.Popen(
                [path_to_run],
                creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
                close_fds=True
            )
        else:
            subprocess.Popen([path_to_run], close_fds=True)
        return {"success": True, "status": "success", "message": "Installeur lancé avec succès"}
    except Exception as e:
        logger.error(f"Erreur lancement installeur {path_to_run}: {e}")
        return {"success": False, "status": "error", "error": str(e)}

def open_release_in_browser(url: Optional[str] = None) -> Dict[str, Any]:
    """Ouvre l'URL de la release GitHub dans le navigateur Web de l'utilisateur."""
    target_url = url or GITHUB_RELEASES_URL
    try:
        webbrowser.open(target_url)
        return {"status": "success", "url": target_url}
    except Exception as e:
        logger.error(f"Erreur ouverture navigateur pour {target_url}: {e}")
        return {"status": "error", "error": str(e)}
