from fastapi import APIRouter, HTTPException, Request
import asyncio
import os
import sys
import threading
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from backend.config import config, AppConfig, YT_DLP_PATH, FFMPEG_PATH, KID3_CLI_PATH, TEMP_DOWNLOAD_DIR, DESKTOP_EXPORT_DIR, DOWNLOADS_EXPORT_DIR, MUSIC_EXPORT_DIR, PREVIEW_CACHE_DIR, DESKTOP_VIDEO_EXPORT_DIR, DOWNLOADS_VIDEO_EXPORT_DIR, VIDEOS_SYSTEM_EXPORT_DIR, COOKIES_FILE, COOKIES_STATUS_FILE, get_effective_cookies_file, get_effective_video_dir, get_portable_storage_dir, save_cached_cookies_verification, load_cached_cookies_verification, save_config, APP_VERSION
from backend.db import close_all_connections as close_sqlite_connections, get_db as get_sqlite_db
from backend.deps import _is_safe_audio_path, sync_portable_storage_managers
from backend.downloader import download_manager, set_download_lock_state
from backend.library_sync import library_watcher
from backend.loudness_analyzer import loudness_analyzer
from backend.lyrics_service import build_lyrics_track_key, get_track_lyrics, resolve_track_lyrics
from backend.remote_control import remote_control_service
from backend.tagger import open_in_explorer, safe_rmtree
from backend.logger import get_log_info, clear_log_file, get_logger
from backend.library_indexer import library_indexer
from backend.tool_updater import get_yt_dlp_status, update_yt_dlp
from backend.radio_manager import radio_manager
from backend.app_updater import check_app_update, start_download_update, get_download_progress, launch_installer, open_release_in_browser
from backend.exporter import export_manager
from backend.cover_restorer import get_restoration_status, cancel_restoration
from backend.ws_manager import dispatch_library_updated
from backend.schemas import BrowseFolderRequest, ConfirmActionRequest, CookieRefreshResultRequest, CookiesUploadRequest, DownloadAppUpdateRequest, InstallAppUpdateRequest, LoudnessScanRequest, LyricsOffsetRequest, OpenBrowserRequest, UpdateConfigRequest

logger = get_logger(__name__)
router = APIRouter()


@router.get("/api/config")
async def get_configuration():
    portable_dir = get_portable_storage_dir(config)
    return {
        "temp_download_dir": config.temp_download_dir,
        "export_dir": config.export_dir,
        "video_export_dir": config.video_export_dir,
        "video_library_dir": config.video_library_dir,
        "library_dir": config.library_dir,
        "portable_storage_active": portable_dir is not None,
        "portable_storage_dir": str(portable_dir) if portable_dir is not None else "",
        "smart_export": config.smart_export,
        "smart_export_conflict_policy": config.smart_export_conflict_policy,
        "default_format": config.default_format,
        "default_quality": config.default_quality,
        "default_video_quality": getattr(config, "default_video_quality", "1080p"),
        "auto_sync_videos": getattr(config, "auto_sync_videos", True),
        "auto_retag": config.auto_retag,
        "naming_pattern": config.naming_pattern,
        "delete_temp_after_export": config.delete_temp_after_export,
        "quick_paths": {
            "desktop": str(DESKTOP_EXPORT_DIR.resolve()),
            "downloads": str(DOWNLOADS_EXPORT_DIR.resolve()),
            "music": str(MUSIC_EXPORT_DIR.resolve()),
            "video_desktop": str(DESKTOP_VIDEO_EXPORT_DIR.resolve()),
            "video_downloads": str(DOWNLOADS_VIDEO_EXPORT_DIR.resolve()),
            "video_system": str(VIDEOS_SYSTEM_EXPORT_DIR.resolve())
        },
        "tools": {
            "yt_dlp": YT_DLP_PATH,
            "ffmpeg": FFMPEG_PATH,
            "kid3_cli": KID3_CLI_PATH
        },
        "cooldown_album": config.cooldown_album,
        "cooldown_single": config.cooldown_single,
        "minimize_to_tray": getattr(config, "minimize_to_tray", False),
        "minimize_to_tray_on_close": config.minimize_to_tray_on_close,
        "minimize_to_tray_on_minimize": config.minimize_to_tray_on_minimize,
        "has_seen_tray_notice": config.has_seen_tray_notice,
        "auto_update_yt_dlp": getattr(config, "auto_update_yt_dlp", True),
        "auto_check_app_updates": getattr(config, "auto_check_app_updates", True),
        "cookies_file": getattr(config, "cookies_file", None),
        "has_cookies": bool(get_effective_cookies_file()),
        "max_audio_quality_when_signed": getattr(config, "max_audio_quality_when_signed", True),
        "start_in_fullscreen": getattr(config, "start_in_fullscreen", True),
        "audio_fader_enabled": getattr(config, "audio_fader_enabled", True),
        "audio_fader_duration": getattr(config, "audio_fader_duration", 0.5),
        "audio_lufs_enabled": getattr(config, "audio_lufs_enabled", False),
        "audio_lufs_target": getattr(config, "audio_lufs_target", -14.0),
        "audio_gapless_enabled": getattr(config, "audio_gapless_enabled", True),
        "remote_enabled": getattr(config, "remote_enabled", False),
        "remote_port": getattr(config, "remote_port", 8766),
        "language": getattr(config, "language", "auto"),
        "show_startup_guide": getattr(config, "show_startup_guide", True),
        "radio_country_codes": getattr(config, "radio_country_codes", ["FR", "BE", "CH", "CA", "GB", "US"]),
        "local_mix_default_profile": getattr(config, "local_mix_default_profile", "balanced"),
        "local_mix_prefetch_threshold": getattr(config, "local_mix_prefetch_threshold", 3),
        "local_mix_same_decade_only": getattr(config, "local_mix_same_decade_only", False),
        "local_mix_allow_same_album": getattr(config, "local_mix_allow_same_album", False),
        "lyrics_enabled": getattr(config, "lyrics_enabled", True),
        "lyrics_ambient_enabled": getattr(config, "lyrics_ambient_enabled", True),
        "lyrics_online_enabled": getattr(config, "lyrics_online_enabled", True),
        "lyrics_font_size": getattr(config, "lyrics_font_size", "medium"),
        "app_version": APP_VERSION
    }


@router.post("/api/config")
async def update_configuration(req: UpdateConfigRequest):
    prev_library_dir = config.library_dir
    prev_video_dir = get_effective_video_dir(config)

    if req.export_dir is not None and req.export_dir.strip():
        config.export_dir = req.export_dir.strip()
    if req.video_export_dir is not None and req.video_export_dir.strip():
        config.video_export_dir = req.video_export_dir.strip()
    if "video_library_dir" in req.model_fields_set:
        config.video_library_dir = req.video_library_dir.strip() if (req.video_library_dir and req.video_library_dir.strip()) else None
    if "library_dir" in req.model_fields_set:
        config.library_dir = req.library_dir.strip() if (req.library_dir and req.library_dir.strip()) else None
    if req.default_video_quality is not None and req.default_video_quality.strip():
        config.default_video_quality = req.default_video_quality.strip()
    if req.auto_sync_videos is not None:
        config.auto_sync_videos = req.auto_sync_videos
    if req.smart_export is not None:
        config.smart_export = req.smart_export
    if req.smart_export_conflict_policy is not None:
        config.smart_export_conflict_policy = req.smart_export_conflict_policy
    if req.naming_pattern is not None:
        config.naming_pattern = req.naming_pattern
    if req.delete_temp_after_export is not None:
        config.delete_temp_after_export = req.delete_temp_after_export
    if req.cooldown_album is not None:
        config.cooldown_album = max(0, req.cooldown_album)
    if req.cooldown_single is not None:
        config.cooldown_single = max(0, req.cooldown_single)
    if req.minimize_to_tray is not None:
        config.minimize_to_tray = bool(req.minimize_to_tray)
    if req.minimize_to_tray_on_close is not None:
        config.minimize_to_tray_on_close = req.minimize_to_tray_on_close
    if req.minimize_to_tray_on_minimize is not None:
        config.minimize_to_tray_on_minimize = req.minimize_to_tray_on_minimize
    if req.has_seen_tray_notice is not None:
        config.has_seen_tray_notice = req.has_seen_tray_notice
    if req.auto_update_yt_dlp is not None:
        config.auto_update_yt_dlp = req.auto_update_yt_dlp
    if req.auto_check_app_updates is not None:
        config.auto_check_app_updates = req.auto_check_app_updates
    if "cookies_file" in req.model_fields_set:
        config.cookies_file = req.cookies_file.strip() if (req.cookies_file and req.cookies_file.strip()) else None
    if req.max_audio_quality_when_signed is not None:
        config.max_audio_quality_when_signed = req.max_audio_quality_when_signed
    if req.start_in_fullscreen is not None:
        config.start_in_fullscreen = req.start_in_fullscreen
    if req.audio_fader_enabled is not None:
        config.audio_fader_enabled = req.audio_fader_enabled
    if req.audio_fader_duration is not None:
        config.audio_fader_duration = max(0.0, min(10.0, float(req.audio_fader_duration)))
    if req.audio_lufs_enabled is not None:
        config.audio_lufs_enabled = bool(req.audio_lufs_enabled)
        if not config.audio_lufs_enabled:
            loudness_analyzer.stop(wait=False, clear_resume=True)
    if req.audio_lufs_target is not None:
        try:
            t_val = float(req.audio_lufs_target)
            if t_val in (-14.0, -16.0, -18.0) or (-24.0 <= t_val <= -8.0):
                config.audio_lufs_target = round(t_val, 1)
        except (ValueError, TypeError):
            pass
    if req.audio_gapless_enabled is not None:
        config.audio_gapless_enabled = bool(req.audio_gapless_enabled)
    if req.remote_enabled is not None:
        config.remote_enabled = bool(req.remote_enabled)
    if req.remote_port is not None:
        try:
            rp = int(req.remote_port)
            if 1024 <= rp <= 65535:
                config.remote_port = rp
        except (ValueError, TypeError):
            pass
    if req.language is not None and req.language.strip().lower() in ("auto", "fr", "en"):
        config.language = req.language.strip().lower()
    if req.show_startup_guide is not None:
        config.show_startup_guide = bool(req.show_startup_guide)
    if req.radio_country_codes is not None:
        config.radio_country_codes = [c.strip().upper() for c in req.radio_country_codes if c and c.strip()]
    if req.local_mix_default_profile is not None and req.local_mix_default_profile.strip().lower() in ("faithful", "balanced", "rediscovery"):
        config.local_mix_default_profile = req.local_mix_default_profile.strip().lower()
    if req.local_mix_prefetch_threshold is not None:
        config.local_mix_prefetch_threshold = max(1, min(5, int(req.local_mix_prefetch_threshold)))
    if req.local_mix_same_decade_only is not None:
        config.local_mix_same_decade_only = req.local_mix_same_decade_only
    if req.local_mix_allow_same_album is not None:
        config.local_mix_allow_same_album = req.local_mix_allow_same_album
    if req.lyrics_enabled is not None:
        config.lyrics_enabled = bool(req.lyrics_enabled)
    if req.lyrics_ambient_enabled is not None:
        config.lyrics_ambient_enabled = bool(req.lyrics_ambient_enabled)
    if req.lyrics_online_enabled is not None:
        config.lyrics_online_enabled = bool(req.lyrics_online_enabled)
    if req.lyrics_font_size is not None and req.lyrics_font_size.strip().lower() in ("small", "medium", "large"):
        config.lyrics_font_size = req.lyrics_font_size.strip().lower()
    save_config(config)
    if config.library_dir != prev_library_dir or get_effective_video_dir(config) != prev_video_dir:
        sync_portable_storage_managers(config)
    portable_dir = get_portable_storage_dir(config)
    return {
        "success": True,
        "config": config.dict(),
        "portable_storage_active": portable_dir is not None,
        "portable_storage_dir": str(portable_dir) if portable_dir is not None else "",
    }


@router.get("/api/cookies/status")
async def get_cookies_status_endpoint(check: bool = False):
    """Vérifie l'état et la validité du fichier de cookies de session YouTube."""
    target = get_effective_cookies_file()
    if not target or not target.is_file():
        return {
            "exists": False,
            "path": str(COOKIES_FILE),
            "size_bytes": 0,
            "formatted_size": "0 B",
            "modified_at": None,
            "has_youtube_auth": False,
            "is_expired": False,
            "verified_status": "no_cookies",
            "verification": {"status": "no_cookies", "valid": False, "message": "Aucun fichier cookies configuré (Mode anonyme)."}
        }

    try:
        stat = target.stat()
        size_bytes = stat.st_size
        modified_at = datetime.fromtimestamp(stat.st_mtime).strftime("%d/%m/%Y %H:%M")

        has_yt = False
        with open(target, "r", encoding="utf-8", errors="ignore") as f:
            sample = f.read(8192)
            has_yt = (".youtube.com" in sample or "youtube" in sample.lower() or ".google.com" in sample)

        def _fmt_size(b: int) -> str:
            if b < 1024: return f"{b} o"
            if b < 1024 * 1024: return f"{b / 1024:.1f} Ko"
            return f"{b / (1024 * 1024):.1f} Mo"

        cached = load_cached_cookies_verification()
        is_cache_current = (
            cached.get("mtime") == stat.st_mtime and
            cached.get("size") == size_bytes and
            cached.get("status") is not None
        )

        if check or not is_cache_current:
            loop = asyncio.get_event_loop()
            cached = await loop.run_in_executor(None, check_youtube_session_validity, target)

        is_expired = (cached.get("status") == "expired")

        return {
            "exists": True,
            "path": str(target),
            "filename": target.name,
            "size_bytes": size_bytes,
            "formatted_size": _fmt_size(size_bytes),
            "modified_at": modified_at,
            "has_youtube_auth": has_yt,
            "is_expired": is_expired,
            "verified_status": cached.get("status"),
            "verification": cached
        }
    except Exception as e:
        logger.warning(f"Erreur inspection cookies {target}: {e}")
        return {
            "exists": True,
            "path": str(target),
            "error": str(e),
            "has_youtube_auth": False,
            "is_expired": False,
            "verified_status": "unknown",
            "verification": {"status": "error", "valid": None, "message": str(e)}
        }


def check_youtube_session_validity(cookies_path: Path) -> dict:
    """Vérifie en direct auprès des serveurs YouTube si les cookies sont acceptés ou révoqués."""
    import urllib.request
    import http.cookiejar
    if not cookies_path or not cookies_path.is_file() or cookies_path.stat().st_size == 0:
        res = {"status": "no_cookies", "valid": False, "message": "Aucun fichier cookies configuré (Mode anonyme)."}
        return res
    try:
        cj = http.cookiejar.MozillaCookieJar(str(cookies_path))
        cj.load(ignore_discard=True, ignore_expires=True)
        has_auth_cookies = any(c.name in {"SID", "HSID", "SSID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO"} for c in cj)
        
        req = urllib.request.Request(
            "https://www.youtube.com",
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                "Accept-Language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7"
            }
        )
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        resp = opener.open(req, timeout=7)
        html = resp.read().decode("utf-8", errors="ignore")
        
        q = '"'
        if f'{q}LOGGED_IN{q}:true' in html or f'{q}LOGGED_IN{q}: true' in html:
            res = {"status": "valid", "valid": True, "message": "Session YouTube active et connectée."}
        elif f'{q}LOGGED_IN{q}:false' in html or f'{q}LOGGED_IN{q}: false' in html:
            if has_auth_cookies:
                res = {
                    "status": "expired",
                    "valid": False,
                    "message": "Session expirée ou révoquée par Google (mot de passe modifié ou cookies expirés)."
                }
            else:
                res = {
                    "status": "anonymous",
                    "valid": False,
                    "message": "Le fichier cookies ne contient aucune session connectée."
                }
        else:
            res = {"status": "unknown", "valid": None, "message": "Réponse YouTube indéterminée."}
    except Exception as e:
        logger.warning(f"Vérification session cookies YouTube échouée: {e}")
        res = {"status": "error", "valid": None, "message": f"Erreur de communication avec YouTube: {e}"}

    # Sauvegarde dans le cache local
    try:
        mtime = cookies_path.stat().st_mtime if (cookies_path and cookies_path.is_file()) else 0
        size = cookies_path.stat().st_size if (cookies_path and cookies_path.is_file()) else 0
        save_cached_cookies_verification({
            "status": res.get("status"),
            "valid": res.get("valid"),
            "message": res.get("message"),
            "checked_at": datetime.now().strftime("%d/%m/%Y %H:%M:%S"),
            "mtime": mtime,
            "size": size
        })
    except Exception:
        pass

    return res


@router.get("/api/cookies/verify")
@router.post("/api/cookies/verify")
async def verify_cookies_session_endpoint():
    """Vérifie en direct auprès des serveurs YouTube si le cookie est accepté ou révoqué."""
    target = get_effective_cookies_file()
    if not target or not target.is_file() or target.stat().st_size == 0:
        return {"status": "no_cookies", "valid": False, "message": "Aucun fichier cookies configuré (Mode anonyme)."}
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(None, check_youtube_session_validity, target)
    return res


@router.post("/api/cookies/upload")
async def upload_cookies_endpoint(req: CookiesUploadRequest):
    """Importe ou enregistre le fichier de cookies."""
    try:
        text_content = ""
        if req.file_path and os.path.isfile(req.file_path):
            with open(req.file_path, "r", encoding="utf-8", errors="ignore") as f:
                text_content = f.read()
        elif req.content:
            text_content = req.content

        if not text_content or not text_content.strip():
            raise HTTPException(status_code=400, detail="Contenu de cookies vide.")

        if "<!doctype html" in text_content.lower() or "<html" in text_content.lower():
            raise HTTPException(status_code=400, detail="Le fichier fourni semble être une page web HTML, pas un fichier cookies.txt valide.")

        COOKIES_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(COOKIES_FILE, "w", encoding="utf-8") as f:
            f.write(text_content.strip() + "\n")

        config.cookies_file = str(COOKIES_FILE)
        save_config(config)

        # Vérification immédiate du nouveau fichier téléversé
        verify_res = check_youtube_session_validity(COOKIES_FILE)

        if verify_res.get("status") == "valid":
            try:
                download_manager.notify_cookie_refresh_result(True, "uploaded")
            except Exception:
                pass

        logger.info(f"Fichier cookies.txt enregistré avec succès dans {COOKIES_FILE} ({len(text_content)} car.) - Statut: {verify_res.get('status')}")
        return {
            "success": True,
            "message": "Fichier cookies.txt importé et configuré avec succès !",
            "path": str(COOKIES_FILE),
            "verification": verify_res
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Erreur enregistrement cookies : {e}")
        raise HTTPException(status_code=500, detail=f"Erreur enregistrement cookies : {e}")


@router.post("/api/cookies/refresh-result")
async def cookie_refresh_result_endpoint(req: CookieRefreshResultRequest):
    """Notifie le gestionnaire de téléchargement du résultat d'un rafraîchissement automatique Electron."""
    download_manager.notify_cookie_refresh_result(req.refreshed, req.reason or "")
    return {"success": True, "refreshed": bool(req.refreshed)}


@router.delete("/api/cookies")
async def delete_cookies_endpoint():
    """Supprime le fichier cookies.txt pour repasser en mode anonyme."""
    deleted = False
    if COOKIES_FILE.exists():
        try:
            COOKIES_FILE.unlink()
            deleted = True
        except Exception as e:
            logger.warning(f"Impossible de supprimer {COOKIES_FILE}: {e}")

    if COOKIES_STATUS_FILE.is_file():
        try:
            COOKIES_STATUS_FILE.unlink()
        except Exception:
            pass

    if config.cookies_file:
        config.cookies_file = None
        save_config(config)

    logger.info("Cookies révoqués / supprimés. Mode anonyme actif.")
    return {"success": True, "deleted": deleted, "message": "Cookies supprimés avec succès. Mode anonyme réactivé."}


@router.post("/api/cookies/open-folder")
async def open_cookies_folder_endpoint():
    """Ouvre le dossier contenant le fichier cookies dans l'explorateur Windows."""
    folder = COOKIES_FILE.parent
    if not folder.exists():
        folder.mkdir(parents=True, exist_ok=True)
    try:
        if sys.platform == "win32":
            os.startfile(str(folder))
        else:
            import subprocess
            subprocess.Popen(["xdg-open", str(folder)])
        return {"success": True, "path": str(folder)}
    except Exception as e:
        return {"success": False, "error": str(e)}


@router.get("/api/tools/yt-dlp/status")
async def get_yt_dlp_status_endpoint():
    """Retourne l'état, version et timestamp de la dernière vérification de yt-dlp."""
    return get_yt_dlp_status()


@router.post("/api/tools/yt-dlp/update")
async def update_yt_dlp_endpoint():
    """Déclenche la mise à jour manuelle immédiate de yt-dlp."""
    return await update_yt_dlp(force=True)


@router.get("/api/app/update/check")
async def check_app_update_endpoint():
    """Vérifie si une nouvelle release de SoundStash est disponible sur GitHub."""
    return await check_app_update()


@router.post("/api/app/update/download")
async def download_app_update_endpoint(req: DownloadAppUpdateRequest):
    """Télécharge l'exécutable de mise à jour en arrière-plan."""
    return await start_download_update(req.download_url, req.asset_name, req.version)


@router.get("/api/app/update/progress")
async def get_app_update_progress_endpoint():
    """Retourne la progression du téléchargement de la mise à jour."""
    return get_download_progress()


@router.post("/api/app/update/install")
async def install_app_update_endpoint(req: InstallAppUpdateRequest):
    """Lance l'exécutable d'installation téléchargé."""
    return launch_installer(req.installer_path)


@router.post("/api/app/update/open-browser")
async def open_browser_release_endpoint(req: OpenBrowserRequest):
    """Ouvre la page de release GitHub dans le navigateur par défaut."""
    return open_release_in_browser(req.url)


@router.post("/api/app/reset")
async def reset_application(req: ConfirmActionRequest):
    """Réinitialise la configuration aux valeurs d'usine, supprime les brouillons et vide le cache."""
    if req.confirm is not True:
        raise HTTPException(status_code=400, detail="Confirmation explicite requise.")
    try:
        default_cfg = AppConfig()
        for k, v in default_cfg.dict().items():
            setattr(config, k, v)
        save_config(config)
        sync_portable_storage_managers(config)

        deleted_drafts = 0
        draft_names = {".editor_draft.json", ".reconstitute_pending.json"}
        for t_root in {Path(TEMP_DOWNLOAD_DIR), Path(config.temp_download_dir)}:
            if t_root.exists():
                for draft_file in t_root.rglob("*.json"):
                    if draft_file.name in draft_names:
                        try:
                            draft_file.unlink()
                            deleted_drafts += 1
                        except Exception as e:
                            print(f"[Reset] Erreur suppression brouillon {draft_file}: {e}")

        if PREVIEW_CACHE_DIR.exists():
            try:
                safe_rmtree(PREVIEW_CACHE_DIR)
                PREVIEW_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            except Exception as e:
                print(f"[Reset] Erreur purge cache aperçu: {e}")

        try:
            library_indexer.albums = []
            library_indexer.invalidate_cache()
        except Exception:
            pass

        try:
            dispatch_library_updated()
        except Exception:
            pass

        return {
            "success": True,
            "message": "Application réinitialisée aux réglages d'usine avec succès.",
            "deleted_drafts": deleted_drafts,
            "config": config.dict()
        }
    except Exception as exc:
        print(f"[Reset] Erreur globale lors de la réinitialisation: {exc}")
        raise HTTPException(status_code=500, detail=str(exc))


folder_picker_executor = ThreadPoolExecutor(max_workers=1)


_folder_picker_lock = threading.Lock()


def _pick_folder_sync(initial_dir: str = "") -> str:
    # 1. Sous Windows : utiliser PowerShell avec FolderBrowserDialog modal au premier plan
    if os.name == "nt":
        try:
            ps_code = (
                "$ErrorActionPreference = 'SilentlyContinue'; "
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "$dlg.Description = 'Sélectionnez un dossier'; "
                "$dlg.ShowNewFolderButton = $true; "
            )
            if initial_dir and os.path.isdir(initial_dir):
                clean_init = initial_dir.replace("'", "''")
                ps_code += f"$dlg.SelectedPath = '{clean_init}'; "
            ps_code += "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dlg.SelectedPath) }"

            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps_code],
                capture_output=True,
                text=True,
                timeout=120
            )
            out = res.stdout.strip()
            if out and os.path.isdir(out):
                return str(Path(out).resolve())
            return ""
        except Exception as e:
            logger.warning(f"Erreur FolderBrowserDialog PowerShell: {e}")

    # 2. Repli Tkinter pour les autres environnements
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        selected = filedialog.askdirectory(
            initialdir=initial_dir if initial_dir and Path(initial_dir).exists() else None,
            title="Sélectionnez un dossier"
        )
        root.destroy()
        return str(Path(selected).resolve()) if selected else ""
    except Exception as e:
        logger.warning(f"Erreur tkinter filedialog: {e}")
        return ""


@router.post("/api/browse-folder")
async def browse_folder_endpoint(req: BrowseFolderRequest):
    loop = asyncio.get_event_loop()
    selected_path = await loop.run_in_executor(folder_picker_executor, _pick_folder_sync, req.initial_dir or "")
    return {"path": selected_path}


@router.get("/api/logs/info")
async def get_logs_information():
    """Retourne la taille du fichier de log et le nombre de fichiers rotatifs."""
    return get_log_info()


@router.post("/api/logs/clear")
async def clear_logs_endpoint(req: ConfirmActionRequest):
    """Vide le fichier de log principal et supprime les archives rotatives."""
    if req.confirm is not True:
        raise HTTPException(status_code=400, detail="Confirmation explicite requise.")
    freed = clear_log_file()
    logger.info(f"Journal des logs vidé par l'utilisateur ({freed} octets libérés)")
    return {"success": True, "freed_bytes": freed}


@router.post("/api/logs/open-folder")
async def open_logs_folder_endpoint():
    """Ouvre le dossier des journaux de logs dans l'explorateur de fichiers."""
    info = get_log_info()
    log_dir = Path(info.get("log_dir", ""))
    if log_dir.exists():
        open_in_explorer(str(log_dir))
        return {"success": True}
    return {"success": False, "error": "Dossier de logs introuvable"}


@router.get("/api/status")
@router.get("/api/system/busy-status")
async def get_system_busy_status():
    """Vérifie si des opérations critiques d'écriture de fichiers sont activement en cours."""
    from backend.library_sync import is_library_syncing
    from backend.video_sync import is_video_syncing
    from backend.library_migrator import is_migrating
    from backend.cd_ripper_pkg.service import cd_ripper_manager

    is_downloading = bool(download_manager.is_downloading or (download_manager.queue and len(download_manager.queue) > 0))
    is_cd_ripping = bool(cd_ripper_manager.is_ripping)
    is_lib_sync = bool(is_library_syncing())
    is_vid_sync = bool(is_video_syncing())
    is_migr = bool(is_migrating())
    is_exporting = bool(getattr(export_manager, "is_running", False))
    is_restoring_covers = bool(get_restoration_status().get("running"))

    is_busy = is_downloading or is_cd_ripping or is_lib_sync or is_vid_sync or is_migr or is_exporting or is_restoring_covers

    details = []
    if is_downloading:
        details.append("Téléchargement ou conversion en cours")
    if is_cd_ripping:
        details.append("Extraction CD en cours")
    if is_lib_sync:
        details.append("Synchronisation et organisation de la collection musicale")
    if is_vid_sync:
        details.append("Synchronisation et organisation de la vidéothèque")
    if is_migr:
        details.append("Migration et déplacement de fichiers")
    if is_exporting:
        details.append("Exportation de la collection en cours")
    if is_restoring_covers:
        details.append("Restauration des pochettes en cours")

    return {
        "busy": is_busy,
        "is_downloading": is_downloading,
        "is_cd_ripping": is_cd_ripping,
        "is_library_syncing": is_lib_sync,
        "is_video_syncing": is_vid_sync,
        "is_migrating": is_migr,
        "is_exporting": is_exporting,
        "is_restoring_covers": is_restoring_covers,
        "details": details,
        "message": " • ".join(details) if details else ""
    }


@router.post("/api/system/graceful-shutdown")
async def graceful_shutdown_endpoint():
    """
    Arrête proprement et en toute sécurité les synchronisations et téléchargements en cours
    à un point non critique (entre deux fichiers/albums) avant la fermeture de l'application.
    """
    from backend.library_sync import request_library_sync_stop, is_library_syncing
    from backend.video_sync import request_video_sync_stop, is_video_syncing
    from backend.library_migrator import request_migrator_stop, is_migrating
    from backend.cd_ripper_pkg.service import cd_ripper_manager

    logger.info("🛑 Arrêt propre (graceful shutdown) sollicité : interruption sécurisée en cours...")
    request_library_sync_stop()
    request_video_sync_stop()
    request_migrator_stop()
    try:
        cd_ripper_manager.stop(timeout=1.5)
    except Exception:
        pass
    try:
        export_manager.cancel_export()
    except Exception:
        pass
    try:
        cancel_restoration()
    except Exception:
        pass
    download_manager.cancel_all()
    try:
        set_download_lock_state(False, force=True)
    except Exception:
        pass
    try:
        radio_manager.stream_manager.stop()
    except Exception:
        pass
    try:
        loudness_analyzer.stop(wait=False)
    except Exception:
        pass
    try:
        remote_control_service.stop(timeout=2.0, reason="app_closed")
    except Exception:
        pass

    # Attente asynchrone sécurisée que les opérations actives terminent leur micro-opération unitaire (fichier en cours)
    start_time = time.time()
    while time.time() - start_time < 3.5:
        if not is_library_syncing() and not is_video_syncing() and not is_migrating() and not download_manager.is_downloading and not cd_ripper_manager.is_ripping:
            break
        await asyncio.sleep(0.1)

    still_busy = bool(is_library_syncing() or is_video_syncing() or is_migrating() or download_manager.is_downloading or cd_ripper_manager.is_ripping)
    try:
        from backend.config import cleanup_guest_exports_dir
        await asyncio.to_thread(cleanup_guest_exports_dir)
    except Exception:
        pass
    elapsed = time.time() - start_time
    logger.info(f"🛑 Arrêt propre terminé en {elapsed:.2f}s (opérations résiduelles: {still_busy})")
    return {
        "success": True,
        "ready_to_quit": True,
        "clean": not still_busy,
        "elapsed_seconds": round(elapsed, 2)
    }


@router.get("/api/audio/loudness/status")
async def get_audio_loudness_status():
    """Retourne l'état du worker d'analyse ReplayGain / LUFS et la progression SQLite."""
    return loudness_analyzer.get_status()


@router.post("/api/audio/loudness/scan")
async def start_audio_loudness_scan(req: LoudnessScanRequest = LoudnessScanRequest()):
    """Démarre ou reprend l'analyse ReplayGain / LUFS en tâche de fond."""
    return loudness_analyzer.start_scan(force=req.force, target_lufs=req.target_lufs)


@router.post("/api/audio/loudness/stop")
async def stop_audio_loudness_scan():
    """Arrête proprement le worker d'analyse ReplayGain / LUFS."""
    return await asyncio.to_thread(loudness_analyzer.stop, True, 2.0, clear_resume=True)


@router.get("/api/audio/loudness/track")
async def get_audio_loudness_track(path: str, analyze_if_missing: bool = False):
    """Retourne les valeurs LUFS et gain_db d'une piste depuis SQLite (avec analyse à la volée optionnelle)."""
    clean_path = (path or "").strip()
    if not clean_path:
        raise HTTPException(status_code=400, detail="Chemin audio manquant.")
    allow_analyze = False
    if analyze_if_missing:
        p = Path(clean_path)
        if not _is_safe_audio_path(p, include_video=False):
            raise HTTPException(status_code=403, detail="Chemin audio hors des dossiers autorisés.")
        allow_analyze = True
    return await asyncio.to_thread(
        loudness_analyzer.get_track_loudness_info,
        clean_path,
        allow_analyze,
        getattr(config, "audio_lufs_target", -14.0),
    )


@router.get("/api/audio/lyrics")
async def get_audio_lyrics_endpoint(
    path: str = "",
    artist: str = "",
    title: str = "",
    album: str = "",
    duration: float = 0.0,
    video_id: str = "",
    force_refresh: bool = False,
):
    """
    Résout les paroles d'une piste via la cascade :
    1. Cache local SQLite
    2. Sources locales (.lrc sidecar ou tags embarqués)
    3. LRCLIB en ligne asynchrone (si lyrics_online_enabled=True)
    """
    clean_path = (path or "").strip()
    clean_title = (title or "").strip()
    clean_vid = (video_id or "").strip()
    if not clean_path and not clean_title and not clean_vid:
        raise HTTPException(status_code=400, detail="Chemin audio ou métadonnées de piste manquants.")
    if clean_path:
        p = Path(clean_path)
        if not _is_safe_audio_path(p, include_video=False):
            raise HTTPException(status_code=403, detail="Chemin audio hors des dossiers autorisés.")
    online_enabled = bool(getattr(config, "lyrics_online_enabled", True))
    return await resolve_track_lyrics(
        path=clean_path,
        artist=(artist or "").strip(),
        title=clean_title,
        album=(album or "").strip(),
        duration=float(duration or 0.0),
        video_id=clean_vid,
        force_refresh=bool(force_refresh),
        online_enabled=online_enabled,
        db=get_sqlite_db(),
    )


@router.post("/api/audio/lyrics/offset")
async def set_audio_lyrics_offset_endpoint(req: LyricsOffsetRequest):
    """Enregistre l'offset individuel persistant (lyrics_offset_ms) d'un morceau (admin localhost)."""
    clean_path = (req.path or "").strip()
    if clean_path:
        p = Path(clean_path)
        if not _is_safe_audio_path(p, include_video=False):
            raise HTTPException(status_code=403, detail="Chemin audio hors des dossiers autorisés.")
    track_key = (req.track_key or "").strip()
    if not track_key and clean_path:
        track_key = build_lyrics_track_key(path=clean_path)
    if not track_key:
        raise HTTPException(status_code=400, detail="Identifiant de piste manquant.")
    db = get_sqlite_db()
    saved_offset = await asyncio.to_thread(db.set_track_lyrics_offset, track_key, int(req.offset_ms), clean_path)
    remote_control_service.update_current_lyrics_offset(track_key=track_key, offset_ms=saved_offset)
    return {"ok": True, "track_key": track_key, "offset_ms": saved_offset}


@router.get("/api/audio/lyrics/cache/stats")
async def get_audio_lyrics_cache_stats_endpoint():
    """Retourne les statistiques du cache local de paroles (admin localhost)."""
    db = get_sqlite_db()
    stats = await asyncio.to_thread(db.get_lyrics_cache_stats)
    return {"ok": True, **stats}


@router.post("/api/audio/lyrics/cache/clear")
async def clear_audio_lyrics_cache_endpoint():
    """Vide intégralement le cache local de paroles (admin localhost)."""
    db = get_sqlite_db()
    cleared = await asyncio.to_thread(db.clear_lyrics_cache)
    return {"ok": True, "cleared": int(cleared)}


@router.post("/api/audio/lyrics/offsets/reset")
async def reset_audio_lyrics_offsets_endpoint():
    """Réinitialise tous les décalages lyrics_offset_ms à 0 (admin localhost)."""
    db = get_sqlite_db()
    reset_count = await asyncio.to_thread(db.reset_all_lyrics_offsets)
    remote_control_service.update_current_lyrics_offset(track_key=None, offset_ms=0)
    return {"ok": True, "reset": int(reset_count)}


_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}


@router.post("/api/system/shutdown")
async def prepare_graceful_backend_shutdown(request: Request):
    """
    Prépare l'arrêt gracieux du backend local avant la fermeture d'Electron :
    stoppe les workers d'arrière-plan et exécute close_all_connections() (checkpoint WAL TRUNCATE).
    Strictement réservé à l'hôte loopback local (127.0.0.1 / ::1), jamais monté sur le serveur LAN.
    """
    client_host = (request.client.host if request.client else "") or ""
    norm_host = client_host.strip().lower()
    if norm_host.startswith("::ffff:"):
        norm_host = norm_host[7:]
    if norm_host not in _LOOPBACK_HOSTS:
        raise HTTPException(status_code=403, detail="Accès strictement réservé à l'hôte local (loopback).")

    try:
        library_watcher.stop(wait=False)
    except Exception:
        pass
    try:
        loudness_analyzer.stop(wait=False)
    except Exception:
        pass
    try:
        export_manager.cancel_export()
    except Exception:
        pass
    try:
        download_manager.cancel_all()
    except Exception:
        pass
    try:
        cancel_restoration()
    except Exception:
        pass
    try:
        set_download_lock_state(False)
    except Exception:
        pass
    # Checkpoint WAL SQLite TOUJOURS EN PREMIER pour respecter le budget d'arrêt Electron (<= 500 ms)
    try:
        await asyncio.to_thread(close_sqlite_connections)
    except Exception:
        pass
    try:
        from backend.cd_ripper_pkg.service import cd_ripper_manager
        cd_ripper_manager.stop(timeout=0.35)
    except Exception:
        pass
    try:
        set_download_lock_state(False, force=True)
    except Exception:
        pass
    try:
        radio_manager.stream_manager.stop()
    except Exception:
        pass
    try:
        remote_control_service.stop(timeout=0.25, reason="app_closed")
    except Exception:
        pass
    guest_exports_cleaned = False
    try:
        from backend.config import cleanup_guest_exports_dir
        guest_exports_cleaned = bool(cleanup_guest_exports_dir(fast=True))
    except Exception:
        pass

    return {"ok": True, "wal_checkpointed": True, "guest_exports_cleaned": guest_exports_cleaned}
