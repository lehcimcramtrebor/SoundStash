"""
Routeur API local pour le Docteur de bibliothèque et la Sauvegarde/Restauration de profil (.zip).
Monté exclusivement sur le backend principal localhost (127.0.0.1).
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from email.parser import BytesParser
from email.policy import default as email_policy_default
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask

from backend.config import config
from backend.library_doctor import quarantine_or_delete_tracks, scan_library_doctor
from backend.library_indexer import library_indexer
from backend.logger import get_logger
from backend.profile_backup import (
    MAX_UNCOMPRESSED_BYTES,
    ProfileBackupError,
    create_profile_backup,
    inspect_profile_backup,
    restore_profile_backup,
)
from backend.schemas import BackupExportRequest, DoctorActionRequest, DoctorScanRequest
from backend.ws_manager import dispatch_library_updated

logger = get_logger(__name__)

router = APIRouter()

_MAX_UPLOAD_ZIP_BYTES = MAX_UNCOMPRESSED_BYTES + (5 * 1024 * 1024)


def _unlink_quiet(path: str) -> None:
    try:
        if path and os.path.exists(path):
            os.unlink(path)
    except Exception:
        pass


def _parse_bool_flag(raw: Any, default: bool = True) -> bool:
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    s = str(raw).strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off"):
        return False
    return default


def _parse_multipart_upload(content_type: str, body: bytes) -> Tuple[Optional[bytes], Dict[str, str]]:
    """
    Parse un corps HTTP `multipart/form-data` avec la bibliothèque standard Python
    (aucune dépendance `python-multipart` requise).
    """
    header_block = (
        f"Content-Type: {content_type}\r\n"
        f"MIME-Version: 1.0\r\n\r\n"
    ).encode("latin-1", errors="replace")
    msg = BytesParser(policy=email_policy_default).parsebytes(header_block + body)
    if not msg.is_multipart():
        raise HTTPException(status_code=400, detail="Corps multipart/form-data invalide.")

    file_bytes: Optional[bytes] = None
    fields: Dict[str, str] = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if filename or name in ("file", "archive", "backup"):
            if file_bytes is None and payload:
                file_bytes = payload
        elif name:
            fields[str(name)] = payload.decode("utf-8", errors="replace").strip()

    return file_bytes, fields


async def _extract_zip_source_from_request(request: Request) -> Tuple[Path, bool, Dict[str, Any]]:
    """
    Accepte soit un upload multipart (`file`), soit un flux binaire `.zip`, soit un JSON `{zip_path}`.
    Retourne `(zip_path, is_temp_file, extra_options)`.
    """
    content_type = (request.headers.get("content-type") or "").strip()
    ct_low = content_type.lower()

    if ct_low.startswith("application/json"):
        try:
            body_json = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"JSON invalide : {exc}") from exc
        if not isinstance(body_json, dict) or not body_json.get("zip_path"):
            raise HTTPException(status_code=400, detail="Champ 'zip_path' requis.")
        p = Path(str(body_json["zip_path"]).strip())
        if not p.is_file():
            raise HTTPException(status_code=404, detail=f"Archive introuvable : {p}")
        return p, False, body_json

    raw_body = await request.body()
    if not raw_body:
        raise HTTPException(status_code=400, detail="Aucune archive .zip reçue.")
    if len(raw_body) > _MAX_UPLOAD_ZIP_BYTES:
        raise HTTPException(status_code=413, detail="Archive trop volumineuse.")

    extra: Dict[str, Any] = dict(request.query_params)
    if ct_low.startswith("multipart/form-data"):
        file_bytes, fields = _parse_multipart_upload(content_type, raw_body)
        extra.update(fields)
        if not file_bytes:
            raise HTTPException(status_code=400, detail="Fichier .zip manquant dans le formulaire.")
        zip_bytes = file_bytes
    else:
        zip_bytes = raw_body

    fd, tmp_name = tempfile.mkstemp(prefix="soundstash_upload_", suffix=".zip")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(zip_bytes)
    except Exception:
        _unlink_quiet(tmp_name)
        raise
    return Path(tmp_name), True, extra


# ------------------------------------------------------------------
# Routes Docteur de bibliothèque
# ------------------------------------------------------------------


@router.post("/api/doctor/scan")
async def api_doctor_scan(req: DoctorScanRequest):
    try:
        report = await asyncio.to_thread(
            scan_library_doctor,
            low_bitrate_kbps=req.low_bitrate_kbps,
            deep_check=req.deep_check,
        )
        return report
    except Exception as exc:
        logger.error(f"Erreur diagnostic Docteur de bibliothèque : {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/api/doctor/action")
async def api_doctor_action(req: DoctorActionRequest):
    if not req.paths:
        raise HTTPException(status_code=400, detail="Aucune piste sélectionnée.")
    try:
        result = await asyncio.to_thread(
            quarantine_or_delete_tracks,
            paths=req.paths,
            mode=req.mode,
            indexer=library_indexer,
        )
        if result.get("processed_count", 0) > 0:
            try:
                dispatch_library_updated()
            except Exception:
                pass
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Erreur action Docteur de bibliothèque : {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


# ------------------------------------------------------------------
# Routes Sauvegarde & Restauration de profil (.zip)
# ------------------------------------------------------------------


@router.post("/api/backup/export")
async def api_backup_export(req: BackupExportRequest):
    try:
        if req.output_path:
            target = Path(req.output_path.strip())
            if target.suffix.lower() != ".zip":
                target = target.with_suffix(".zip")
            result = await asyncio.to_thread(
                create_profile_backup,
                output_zip_path=target,
                include_loudness_cache=req.include_loudness_cache,
            )
            return JSONResponse(result)

        fd, tmp_name = tempfile.mkstemp(prefix="soundstash_profile_export_", suffix=".zip")
        os.close(fd)
        try:
            result = await asyncio.to_thread(
                create_profile_backup,
                output_zip_path=Path(tmp_name),
                include_loudness_cache=req.include_loudness_cache,
            )
        except Exception:
            _unlink_quiet(tmp_name)
            raise

        download_name = f"soundstash_profile_{result['created_at'][:10]}.zip"
        return FileResponse(
            path=tmp_name,
            media_type="application/zip",
            filename=download_name,
            background=BackgroundTask(_unlink_quiet, tmp_name),
        )
    except Exception as exc:
        logger.error(f"Erreur export sauvegarde profil : {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/api/backup/inspect")
async def api_backup_inspect(request: Request):
    zip_path, is_tmp, _ = await _extract_zip_source_from_request(request)
    try:
        summary = await asyncio.to_thread(inspect_profile_backup, zip_path)
        return summary
    except ProfileBackupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Erreur inspection archive profil : {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if is_tmp:
            _unlink_quiet(str(zip_path))


@router.post("/api/backup/restore")
async def api_backup_restore(request: Request):
    zip_path, is_tmp, extra = await _extract_zip_source_from_request(request)
    preserve = _parse_bool_flag(extra.get("preserve_library_path"), default=True)
    try:
        result = await asyncio.to_thread(
            restore_profile_backup,
            zip_path=zip_path,
            preserve_library_path=preserve,
            cfg=config,
            reload_managers=True,
        )
        return result
    except ProfileBackupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Erreur restauration archive profil : {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if is_tmp:
            _unlink_quiet(str(zip_path))
