"""
Routeur localhost-only pour la gestion de la Télécommande Mobile LAN SoundStash v8.0.
Monté sur le backend principal (127.0.0.1 uniquement) pour les Paramètres PC et remote_bridge.js.
"""

from typing import Any, Dict

from fastapi import APIRouter, HTTPException

from backend.config import config, save_config
from backend.remote_control import DEFAULT_REMOTE_PORT, remote_control_service
from backend.schemas import RemoteToggleRequest

router = APIRouter()


@router.get("/api/remote/status")
async def get_remote_status():
    """Retourne le statut complet de la télécommande LAN (PIN, URL, QR SVG, clients)."""
    return remote_control_service.get_status()


@router.post("/api/remote/toggle")
async def toggle_remote_server(req: RemoteToggleRequest):
    """Active ou désactive le serveur LAN isolé et persiste la préférence."""
    port = req.port if req.port is not None else getattr(config, "remote_port", DEFAULT_REMOTE_PORT)
    if not (1024 <= int(port) <= 65535):
        raise HTTPException(status_code=400, detail="Port invalide (attendu entre 1024 et 65535).")

    config.remote_enabled = bool(req.enabled)
    config.remote_port = int(port)
    save_config(config)

    if req.enabled:
        return remote_control_service.start(port=int(port))
    return remote_control_service.stop()


@router.post("/api/remote/regenerate-pin")
async def regenerate_remote_pin():
    """Génère un nouveau PIN 6 chiffres et révoque toutes les sessions mobiles actives."""
    remote_control_service.regenerate_pin()
    return remote_control_service.get_status()


@router.post("/api/remote/disconnect-all")
async def disconnect_all_remote_clients():
    """Ferme toutes les sessions et connexions WebSocket mobiles actives."""
    revoked = remote_control_service.disconnect_all()
    status = remote_control_service.get_status()
    status["revoked_sessions"] = revoked
    return status


@router.post("/api/remote/state")
async def push_pc_playback_state(payload: Dict[str, Any]):
    """Reçoit l'instantané d'état du lecteur PC et le diffuse aux clients mobiles."""
    remote_control_service.update_state_from_pc(payload)
    return {"ok": True}
