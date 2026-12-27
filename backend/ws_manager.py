import asyncio
import time
from typing import List, Optional

from fastapi import WebSocket

from backend.downloader import download_manager
from backend.exporter import export_manager
from backend.library_indexer import library_indexer
from backend.library_sync import (
    set_library_updated_callback,
    set_sync_event_callback,
    set_sync_status_callback,
    set_temp_updated_callback,
)
from backend.logger import get_logger
from backend.video_sync import set_video_status_callback, set_video_sync_callback

logger = get_logger(__name__)


# WebSocket Connection Manager
class ConnectionManager:
    def __init__(self):
        self.active_connections: List[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)

    async def broadcast(self, message: dict):
        for connection in list(self.active_connections):
            try:
                await connection.send_json(message)
            except Exception:
                self.disconnect(connection)


ws_manager = ConnectionManager()
download_manager.set_log_callback(ws_manager.broadcast)

main_loop: Optional[asyncio.AbstractEventLoop] = None


def set_main_loop(loop: asyncio.AbstractEventLoop):
    global main_loop
    main_loop = loop


def _dispatch_ws_payload(payload: dict, label: str):
    try:
        if main_loop and main_loop.is_running():
            asyncio.run_coroutine_threadsafe(ws_manager.broadcast(payload), main_loop)
        else:
            try:
                curr_loop = asyncio.get_running_loop()
                if curr_loop.is_running():
                    asyncio.run_coroutine_threadsafe(ws_manager.broadcast(payload), curr_loop)
            except RuntimeError:
                pass
    except Exception as e:
        logger.debug(f"Erreur {label}: {e}")


def dispatch_sync_notification(color: str, message: str, detail: str = ""):
    payload = {
        "type": "sync_event",
        "color": color,
        "message": message,
        "detail": detail,
        "timestamp": time.time()
    }
    _dispatch_ws_payload(payload, "dispatch_sync_notification")


set_sync_event_callback(dispatch_sync_notification)
set_video_sync_callback(dispatch_sync_notification)


def dispatch_sync_status(active: bool, task: str, title: str = "", detail: str = ""):
    payload = {
        "type": "sync_status",
        "active": active,
        "task": task,
        "title": title,
        "detail": detail,
        "timestamp": time.time()
    }
    _dispatch_ws_payload(payload, "dispatch_sync_status")


set_sync_status_callback(dispatch_sync_status)
set_video_status_callback(dispatch_sync_status)


def dispatch_library_updated():
    payload = {
        "type": "library_updated",
        "albums_count": len(library_indexer.albums),
        "artists_count": len(library_indexer.artists_map),
        "timestamp": time.time()
    }
    _dispatch_ws_payload(payload, "dispatch_library_updated")


set_library_updated_callback(dispatch_library_updated)


def dispatch_temp_updated():
    """Notifie les clients WebSocket d'un changement dans le dossier temporaire sans invalider la collection maître."""
    payload = {
        "type": "temp_updated",
        "timestamp": time.time()
    }
    _dispatch_ws_payload(payload, "dispatch_temp_updated")


def dispatch_remote_command(cmd: str, payload=None, role: str = "guest"):
    """Relaie une commande provenant de la télécommande mobile LAN vers le renderer PC."""
    msg = {
        "type": "remote_command",
        "cmd": str(cmd or ""),
        "payload": payload,
        "role": "owner" if str(role or "").lower() == "owner" else "guest",
        "timestamp": time.time()
    }
    _dispatch_ws_payload(msg, "dispatch_remote_command")


def dispatch_remote_clients_changed(connected_clients: int):
    """Notifie le renderer PC du nombre de clients mobiles LAN connectés (évite tout trafic inutile à 0 client)."""
    msg = {
        "type": "remote_clients_changed",
        "connected_clients": max(0, int(connected_clients or 0)),
        "timestamp": time.time()
    }
    _dispatch_ws_payload(msg, "dispatch_remote_clients_changed")


def dispatch_remote_event(event_type: str, data: dict):
    """Diffuse un événement temps réel Télécommande/Jukebox vers le renderer PC."""
    msg = {
        "type": str(event_type or "remote_event"),
        "data": data if isinstance(data, dict) else {},
        "timestamp": time.time(),
    }
    _dispatch_ws_payload(msg, f"dispatch_remote_event:{event_type}")


set_temp_updated_callback(dispatch_temp_updated)


def dispatch_cover_restoration(payload: dict):
    _dispatch_ws_payload(payload, "dispatch_cover_restoration")


def dispatch_export_progress(payload: dict):
    _dispatch_ws_payload(payload, "dispatch_export_progress")


export_manager.set_broadcast_callback(dispatch_export_progress)


def silence_winerror_10054(loop, context):
    """
    Gestionnaire d'exceptions pour ignorer WinError 10054 (Connection reset by peer)
    et BrokenPipeError, courants sous Windows lors de la mise en veille ou de la coupure de socket réseau locale.
    """
    exc = context.get('exception')
    if isinstance(exc, (ConnectionResetError, BrokenPipeError)):
        if getattr(exc, 'winerror', None) == 10054 or getattr(exc, 'errno', None) in (32, 10054):
            return
    msg = str(context.get('message', ''))
    if '10054' in msg or 'Connection reset' in msg or 'Broken pipe' in msg:
        return
    try:
        loop.default_exception_handler(context)
    except Exception:
        pass
