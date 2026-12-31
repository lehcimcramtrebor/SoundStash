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
from fastapi.responses import Response, StreamingResponse

from backend.cd_ripper_pkg.metadata_mb import resolve_cd_cover_preview_bytes
from backend.cd_ripper_pkg.service import cd_ripper_manager, check_library_duplicates
from backend.cd_ripper_pkg.win32_ioctl import CdDriveError
from backend.config import config
from backend.deps import _is_safe_audio_path
from backend.schemas import (
    CdDrivePresenceResponse,
    CdEjectRequest,
    CdRipCheckLibraryRequest,
    CdRipDecisionRequest,
    CdRipSasStrategyRequest,
    CdRipSessionHistoryResponse,
    CdRipStartRequest,
)
from backend.tagger_pkg.album_info import invalidate_album_cache
from backend.ws_manager import dispatch_temp_updated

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
    tags=["cd-rip"],
    dependencies=[Depends(_require_loopback)],
)

_cd_router = APIRouter(
    prefix="/api/cd",
    tags=["cd-rip"],
)


@_cd_router.get("/drives")
async def get_cd_drives():
    """List available Windows optical drives."""
    drives = await asyncio.to_thread(cd_ripper_manager.list_drives)
    return {"drives": drives}


@_cd_router.get("/rip/drive-presence", response_model=CdDrivePresenceResponse)
async def get_cd_drive_presence(
    drive: Optional[str] = Query(None, description="Lettre du lecteur optique (ex: E:)"),
    drive_letter: Optional[str] = Query(None, description="Alias lettre du lecteur optique"),
):
    """Fast, non-destructive media presence check without TOC read or MusicBrainz."""
    target_drive = (drive or drive_letter or "").strip()
    if not target_drive:
        raise HTTPException(status_code=400, detail="Paramètre drive requis.")
    try:
        return await asyncio.to_thread(
            cd_ripper_manager.check_drive_presence,
            target_drive,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@_cd_router.get("/cover-preview")
async def get_cd_cover_preview(
    release_mbid: Optional[str] = Query(None, description="MusicBrainz release MBID"),
    release_group_mbid: Optional[str] = Query(None, description="MusicBrainz release-group MBID"),
    artist: Optional[str] = Query(None, description="Artiste de l'album"),
    album: Optional[str] = Query(None, description="Titre de l'album"),
    refresh: bool = Query(False, description="Contourner le cache RAM positif"),
):
    """Resolve and stream CD cover preview via CAA (release -> release-group) + iTunes/Deezer fallback."""
    rel_id = (release_mbid or "").strip()
    rg_id = (release_group_mbid or "").strip()
    art = (artist or "").strip()
    alb = (album or "").strip()
    if not (rel_id or rg_id or (art and alb)):
        raise HTTPException(
            status_code=400,
            detail="Paramètre release_mbid, release_group_mbid ou artiste/album requis.",
        )

    jpeg_bytes = await resolve_cd_cover_preview_bytes(
        release_mbid=rel_id,
        release_group_mbid=rg_id,
        artist=art,
        album=alb,
        force_refresh=bool(refresh),
    )
    if not jpeg_bytes:
        raise HTTPException(status_code=404, detail="Aucune pochette trouvée.")

    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "no-store" if refresh else "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
        },
    )


@_cd_router.get("/inspect")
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


@_cd_router.post("/eject")
async def eject_cd_drive(req: CdEjectRequest):
    """Eject the disc tray of the specified optical drive."""
    try:
        return await asyncio.to_thread(cd_ripper_manager.eject_drive, req.drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@_cd_router.post("/rip/check-library")
async def check_cd_rip_library(req: CdRipCheckLibraryRequest):
    """Check whether Artist + Album already exists in the configured music library."""
    return await asyncio.to_thread(
        check_library_duplicates,
        req.artist,
        req.album,
        req.disc_number,
    )


@_cd_router.post("/rip/sas-strategy")
async def update_cd_rip_sas_strategy(req: CdRipSasStrategyRequest):
    """Update the persisted conflict_strategy inside a Sas album's .album_meta.json."""
    alb_path = Path(req.album_dir)
    temp_root = Path(config.temp_download_dir).resolve()
    try:
        resolved = alb_path.resolve()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Chemin de dossier Sas invalide.") from exc

    if resolved == temp_root or not resolved.is_relative_to(temp_root) or not resolved.is_dir():
        raise HTTPException(
            status_code=403,
            detail="Seuls les dossiers d'albums du Sas peuvent modifier leur strategie d'integration.",
        )

    meta_path = resolved / ".album_meta.json"
    meta: dict = {}
    if meta_path.is_file():
        try:
            loaded = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
        except Exception:
            meta = {}

    meta["conflict_strategy"] = req.conflict_strategy
    if req.replace_target is not None:
        meta["replace_target"] = req.replace_target

    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    invalidate_album_cache(resolved)
    dispatch_temp_updated()
    return {
        "success": True,
        "album_dir": str(resolved),
        "conflict_strategy": meta["conflict_strategy"],
        "replace_target": meta.get("replace_target"),
    }


@_cd_router.post("/rip/start")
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
            conflict_strategy=req.conflict_strategy,
            replace_target=req.replace_target,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@_cd_router.get("/rip/status")
async def get_cd_rip_status(
    drive_letter: Optional[str] = Query(None, description="Filtre optionnel par lecteur"),
):
    """Return active or last known CD rip job status."""
    try:
        return cd_ripper_manager.get_status(drive_letter=drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@_cd_router.post("/rip/cancel")
async def cancel_cd_rip(
    drive_letter: Optional[str] = Query(None, description="Lecteur a annuler (tous si vide)"),
):
    """Cancel active CD rip job(s) and purge staging directory."""
    try:
        return cd_ripper_manager.cancel(drive_letter=drive_letter)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@_cd_router.get("/preview")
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


@_cd_router.get("/rip/report")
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


@router.get("/api/cd-rip/session-history", response_model=CdRipSessionHistoryResponse)
@_cd_router.get("/rip/session-history", response_model=CdRipSessionHistoryResponse)
async def get_cd_rip_session_history():
    """Return the in-memory session history of CD rips (zero disk persistence)."""
    entries = cd_ripper_manager.get_session_history()
    return {"entries": entries, "count": len(entries)}


@router.post("/api/cd-rip/session-history/clear")
@_cd_router.post("/rip/session-history/clear")
async def clear_cd_rip_session_history():
    """Clear the in-memory session history of CD rips."""
    cleared = cd_ripper_manager.clear_session_history()
    return {"success": True, "cleared": cleared, "count": 0}


@router.post("/api/cd-rip/decision")
@_cd_router.post("/rip/decision")
async def submit_cd_rip_decision(req: CdRipDecisionRequest):
    """Submit a user recovery decision while a CD rip job is paused on error or waiting for disc."""
    try:
        return cd_ripper_manager.submit_decision(
            action=req.action,
            drive_letter=req.drive_letter,
            prompt_id=req.prompt_id,
            use_paranoid=req.use_paranoid,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except CdDriveError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


router.include_router(_cd_router)
