import asyncio
import re
import sys
from pathlib import Path

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.responses import Response

from backend.config import APP_VERSION, FRONTEND_DIR, cleanup_guest_exports_dir, config
from backend.db import close_all_connections as close_sqlite_connections
from backend.deps import sync_portable_storage_managers
from backend.downloader import cleanup_orphan_staging_dirs, download_manager, set_download_lock_state
from backend.exporter import export_manager
from backend.cover_restorer import cancel_restoration
from backend.library_indexer import library_indexer
from backend.library_sync import heal_album_covers, library_watcher
from backend.logger import get_logger
from backend.loudness_analyzer import loudness_analyzer
from backend.remote_control import remote_control_service
from backend.radio_manager import init_stations_cache_worker, radio_manager
from backend.cd_ripper_pkg.service import cd_ripper_manager
from backend.routers import (
    cd_rip_router,
    doctor_backup_router,
    exporter_router,
    library_collection_router,
    playlists_stats_router,
    radio_router,
    remote_router,
    search_download_router,
    streaming_covers_router,
    system_router,
    videos_router,
    workshop_albums_router,
)
from backend.routers.streaming_covers_router import close_stream_http_client
from backend.tool_updater import background_startup_check
from backend.ytm_client import close_ytm_http_client
from backend.ws_manager import (
    dispatch_library_updated,
    dispatch_sync_notification,
    set_main_loop,
    silence_winerror_10054,
    ws_manager,
)

logger = get_logger(__name__)

app = FastAPI(title="SoundStash API", version=APP_VERSION)


async def _delayed_loudness_auto_resume(delay_seconds: float = 3.0) -> bool:
    """Reprend l'analyse ReplayGain / LUFS après un court délai si interrompue par un arrêt."""
    try:
        if delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        if getattr(config, "audio_lufs_scan_resume", False) and getattr(config, "audio_lufs_enabled", False):
            logger.info("Reprise automatique de l'analyse ReplayGain / LUFS en arrière-plan...")
            loudness_analyzer.start_scan()
            return True
        return False
    except asyncio.CancelledError:
        return False
    except Exception as e:
        logger.debug(f"Erreur reprise automatique analyse LUFS au démarrage : {e}")
        return False


@app.on_event("startup")
async def app_startup_sync_watcher():
    loop = asyncio.get_running_loop()
    set_main_loop(loop)
    sync_portable_storage_managers(config)
    if sys.platform.startswith("win"):
        try:
            loop.set_exception_handler(silence_winerror_10054)
            logger.info("Gestionnaire d'exceptions asyncio Windows (anti-WinError 10054 veille) activé.")
        except Exception as e:
            logger.debug(f"Impossible d'activer silence_winerror_10054: {e}")
    try:
        purged_staging = await asyncio.to_thread(cleanup_orphan_staging_dirs)
        if purged_staging > 0:
            logger.info(f"Nettoyage au démarrage : {purged_staging} dossier(s) de staging orphelin(s) purgé(s).")
    except Exception as e:
        logger.debug(f"Erreur nettoyage staging au démarrage: {e}")
    try:
        await asyncio.to_thread(cleanup_guest_exports_dir)
    except Exception as e:
        logger.debug(f"Erreur nettoyage temp_guest_exports au démarrage: {e}")
    if not library_watcher.is_alive():
        library_watcher.start()
    if getattr(config, "auto_update_yt_dlp", True):
        asyncio.create_task(background_startup_check())
    asyncio.create_task(asyncio.to_thread(library_indexer.ensure_tracks_indexed))

    async def _startup_cover_healing():
        try:
            lib_dir = config.library_dir
            if lib_dir and Path(lib_dir).is_dir():
                logger.info("Vérification d'auto-normalisation 1:1 des jaquettes au démarrage...")
                healed = await asyncio.to_thread(heal_album_covers, Path(lib_dir), dispatch_sync_notification)
                if healed > 0:
                    logger.info(f"Auto-normalisation terminée au démarrage : {healed} jaquette(s) convertie(s) en 1:1.")
                    dispatch_sync_notification("green", f"{healed} jaquette(s) normalisée(s) en 1:1 plein carré (anti-pillarbox)", str(lib_dir))
                    dispatch_library_updated()
        except Exception as e:
            logger.debug(f"Erreur vérification jaquettes au démarrage: {e}")

    asyncio.create_task(_startup_cover_healing())
    user_radio_countries = getattr(config, "radio_country_codes", ["FR", "BE", "CH", "CA", "GB", "US"])
    init_stations_cache_worker(user_radio_countries)
    if getattr(config, "remote_enabled", False):
        try:
            remote_control_service.start(port=getattr(config, "remote_port", 8766))
        except Exception as e:
            logger.warning(f"Impossible de démarrer la télécommande LAN au démarrage : {e}")
    asyncio.create_task(_delayed_loudness_auto_resume(delay_seconds=3.0))


@app.on_event("shutdown")
async def app_shutdown_sync_watcher():
    library_watcher.stop()
    try:
        radio_manager.stream_manager.stop()
    except Exception:
        pass
    try:
        await close_ytm_http_client()
    except Exception:
        pass
    try:
        await close_stream_http_client()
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
    try:
        export_manager.cancel_export()
    except Exception:
        pass
    try:
        cd_ripper_manager.stop(timeout=1.5)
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
        set_download_lock_state(False, force=True)
    except Exception:
        pass
    try:
        close_sqlite_connections()
    except Exception:
        pass
    try:
        cleanup_guest_exports_dir(fast=True)
    except Exception:
        pass


_HTML_INCLUDE_RE = re.compile(
    r"^[ \t]*<!--\s*@include\s+partials/([a-zA-Z0-9_]+(?:/[a-zA-Z0-9_]+)*\.html)\s*-->[ \t]*$",
    re.MULTILINE,
)


def render_index_html(frontend_dir: Path) -> str:
    index_path = frontend_dir / "index.html"
    content = index_path.read_text(encoding="utf-8")
    partials_root = (frontend_dir / "partials").resolve()

    def _replace_include(match: re.Match) -> str:
        rel_name = match.group(1)
        part_path = (partials_root / rel_name).resolve()
        if not part_path.is_relative_to(partials_root) or not part_path.is_file():
            logger.error(f"Fragment HTML introuvable ou non autorisé : partials/{rel_name}")
            return ""
        part_text = part_path.read_text(encoding="utf-8")
        return part_text[:-1] if part_text.endswith("\n") else part_text

    return _HTML_INCLUDE_RE.sub(_replace_include, content)


@app.get("/")
async def get_index():
    index_path = FRONTEND_DIR / "index.html"
    if index_path.exists():
        content = render_index_html(FRONTEND_DIR)
        return HTMLResponse(content=content, headers={"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache", "Expires": "0"})
    return HTMLResponse("<h1>SoundStash Frontend introuvable</h1>", status_code=404)


@app.get("/favicon.ico")
async def get_favicon():
    fav_p = FRONTEND_DIR / "favicon.svg"
    if fav_p.exists():
        return FileResponse(str(fav_p), media_type="image/svg+xml")
    return Response(status_code=204)


@app.get("/.well-known/appspecific/com.chrome.devtools.json")
async def get_chrome_devtools():
    return {}


# Montage des routeurs métier par domaine
app.include_router(system_router.router)
app.include_router(search_download_router.router)
app.include_router(streaming_covers_router.router)
app.include_router(workshop_albums_router.router)
app.include_router(library_collection_router.router)
app.include_router(videos_router.router)
app.include_router(playlists_stats_router.router)
app.include_router(radio_router.router)
app.include_router(remote_router.router)
app.include_router(exporter_router.router)
app.include_router(doctor_backup_router.router)
app.include_router(cd_rip_router.router)


@app.websocket("/ws/logs")
async def websocket_logs_endpoint(websocket: WebSocket):
    await ws_manager.connect(websocket)
    try:
        q_state = download_manager.get_queue_state()
        await websocket.send_json({
            "type": "queue_update",
            "queue": q_state.get("queue", []),
            "current": q_state.get("current", None),
            "is_downloading": q_state.get("is_downloading", False)
        })
        while True:
            await websocket.receive_text()
    except (WebSocketDisconnect, ConnectionResetError, BrokenPipeError):
        ws_manager.disconnect(websocket)
    except Exception:
        ws_manager.disconnect(websocket)


class NoCacheStaticFiles(StaticFiles):
    def file_response(self, *args, **kwargs) -> Response:
        resp = super().file_response(*args, **kwargs)
        resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
        return resp


if FRONTEND_DIR.exists():
    app.mount("/static", NoCacheStaticFiles(directory=str(FRONTEND_DIR)), name="static")
