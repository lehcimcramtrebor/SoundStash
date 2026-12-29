"""Localhost-only FastAPI router for CD optical drive inspection and ripping.

Strictly mounted on ``backend/app.py`` (never on ``remote_app``) and guarded by
loopback client-host verification (127.0.0.1 / ::1 / localhost / testclient).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from backend.cd_ripper_pkg.service import cd_ripper_manager
from backend.cd_ripper_pkg.win32_ioctl import CdDriveError
from backend.deps import _is_safe_audio_path
from backend.schemas import CdEjectRequest, CdRipStartRequest

_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}


def _require_loopback(request: Request) -> None:
    """Reject any non-loopback client host with HTTP 403."""
    client_host = (request.client.host if request.client else "") or ""
    norm_host = client_host.strip().lower()
    if norm_host.startswith("::ffff:"):
        norm_host = norm_host[7:]
    if norm_host not in _LOOPBACK_HOSTS:
        raise HTTPException(
            status_code=403,
            detail="Acces strictement reserve a l'hote local (loopback).",
        )


router = APIRouter(
    prefix="/api/cd",
    tags=["cd-rip"],
    dependencies=[Depends(_require_loopback)],
)


@router.get("/drives")
async def get_cd_drives():
    """List available Windows optical drives."""
    drives = await asyncio.to_thread(cd_ripper_manager.list_drives)
    return {"drives": drives}


@router.get("/inspect")
async def inspect_cd_drive(
    drive_letter: str = Query(..., description="Lettre du lecteur optique (ex: E:)"),
    lookup_mb: bool = Query(True, description="Interroger MusicBrainz par DiscID"),
):
    """Inspect inserted disc TOC, CD-Text, DiscID, and optional MusicBrainz metadata."""
    try:
        return await cd_ripper_manager.inspect_disc(
            drive_letter=drive_letter,
            lookup_mb=lookup_mb,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/eject")
async def eject_cd_drive(req: CdEjectRequest):
    """Eject the disc tray of the specified optical drive."""
    try:
        return await asyncio.to_thread(cd_ripper_manager.eject_drive, req.drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/rip/start")
async def start_cd_rip(req: CdRipStartRequest):
    """Start a CD ripping job on the requested drive."""
    tracks_override = (
        [t.model_dump() for t in req.tracks]
        if req.tracks is not None
        else None
    )
    if req.read_speed is not None and req.read_speed not in (0, 2, 4, 8, 16):
        raise HTTPException(
            status_code=400,
            detail="read_speed invalide (attendu: 0/max, 2, 4, 8 ou 16).",
        )
    try:
        return cd_ripper_manager.start_rip(
            drive_letter=req.drive_letter,
            audio_format=req.audio_format,
            rip_mode=req.rip_mode,
            album=req.album,
            artist=req.artist,
            year=req.year,
            genre=req.genre,
            disc_number=req.disc_number,
            total_discs=req.total_discs,
            release_mbid=req.release_mbid,
            release_group_mbid=req.release_group_mbid,
            cover_url=req.cover_url,
            tracks_override=tracks_override,
            selected_tracks=req.selected_tracks,
            eject_when_done=req.eject_when_done,
            read_speed=req.read_speed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/rip/status")
async def get_cd_rip_status(
    drive_letter: Optional[str] = Query(None, description="Filtre optionnel par lecteur"),
):
    """Return active or last known CD rip job status."""
    try:
        return cd_ripper_manager.get_status(drive_letter=drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/rip/cancel")
async def cancel_cd_rip(
    drive_letter: Optional[str] = Query(None, description="Lecteur a annuler (tous si vide)"),
):
    """Cancel active CD rip job(s) and purge staging directory."""
    try:
        return cd_ripper_manager.cancel(drive_letter=drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/preview")
async def preview_cd_track(
    request: Request,
    drive: Optional[str] = Query(None, description="Lettre du lecteur optique (ex: H:)"),
    drive_letter: Optional[str] = Query(None, description="Alias lettre du lecteur optique"),
    track: int = Query(..., ge=1, description="Numero de piste 1-indexe"),
    duration: int = Query(45, description="Duree max en secondes (bornee 5..90)"),
):
    """Stream raw CDDA PCM sectors wrapped in a 44-byte WAV header for fast CD track preview."""
    target_drive = (drive or drive_letter or "").strip()
    if not target_drive:
        raise HTTPException(status_code=400, detail="Parametre drive requis.")
    if cd_ripper_manager.is_ripping:
        raise HTTPException(
            status_code=409,
            detail="Pre-ecoute indisponible pendant une extraction CD active.",
        )

    clamped_duration = max(5, min(90, int(duration)))
    try:
        session = await asyncio.to_thread(
            cd_ripper_manager.open_track_preview,
            target_drive,
            int(track),
            clamped_duration,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    async def _wav_stream():
        try:
            yield session.wav_header
            while not session.cancel_event.is_set():
                if await request.is_disconnected():
                    break
                chunk = await asyncio.to_thread(session.read_next_chunk)
                if not chunk:
                    break
                yield chunk
        finally:
            await asyncio.to_thread(session.close)

    total_len = len(session.wav_header) + session.data_bytes
    return StreamingResponse(
        _wav_stream(),
        media_type="audio/wav",
        headers={
            "Content-Length": str(total_len),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/rip/report")
async def get_cd_rip_report(
    album_dir: str = Query(..., description="Chemin du dossier album dans le Sas ou la Collection"),
):
    """Return the full .cd_rip_report.json for an album folder (confined via _is_safe_audio_path)."""
    alb_path = Path(album_dir)
    if not _is_safe_audio_path(alb_path, include_video=False):
        raise HTTPException(status_code=403, detail="Chemin album non autorise.")

    candidates = [alb_path / ".cd_rip_report.json", alb_path / "CD 1" / ".cd_rip_report.json"]
    for rep_path in candidates:
        if rep_path.is_file() and _is_safe_audio_path(rep_path, include_video=False):
            try:
                with open(rep_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                return {"found": True, "report": data}
            except Exception as exc:
                raise HTTPException(
                    status_code=500, detail=f"Impossible de lire le rapport CD: {exc}"
                ) from exc

    raise HTTPException(status_code=404, detail="Aucun rapport .cd_rip_report.json trouve.")
