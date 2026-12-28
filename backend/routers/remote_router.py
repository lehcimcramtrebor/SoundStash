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
    RemoteActivityNotificationsRequest,
    RemoteFirewallConfigureRequest,
    RemoteGuestKickRequest,
    RemoteGuestPermissionsRequest,
    RemoteInstanceNameRequest,
    RemoteJukeboxSettingsRequest,
    RemoteOwnerPinRequest,
    RemoteQueueRemoveRequest,
    RemoteRequestResolveRequest,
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
    return remote_control_service.stop(reason="remote_disabled")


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


@router.post("/api/remote/instance-name")
async def update_remote_instance_name(req: RemoteInstanceNameRequest):
    """Renomme cette instance SoundStash pour le LAN / PWA (localhost uniquement)."""
    try:
        return remote_control_service.set_instance_name(req.instance_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/remote/jukebox-settings")
async def update_remote_jukebox_settings(req: RemoteJukeboxSettingsRequest):
    """Met à jour les réglages Jukebox invités (droits bridés & quota max par invité, localhost uniquement)."""
    return remote_control_service.update_jukebox_settings(
        guest_jukebox_only=req.guest_jukebox_only,
        guest_max_queue=req.guest_max_queue,
        apply_to_existing=bool(req.apply_to_existing),
    )


@router.patch("/api/remote/guests/{session_id}/permissions")
async def patch_remote_guest_permissions(session_id: str, req: RemoteGuestPermissionsRequest):
    """Modifie à la volée les permissions granulaires d'un invité précis (localhost uniquement)."""
    patch_dict = {k: v for k, v in req.dict(exclude_unset=True).items() if v is not None}
    res = remote_control_service.update_guest_permissions(session_id=session_id, permissions_patch=patch_dict)
    if not res.get("ok"):
        raise HTTPException(
            status_code=int(res.get("status_code", 400)),
            detail=res.get("detail") or res.get("error") or "Erreur",
        )
    return res


@router.post("/api/remote/requests/{request_id}/resolve")
async def resolve_remote_play_now_request(request_id: str, req: RemoteRequestResolveRequest):
    """Résout une demande invité en attente depuis le PC (play_now: accept|queue|decline, guest_download: accept|decline)."""
    res = remote_control_service.resolve_request(
        request_id=request_id,
        decision=req.decision,
        resolver_role="owner",
    )
    if not res.get("ok"):
        raise HTTPException(status_code=int(res.get("status_code", 400)), detail=res.get("detail") or res.get("error") or "Erreur")
    return res


@router.post("/api/remote/guests/{session_id}/kick")
async def kick_remote_guest(session_id: str, req: Optional[RemoteGuestKickRequest] = None):
    """Expulse un invité spécifique par session_id depuis le PC (localhost uniquement)."""
    remove_queued = True if req is None else bool(req.remove_queued)
    res = remote_control_service.kick_guest(session_id=session_id, remove_queued=remove_queued)
    if not res.get("ok"):
        raise HTTPException(status_code=int(res.get("status_code", 404)), detail=res.get("detail") or "Invité introuvable.")
    return res


@router.post("/api/remote/queue/remove")
async def remove_remote_queue_request(req: RemoteQueueRemoveRequest):
    """Retire une demande Jukebox spécifique de la file depuis le PC (localhost uniquement)."""
    res = remote_control_service.remove_queue_request(request_id=req.request_id, session={"role": "owner", "session_id": "pc"})
    if not res.get("ok"):
        raise HTTPException(status_code=int(res.get("status_code", 404)), detail=res.get("detail") or "Demande introuvable.")
    return res


@router.get("/api/remote/state")
async def get_pc_remote_state():
    """Retourne l'état public courant + les demandes Admin en attente pour le PC (localhost uniquement)."""
    return remote_control_service.get_public_state(include_pending_requests=True)


@router.post("/api/remote/state")
async def push_pc_playback_state(payload: Dict[str, Any]):
    """Reçoit l'instantané d'état du lecteur PC et le diffuse aux clients mobiles."""
    remote_control_service.update_state_from_pc(payload)
    return {"ok": True}


@router.post("/api/remote/playback-error")
async def notify_pc_playback_error(payload: Dict[str, Any]):
    """Signale aux clients LAN une erreur de chargement/décodage audio sur le PC (localhost uniquement)."""
    remote_control_service.notify_playback_error(payload)
    return {"ok": True}


@router.get("/api/remote/activity-log")
async def get_remote_activity_log():
    """Retourne le journal d'activité de la session courante en RAM (localhost PC uniquement)."""
    return {"ok": True, "entries": remote_control_service.get_activity_log()}


@router.post("/api/remote/activity-log/clear")
async def clear_remote_activity_log():
    """Vide le journal d'activité de session en RAM (localhost PC uniquement)."""
    remote_control_service.clear_activity_log()
    return {"ok": True}


@router.post("/api/remote/activity-notifications")
async def set_remote_activity_notifications(req: RemoteActivityNotificationsRequest):
    """Active ou désactive les toasts d'activité télécommande sur le PC (localhost PC uniquement)."""
    return remote_control_service.set_activity_notifications(req.enabled)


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
