from fastapi import APIRouter
import os
import sys
import subprocess
from pathlib import Path
from fastapi import HTTPException
from backend.db import delete_usb_profile, get_usb_profile, list_usb_profiles, upsert_usb_profile
from backend.exporter import export_manager, get_default_desktop_export_dir, list_removable_drives
from backend.schemas import (
    ExportEstimateRequest,
    ExportOpenFolderRequest,
    ExportStartRequest,
    UsbProfileDiffRequest,
    UsbProfileSyncRequest,
    UsbProfileUpsertRequest,
)
from backend.usb_profiles import (
    compute_usb_sync_diff,
    execute_usb_profile_sync,
    normalize_profile_config,
    sanitize_profile_name,
)

router = APIRouter()


@router.get("/api/export/default-dest")
def get_export_default_destination(name: str = ""):
    dest_path = get_default_desktop_export_dir(name)
    folder_name = dest_path.name
    desktop_dir = dest_path.parent
    music_dir = Path.home() / "Music"
    downloads_dir = Path.home() / "Downloads"
    return {
        "desktop": str(desktop_dir / folder_name),
        "music": str(music_dir / folder_name),
        "downloads": str(downloads_dir / folder_name),
        "default_folder_name": folder_name,
        "default_full_path": str(dest_path)
    }


@router.get("/api/export/removable-drives")
def get_removable_drives():
    return {"drives": list_removable_drives()}


@router.get("/api/export/resolve-playlist/{playlist_id}")
def resolve_playlist_for_export(playlist_id: str):
    res = export_manager.resolve_playlist_for_export(playlist_id)
    if res is None:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return res


@router.post("/api/export/estimate")
def estimate_export(req: ExportEstimateRequest):
    return export_manager.estimate_selection(
        items=req.items,
        export_all_library=req.export_all_library,
        destination_dir=req.destination_dir,
        audio_mode=req.audio_mode,
        audio_format=req.audio_format,
        audio_bitrate=req.audio_bitrate,
        video_mode=req.video_mode,
        car_safe=req.car_safe,
        playlist_export_modes=req.playlist_export_modes,
    )


@router.post("/api/export/start")
def start_export_job(req: ExportStartRequest):
    payload = req.model_dump() if hasattr(req, "model_dump") else req.dict()
    res = export_manager.start_export(payload)
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("detail", "Erreur lors du lancement de l'exportation"))
    return res


@router.get("/api/export/status")
def get_export_status():
    return export_manager.get_status()


@router.post("/api/export/cancel")
def cancel_export_job():
    cancelled = export_manager.cancel_export()
    return {"success": cancelled}


@router.post("/api/export/open-folder")
def open_export_folder(req: ExportOpenFolderRequest):
    raw_path = (req.folder_path or "").strip()
    if not raw_path:
        raise HTTPException(status_code=400, detail="Chemin de dossier vide.")
    if sys.platform == "win32":
        norm_str = os.path.normpath(raw_path.replace("/", "\\"))
        if len(norm_str) == 2 and norm_str[1] == ":":
            norm_str += "\\"
    else:
        norm_str = os.path.normpath(raw_path)
    p = Path(norm_str)
    if not p.is_absolute():
        raise HTTPException(status_code=400, detail="Chemin de dossier absolu requis.")
    if not p.exists():
        raise HTTPException(status_code=404, detail="Dossier d'exportation introuvable sur le disque.")
    if not p.is_dir():
        raise HTTPException(status_code=400, detail="Le chemin fourni doit pointer vers un dossier.")
    target_dir = p.resolve()
    try:
        if sys.platform == "win32":
            os.startfile(str(target_dir))
        else:
            subprocess.Popen(["xdg-open", str(target_dir)])
        return {"success": True, "path": str(target_dir)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Erreur d'ouverture du dossier : {e}")


# ------------------------------------------------------------------
# Export USB v2 : Profils nommés (SQLite) & Sync Incrémentale + Diff
# ------------------------------------------------------------------

@router.get("/api/export/profiles")
def get_usb_profiles_list():
    return {"profiles": list_usb_profiles()}


@router.post("/api/export/profiles")
def save_usb_profile_endpoint(req: UsbProfileUpsertRequest):
    try:
        clean_name = sanitize_profile_name(req.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    normalized_cfg = normalize_profile_config(req.config)
    saved = upsert_usb_profile(req.id, clean_name, normalized_cfg)
    return {"success": True, "profile": saved}


@router.delete("/api/export/profiles/{profile_id}")
def delete_usb_profile_endpoint(profile_id: str):
    deleted = delete_usb_profile(profile_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Profil USB introuvable.")
    return {"success": True, "deleted_id": profile_id}


@router.post("/api/export/profiles/{profile_id}/diff")
def diff_usb_profile_endpoint(profile_id: str, req: UsbProfileDiffRequest = UsbProfileDiffRequest()):
    profile = get_usb_profile(profile_id)
    if profile is None:
        raise HTTPException(status_code=404, detail="Profil USB introuvable.")
    return compute_usb_sync_diff(
        profile,
        target_path_override=req.target_path,
        delete_orphans_override=req.delete_orphans,
    )


@router.post("/api/export/profiles/{profile_id}/sync")
def sync_usb_profile_endpoint(profile_id: str, req: UsbProfileSyncRequest = UsbProfileSyncRequest()):
    res = execute_usb_profile_sync(
        profile_id=profile_id,
        target_path_override=req.target_path,
        delete_orphans_override=req.delete_orphans,
    )
    if not res.get("success"):
        raise HTTPException(status_code=int(res.get("status_code", 400)), detail=res.get("detail", "Erreur synchronisation USB."))
    return res
