"""
Routeur localhost-only pour la gestion de la Télécommande Mobile LAN SoundStash v8.0.
Monté sur le backend principal (127.0.0.1 uniquement) pour les Paramètres PC et remote_bridge.js.
"""

import asyncio
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Query

from backend.config import config, save_config
from backend.remote_control import (
    DEFAULT_REMOTE_PORT,
    configure_windows_firewall,
    get_firewall_diagnostic,
    remote_control_service,
)
from backend.schemas import (
    RemoteFirewallConfigureRequest,
    RemoteOwnerPinRequest,
    RemoteToggleRequest,
)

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
    """Déconnecte uniquement les sessions invités (laisse les appareils propriétaires connectés)."""
    revoked = remote_control_service.disconnect_guests()
    status = remote_control_service.get_status()
    status["revoked_sessions"] = revoked
    return status


@router.post("/api/remote/owner-pin")
async def set_remote_owner_pin(req: RemoteOwnerPinRequest):
    """Définit ou met à jour le PIN Propriétaire permanent (localhost uniquement)."""
    try:
        return remote_control_service.set_owner_pin(req.pin)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/api/remote/owner-pin")
async def delete_remote_owner_pin():
    """Supprime le PIN Propriétaire et révoque tous les accès permanents (localhost uniquement)."""
    return remote_control_service.clear_owner_pin()


@router.post("/api/remote/owner-sessions/revoke")
async def revoke_remote_owner_sessions():
    """Révoque tous les jetons propriétaires actifs sans effacer le PIN configuré (localhost uniquement)."""
    revoked = remote_control_service.revoke_owner_sessions()
    status = remote_control_service.get_status()
    status["revoked_owner_sessions"] = revoked
    return status


@router.post("/api/remote/state")
async def push_pc_playback_state(payload: Dict[str, Any]):
    """Reçoit l'instantané d'état du lecteur PC et le diffuse aux clients mobiles."""
    remote_control_service.update_state_from_pc(payload)
    return {"ok": True}


@router.get("/api/remote/firewall/status")
async def get_remote_firewall_status(port: Optional[int] = Query(default=None)):
    """Diagnostic réseau & Pare-feu Windows (localhost uniquement, sans droits admin)."""
    target_port = port if port is not None else getattr(config, "remote_port", DEFAULT_REMOTE_PORT)
    try:
        return await asyncio.to_thread(get_firewall_diagnostic, int(target_port))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/remote/firewall/configure")
async def configure_remote_firewall(req: RemoteFirewallConfigureRequest):
    """Autorise ou retire la règle entrante Pare-feu Windows via UAC officiel (localhost uniquement)."""
    target_port = req.port if req.port is not None else getattr(config, "remote_port", DEFAULT_REMOTE_PORT)
    try:
        return await asyncio.to_thread(configure_windows_firewall, req.action, int(target_port))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
