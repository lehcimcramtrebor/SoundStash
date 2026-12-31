from fastapi import APIRouter
from backend.logger import get_logger
import asyncio
from collections import OrderedDict
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Optional
import httpx
from fastapi import HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from concurrent.futures import ThreadPoolExecutor
from starlette.background import BackgroundTask
from starlette.responses import Response
from backend.config import (
    config,
    FRONTEND_DIR,
    YT_DLP_PATH,
    FFMPEG_PATH,
    KID3_CLI_PATH,
    TEMP_DOWNLOAD_DIR,
    PREVIEW_CACHE_DIR,
    get_effective_cookies_file,
)
from backend.tagger import AUDIO_EXTENSIONS, extract_embedded_cover, consolidate_album_cover, invalidate_album_cache, embed_cover_with_kid3, sync_album_cover_to_tracks
from backend.ytm_client import search_ytm_innertube
from backend.library_indexer import DISC_SUBFOLDER_RE, library_indexer
from backend.video_indexer import video_indexer, VIDEO_EXTENSIONS, generate_rip_audio_cover
from backend.ws_manager import ws_manager, dispatch_library_updated
from backend.schemas import ApplyCoverRequest, StreamPrefetchRequest
from backend.deps import AUDIO_MIME_TYPES, _is_safe_audio_path, _validate_public_http_url, _serve_cover_file, _build_cover_url, RESERVED_TEMP_SCAN_EXCLUDES, _collect_album_media_files

logger = get_logger(__name__)
router = APIRouter()

_VIDEO_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
_INVALID_VIDEO_PREFIXES = ("UC", "PL", "VL", "OLAK", "MPREb_", "FE", "MPSP")


def _is_valid_youtube_video_id(raw_id: object) -> bool:
    vid = str(raw_id or "").strip()
    if not _VIDEO_ID_RE.fullmatch(vid):
        return False
    if vid.startswith(_INVALID_VIDEO_PREFIXES):
        return False
    return True
_STREAM_URL_CACHE_MAX_SIZE = 256
_STREAM_URL_CACHE_TTL_SEC = 3600.0
_PREVIEW_DISK_CACHE_MAX_FILES = 30
_PREFETCH_MAX_CONCURRENCY = 2
_STREAM_DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
)
_STREAM_STRIPPED_HEADERS = {"host", "range", "content-length", "connection"}

# Cache LRU borné : video_id -> {"url": str, "headers": dict[str, str], "expires_at": float}
_audio_stream_url_cache: "OrderedDict[str, dict]" = OrderedDict()

# Coordination single-flight des résolutions yt-dlp et transcodages Opus en cours
_inflight_stream_resolutions: dict[str, asyncio.Task] = {}
_inflight_preview_transcodes: dict[str, asyncio.Task] = {}
_queued_prefetch_ids: set[str] = set()
_prefetch_bg_tasks: set[asyncio.Task] = set()
_prefetch_semaphore: Optional[asyncio.Semaphore] = None
_prefetch_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None

# Pool httpx.AsyncClient partagé (keep-alive TLS vers Google Video)
_SHARED_STREAM_CLIENT: Optional[httpx.AsyncClient] = None
_SHARED_STREAM_CLIENT_LOOP: Optional[asyncio.AbstractEventLoop] = None


def get_stream_http_client() -> httpx.AsyncClient:
    """
    Retourne un httpx.AsyncClient partagé et persistant (keep-alive TLS)
    pour le proxy /api/stream, lié à la boucle d'événements asyncio courante.
    """
    global _SHARED_STREAM_CLIENT, _SHARED_STREAM_CLIENT_LOOP
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None

    if (
        _SHARED_STREAM_CLIENT is not None
        and not _SHARED_STREAM_CLIENT.is_closed
        and (_SHARED_STREAM_CLIENT_LOOP is None or _SHARED_STREAM_CLIENT_LOOP is current_loop)
    ):
        if _SHARED_STREAM_CLIENT_LOOP is None and current_loop is not None:
            _SHARED_STREAM_CLIENT_LOOP = current_loop
        return _SHARED_STREAM_CLIENT

    _SHARED_STREAM_CLIENT = httpx.AsyncClient(
        timeout=httpx.Timeout(20.0, connect=8.0, read=25.0),
        limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
        follow_redirects=True,
    )
    _SHARED_STREAM_CLIENT_LOOP = current_loop
    return _SHARED_STREAM_CLIENT


async def close_stream_http_client() -> None:
    """Ferme proprement le pool HTTP partagé /api/stream à l'arrêt du serveur."""
    global _SHARED_STREAM_CLIENT, _SHARED_STREAM_CLIENT_LOOP
    client = _SHARED_STREAM_CLIENT
    _SHARED_STREAM_CLIENT = None
    _SHARED_STREAM_CLIENT_LOOP = None
    if client is not None and not client.is_closed:
        try:
            await client.aclose()
        except Exception:
            pass


def _get_prefetch_semaphore() -> asyncio.Semaphore:
    global _prefetch_semaphore, _prefetch_semaphore_loop
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None
    if _prefetch_semaphore is None or (
        _prefetch_semaphore_loop is not None and _prefetch_semaphore_loop is not current_loop
    ):
        _prefetch_semaphore = asyncio.Semaphore(_PREFETCH_MAX_CONCURRENCY)
        _prefetch_semaphore_loop = current_loop
    return _prefetch_semaphore


def _find_preview_disk_cache(video_id: str) -> Optional[tuple[Path, str]]:
    preview_dir = Path(PREVIEW_CACHE_DIR)
    if not preview_dir.exists():
        return None
    # Privilégier strictement les conteneurs open-codec natifs Electron (.webm / .opus)
    for ext, mtype in ((".webm", "audio/webm"), (".opus", "audio/ogg")):
        cached = preview_dir / f"{video_id}{ext}"
        if cached.exists() and cached.stat().st_size > 2048:
            try:
                os.utime(cached, None)
            except Exception:
                pass
            return cached, mtype
    return None


def _prune_preview_disk_cache(max_files: int = _PREVIEW_DISK_CACHE_MAX_FILES) -> None:
    """Conserve uniquement les `max_files` aperçus audio les plus récents dans PREVIEW_CACHE_DIR."""
    preview_dir = Path(PREVIEW_CACHE_DIR)
    if not preview_dir.exists():
        return
    try:
        items = [
            p for p in preview_dir.iterdir()
            if p.is_file() and (p.suffix.lower() in (".webm", ".opus"))
        ]
        if len(items) <= max_files:
            return
        items.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for stale in items[max_files:]:
            try:
                stale.unlink()
            except Exception:
                pass
    except Exception:
        pass


def _needs_electron_audio_transcode(media_type: str, stream_entry: Optional[dict]) -> bool:
    """
    Détermine si un flux Google Video doit être converti en WebM/Opus audio-only pour Electron <audio>.
    Les flux format 18 (video/mp4, avc1+mp4a) retournés par YouTube provoquent MEDIA_ELEMENT_ERROR
    (Code 4) dans le <audio> d'Electron, alors que WebM/Opus est décodé nativement à 100 %.
    """
    ct = str(media_type or "").split(";")[0].strip().lower()
    if ct in ("video/mp4", "audio/mp4", "video/3gpp", "application/mp4"):
        return True
    entry = stream_entry if isinstance(stream_entry, dict) else {}
    vcodec = str(entry.get("vcodec") or "").strip().lower()
    acodec = str(entry.get("acodec") or "").strip().lower()
    ext = str(entry.get("ext") or "").strip().lower()
    if vcodec and vcodec != "none":
        return True
    if acodec.startswith(("mp4a", "aac")):
        return True
    if ext in ("mp4", "m4a", "3gp"):
        return True
    return False


async def _transcode_upstream_to_preview_webm(
    video_id: str,
    stream_url: str,
    base_headers: Optional[dict],
    initial_resp: Optional[httpx.Response] = None,
) -> Path:
    """
    Télécharge le flux audio/mp4 via httpx puis convertit localement en WebM/Opus via ffmpeg embarqué,
    protégé par single-flight par video_id afin que les requêtes Range concurrentes attendent le même fichier.
    """
    existing_disk = _find_preview_disk_cache(video_id)
    if existing_disk is not None:
        if initial_resp is not None:
            try:
                await initial_resp.aclose()
            except Exception:
                pass
        return existing_disk[0]

    current_loop = asyncio.get_running_loop()
    existing_task = _inflight_preview_transcodes.get(video_id)
    if existing_task is not None and not existing_task.done() and existing_task.get_loop() is current_loop:
        if initial_resp is not None:
            try:
                await initial_resp.aclose()
            except Exception:
                pass
        return await asyncio.shield(existing_task)

    async def _worker() -> Path:
        preview_dir = Path(PREVIEW_CACHE_DIR)
        preview_dir.mkdir(parents=True, exist_ok=True)
        final_webm = preview_dir / f"{video_id}.webm"
        uid = f"{os.getpid()}_{int(time.time() * 1000)}"
        tmp_in = preview_dir / f".{video_id}.{uid}.in.mp4"
        tmp_out = preview_dir / f".{video_id}.{uid}.out.webm"

        resp_to_read = initial_resp
        try:
            # Si initial_resp n'est pas un téléchargement complet depuis l'octet 0, ouvrir une requête complète bytes=0-
            need_fresh_full = resp_to_read is None
            if resp_to_read is not None:
                cr = str(resp_to_read.headers.get("content-range") or "").strip().lower()
                if cr and not cr.startswith("bytes 0-"):
                    need_fresh_full = True
                elif cr and "/" in cr:
                    try:
                        range_part, total_part = cr.replace("bytes ", "").split("/", 1)
                        _, end_b = range_part.split("-", 1)
                        if total_part.isdigit() and int(end_b) + 1 < int(total_part):
                            need_fresh_full = True
                    except Exception:
                        pass

            if need_fresh_full:
                if resp_to_read is not None:
                    try:
                        await resp_to_read.aclose()
                    except Exception:
                        pass
                    resp_to_read = None
                client = get_stream_http_client()
                full_headers = _build_upstream_headers(base_headers, "bytes=0-")
                req = client.build_request("GET", stream_url, headers=full_headers)
                resp_to_read = await client.send(req, stream=True)
                if resp_to_read.status_code >= 400:
                    code = resp_to_read.status_code
                    await resp_to_read.aclose()
                    resp_to_read = None
                    raise RuntimeError(f"Upstream HTTP {code}")

            try:
                with open(tmp_in, "wb") as f_in:
                    async for chunk in resp_to_read.aiter_bytes(chunk_size=65536):
                        if chunk:
                            f_in.write(chunk)
            finally:
                if resp_to_read is not None:
                    try:
                        await resp_to_read.aclose()
                    except Exception:
                        pass
                    resp_to_read = None

            if not tmp_in.exists() or tmp_in.stat().st_size < 1024:
                raise RuntimeError("Flux source vide ou incomplet.")

            ffmpeg_cmd = [
                str(FFMPEG_PATH),
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(tmp_in),
                "-vn",
                "-c:a",
                "libopus",
                "-b:a",
                "128k",
                "-f",
                "webm",
                str(tmp_out),
            ]
            proc = await asyncio.create_subprocess_exec(
                *ffmpeg_cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                _, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=35.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    await proc.wait()
                except Exception:
                    pass
                raise
            if proc.returncode != 0 or not tmp_out.exists() or tmp_out.stat().st_size < 1024:
                err_txt = (stderr_b or b"").decode("utf-8", errors="ignore").strip()[:240]
                raise RuntimeError(f"Échec conversion FFmpeg Opus ({proc.returncode}): {err_txt}")

            os.replace(str(tmp_out), str(final_webm))
            _prune_preview_disk_cache()
            return final_webm
        finally:
            if resp_to_read is not None:
                try:
                    await resp_to_read.aclose()
                except Exception:
                    pass
            for p in (tmp_in, tmp_out):
                try:
                    if p.exists():
                        p.unlink()
                except Exception:
                    pass

    task = asyncio.create_task(_worker())
    task.add_done_callback(_consume_abandoned_task_exception)
    _inflight_preview_transcodes[video_id] = task
    try:
        return await asyncio.shield(task)
    finally:
        if task.done() and _inflight_preview_transcodes.get(video_id) is task:
            _inflight_preview_transcodes.pop(video_id, None)
        elif not task.done():
            def _cleanup_tc(done_t: asyncio.Task, key: str = video_id) -> None:
                if _inflight_preview_transcodes.get(key) is done_t:
                    _inflight_preview_transcodes.pop(key, None)
            task.add_done_callback(_cleanup_tc)


def _cache_get_stream_entry(video_id: str) -> Optional[dict]:
    entry = _audio_stream_url_cache.get(video_id)
    if entry is None:
        return None
    now = time.time()
    if now >= float(entry.get("expires_at", 0)):
        _audio_stream_url_cache.pop(video_id, None)
        return None
    _audio_stream_url_cache.move_to_end(video_id)
    return {
        "url": entry["url"],
        "headers": dict(entry.get("headers") or {}),
        "expires_at": entry["expires_at"],
        "ext": entry.get("ext", ""),
        "acodec": entry.get("acodec", ""),
        "vcodec": entry.get("vcodec", ""),
    }


def _cache_set_stream_entry(
    video_id: str,
    url: str,
    headers: Optional[dict] = None,
    ttl: float = _STREAM_URL_CACHE_TTL_SEC,
    ext: str = "",
    acodec: str = "",
    vcodec: str = "",
) -> dict:
    now = time.time()
    # Purge opportuniste des entrées expirées avant éviction LRU
    expired_keys = [k for k, v in _audio_stream_url_cache.items() if now >= float(v.get("expires_at", 0))]
    for k in expired_keys:
        _audio_stream_url_cache.pop(k, None)

    clean_headers = _sanitize_stream_headers(headers)
    entry = {
        "url": url,
        "headers": clean_headers,
        "expires_at": now + ttl,
        "ext": str(ext or "").strip().lower(),
        "acodec": str(acodec or "").strip().lower(),
        "vcodec": str(vcodec or "").strip().lower(),
    }
    _audio_stream_url_cache[video_id] = entry
    _audio_stream_url_cache.move_to_end(video_id)
    while len(_audio_stream_url_cache) > _STREAM_URL_CACHE_MAX_SIZE:
        _audio_stream_url_cache.popitem(last=False)
    return {
        "url": entry["url"],
        "headers": dict(entry["headers"]),
        "expires_at": entry["expires_at"],
        "ext": entry["ext"],
        "acodec": entry["acodec"],
        "vcodec": entry["vcodec"],
    }


def _cache_delete_stream_entry(video_id: str) -> None:
    _audio_stream_url_cache.pop(video_id, None)


def _sanitize_stream_headers(raw_headers: Optional[dict]) -> dict[str, str]:
    headers: dict[str, str] = {}
    if isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            if not k or v is None:
                continue
            ks = str(k).strip()
            vs = str(v).strip()
            if not ks or not vs:
                continue
            if ks.lower() in _STREAM_STRIPPED_HEADERS:
                continue
            headers[ks] = vs
    if not any(k.lower() == "user-agent" for k in headers):
        headers["User-Agent"] = _STREAM_DEFAULT_UA
    return headers


def _extract_stream_info_from_ytdlp_json(raw_stdout: str) -> Optional[dict]:
    """Extrait l'URL audio directe et les http_headers associés depuis la sortie JSON de yt-dlp."""
    lines = [line.strip() for line in (raw_stdout or "").splitlines() if line.strip().startswith("{")]
    if not lines:
        return None
    data = json.loads(lines[-1])
    if not isinstance(data, dict):
        return None

    stream_url = data.get("url")
    merged_headers: dict[str, str] = {}
    if isinstance(data.get("http_headers"), dict):
        merged_headers.update(data["http_headers"])

    if not stream_url:
        req_formats = data.get("requested_formats")
        if isinstance(req_formats, list) and req_formats:
            chosen = next(
                (
                    fmt
                    for fmt in req_formats
                    if isinstance(fmt, dict)
                    and fmt.get("url")
                    and fmt.get("acodec") not in (None, "none")
                    and fmt.get("vcodec") in (None, "none")
                ),
                None,
            ) or next((fmt for fmt in req_formats if isinstance(fmt, dict) and fmt.get("url")), None)
            if chosen:
                stream_url = chosen.get("url")
                if isinstance(chosen.get("http_headers"), dict):
                    merged_headers.update(chosen["http_headers"])

    if not stream_url or not str(stream_url).startswith("http"):
        return None

    return {
        "url": str(stream_url),
        "headers": _sanitize_stream_headers(merged_headers),
        "ext": str(data.get("ext") or "").strip().lower(),
        "acodec": str(data.get("acodec") or "").strip().lower(),
        "vcodec": str(data.get("vcodec") or "").strip().lower(),
    }


def _build_ytdlp_stream_base_args(include_cookies: bool = True) -> list[str]:
    # web_music,web fournit des URLs Google Video réellement accessibles en HTTP 206 OK
    # (contrairement au client par défaut sans PO token qui retourne 403).
    # Si Google Video renvoie du video/mp4 (format 18), stream_track_endpoint le convertit
    # localement en WebM/Opus natif Electron via ffmpeg embarqué.
    args = [
        YT_DLP_PATH,
        "-4",
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "--extractor-args",
        "youtube:player_client=web_music,web",
        "-f",
        "ba[vcodec=none][acodec^=opus]/251/250/249/ba/140/b",
    ]
    if include_cookies:
        effective_cookies = get_effective_cookies_file()
        if effective_cookies:
            args += ["--cookies", str(effective_cookies)]
    return args


async def _fetch_audio_stream_url_via_ytdlp(video_id: str) -> Optional[dict]:
    attempts = [True, False] if get_effective_cookies_file() else [False]
    last_err = ""
    for use_cookies in attempts:
        cmd = _build_ytdlp_stream_base_args(include_cookies=use_cookies)
        cmd += ["-j", f"https://www.youtube.com/watch?v={video_id}"]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=25.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            raise
        raw = stdout.decode("utf-8", errors="ignore").strip()
        extracted = None
        try:
            extracted = _extract_stream_info_from_ytdlp_json(raw)
        except json.JSONDecodeError:
            extracted = None

        if extracted:
            return extracted

        last_err = stderr.decode("utf-8", errors="ignore").strip()
        if use_cookies:
            logger.warning(f"Extraction audio avec cookies échouée pour {video_id}, tentative sans cookies...")

    if last_err:
        logger.warning(f"Flux audio introuvable pour {video_id}: {last_err}")
    return None


def _consume_abandoned_task_exception(task: asyncio.Task) -> None:
    if task.cancelled():
        return
    try:
        task.exception()
    except Exception:
        pass


async def resolve_audio_stream_url(video_id: str, force_refresh: bool = False) -> Optional[dict]:
    """
    Résout l'URL audio directe + headers Google Video pour un video_id via yt-dlp.
    Protégé par single-flight : deux appels concurrents sur le même video_id
    (ex. prefetch + clic immédiat) ne lancent qu'un seul sous-processus yt-dlp.
    """
    vid = (video_id or "").strip()
    if not _is_valid_youtube_video_id(vid):
        raise ValueError("Identifiant vidéo YouTube invalide (attendu : ID vidéo de 11 caractères).")

    if force_refresh:
        _cache_delete_stream_entry(vid)
    else:
        cached = _cache_get_stream_entry(vid)
        if cached:
            return cached

    current_loop = asyncio.get_running_loop()
    existing_task = _inflight_stream_resolutions.get(vid)
    if (
        not force_refresh
        and existing_task is not None
        and not existing_task.done()
        and existing_task.get_loop() is current_loop
    ):
        res = await asyncio.shield(existing_task)
        if not res:
            return None
        return {
            "url": res["url"],
            "headers": dict(res.get("headers") or {}),
            "expires_at": res["expires_at"],
            "ext": res.get("ext", ""),
            "acodec": res.get("acodec", ""),
            "vcodec": res.get("vcodec", ""),
        }

    async def _runner() -> Optional[dict]:
        extracted = await _fetch_audio_stream_url_via_ytdlp(vid)
        if not extracted:
            return None
        return _cache_set_stream_entry(
            vid,
            extracted["url"],
            extracted.get("headers"),
            ext=extracted.get("ext", ""),
            acodec=extracted.get("acodec", ""),
            vcodec=extracted.get("vcodec", ""),
        )

    task = asyncio.create_task(_runner())
    task.add_done_callback(_consume_abandoned_task_exception)
    _inflight_stream_resolutions[vid] = task

    try:
        res = await asyncio.shield(task)
        if not res:
            return None
        return {
            "url": res["url"],
            "headers": dict(res.get("headers") or {}),
            "expires_at": res["expires_at"],
            "ext": res.get("ext", ""),
            "acodec": res.get("acodec", ""),
            "vcodec": res.get("vcodec", ""),
        }
    finally:
        if task.done() and _inflight_stream_resolutions.get(vid) is task:
            _inflight_stream_resolutions.pop(vid, None)
        elif not task.done():
            def _cleanup(done_task: asyncio.Task, key: str = vid) -> None:
                if _inflight_stream_resolutions.get(key) is done_task:
                    _inflight_stream_resolutions.pop(key, None)
            task.add_done_callback(_cleanup)


@router.post("/api/stream/prefetch")
async def prefetch_stream_track_endpoint(payload: StreamPrefetchRequest):
    """
    Pré-résout en tâche de fond l'URL directe d'une piste audio (concurrence limitée à 2).
    Retourne immédiatement 202 avec {"status": "cached" | "queued"}.
    """
    video_id = (payload.video_id or "").strip()
    if not _is_valid_youtube_video_id(video_id):
        raise HTTPException(
            status_code=400,
            detail="Identifiant vidéo YouTube invalide (attendu : ID vidéo de 11 caractères, chaînes et playlists refusées).",
        )

    if _find_preview_disk_cache(video_id) is not None or _cache_get_stream_entry(video_id) is not None:
        return JSONResponse(status_code=202, content={"status": "cached", "video_id": video_id})

    current_loop = asyncio.get_running_loop()
    existing_task = _inflight_stream_resolutions.get(video_id)
    if (
        (existing_task is not None and not existing_task.done() and existing_task.get_loop() is current_loop)
        or video_id in _queued_prefetch_ids
    ):
        return JSONResponse(status_code=202, content={"status": "queued", "video_id": video_id})

    _queued_prefetch_ids.add(video_id)

    async def _prefetch_worker() -> None:
        try:
            async with _get_prefetch_semaphore():
                if _find_preview_disk_cache(video_id) is not None or _cache_get_stream_entry(video_id) is not None:
                    return
                await resolve_audio_stream_url(video_id)
        except Exception as e:
            logger.debug(f"[Prefetch] Échec pré-résolution {video_id}: {e}")
        finally:
            _queued_prefetch_ids.discard(video_id)

    bg_task = asyncio.create_task(_prefetch_worker())
    _prefetch_bg_tasks.add(bg_task)
    bg_task.add_done_callback(_prefetch_bg_tasks.discard)
    return JSONResponse(status_code=202, content={"status": "queued", "video_id": video_id})


def _build_upstream_headers(base_headers: Optional[dict], range_header: Optional[str]) -> dict[str, str]:
    headers = _sanitize_stream_headers(base_headers)
    # Crucial pour Google Video : sans Range, les flux audio YouTube retournent 403 Forbidden
    headers["Range"] = range_header or "bytes=0-"
    return headers


@router.get("/api/stream")
async def stream_track_endpoint(request: Request, id: str = Query(..., min_length=1)):
    """
    Diffuse le flux audio direct d'un morceau YouTube Music pour la pré-écoute dans le lecteur intégré.
    Proxifie le flux vers 127.0.0.1 pour éliminer la censure CORS du Web Audio API (égaliseur / visualiseur).
    """
    video_id = id.strip()
    if not _is_valid_youtube_video_id(video_id):
        raise HTTPException(
            status_code=400,
            detail="Identifiant vidéo YouTube invalide (attendu : ID vidéo de 11 caractères, chaînes et playlists refusées).",
        )

    # 1. Vérifier si le morceau ou clip est déjà présent dans le cache disque
    disk_hit = _find_preview_disk_cache(video_id)
    if disk_hit is not None:
        cached_path, mtype = disk_hit
        return FileResponse(
            path=str(cached_path),
            media_type=mtype,
            filename=cached_path.name,
            headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
                "Cache-Control": "no-cache",
            },
        )

    # 2. Récupérer l'URL directe du flux audio et ses http_headers (cache LRU + single-flight)
    was_cached = _cache_get_stream_entry(video_id) is not None
    try:
        stream_entry = await resolve_audio_stream_url(video_id)
    except asyncio.TimeoutError:
        logger.error(f"Timeout (25s) lors de l'extraction audio de {video_id}")
        raise HTTPException(status_code=504, detail="Délai d'attente dépassé pour l'extraction audio.")
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Erreur d'extraction audio {video_id}: {e}")
        raise HTTPException(status_code=500, detail=f"Erreur d'extraction audio : {str(e)}")

    if not stream_entry or not stream_entry.get("url"):
        raise HTTPException(status_code=404, detail="Flux audio introuvable.")

    stream_url = stream_entry["url"]
    range_header = request.headers.get("range")
    upstream_headers = _build_upstream_headers(stream_entry.get("headers"), range_header)

    # 3. Proxification locale HTTP avec pool partagé et transmission transparente des plages (Range/Seeking)
    client = get_stream_http_client()
    resp = None
    try:
        req = client.build_request("GET", stream_url, headers=upstream_headers)
        resp = await client.send(req, stream=True)

        # Si une URL issue du cache a expiré ou a été rejetée (ex: 403 Forbidden), invalider et renouveler une fois
        if resp.status_code >= 400 and was_cached:
            logger.warning(f"URL de flux audio expirée/rejetée ({resp.status_code}) pour {video_id}, renouvellement...")
            await resp.aclose()
            resp = None
            try:
                fresh_entry = await resolve_audio_stream_url(video_id, force_refresh=True)
            except Exception as refresh_err:
                logger.warning(f"Échec renouvellement URL audio {video_id}: {refresh_err}")
                fresh_entry = None
            if fresh_entry and fresh_entry.get("url"):
                stream_entry = fresh_entry
                stream_url = fresh_entry["url"]
                fresh_headers = _build_upstream_headers(fresh_entry.get("headers"), range_header)
                req = client.build_request("GET", stream_url, headers=fresh_headers)
                resp = await client.send(req, stream=True)

        # Repli ultime infaillible : si le flux direct Google Video échoue encore (code >= 400), diffuser via pipe yt-dlp
        if resp is None or resp.status_code >= 400:
            code = resp.status_code if resp is not None else "unavailable"
            logger.warning(f"Repli sur streaming yt-dlp direct pour {video_id} (code {code})")
            if resp is not None:
                await resp.aclose()
                resp = None
            dlp_cmd = _build_ytdlp_stream_base_args(include_cookies=True)
            dlp_cmd += ["-o", "-", f"https://www.youtube.com/watch?v={video_id}"]
            dlp_proc = await asyncio.create_subprocess_exec(
                *dlp_cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )

            async def aiter_dlp_stream():
                try:
                    while True:
                        chunk = await asyncio.wait_for(dlp_proc.stdout.read(32 * 1024), timeout=45.0)
                        if not chunk:
                            break
                        yield chunk
                finally:
                    try:
                        dlp_proc.kill()
                    except Exception:
                        pass
                    try:
                        await dlp_proc.wait()
                    except Exception:
                        pass

            dlp_headers = {
                "Accept-Ranges": "bytes",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
                "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
                "Pragma": "no-cache",
                "Expires": "0",
            }
            return StreamingResponse(
                aiter_dlp_stream(),
                status_code=200,
                media_type="audio/webm",
                headers=dlp_headers,
            )

        resp_headers = {
            "Accept-Ranges": "bytes",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
            "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        }
        for h in ["content-range", "content-length", "content-type"]:
            if h in resp.headers:
                resp_headers[h.title()] = resp.headers[h]

        raw_ct = str(resp.headers.get("content-type") or "").strip().lower()
        stream_ext = str(stream_entry.get("ext") or "").strip().lower()
        if not raw_ct or raw_ct == "application/octet-stream" or (raw_ct == "video/webm" and stream_ext == "webm"):
            media_type = "audio/webm" if stream_ext in ("", "webm", "opus") else ("audio/mp4" if stream_ext in ("m4a", "mp4") else "audio/webm")
            resp_headers["Content-Type"] = media_type
        else:
            media_type = resp.headers.get("content-type", "audio/webm")

        # Si Google Video retourne un flux MP4/H.264/AAC (ex. format 18) incompatible avec Electron <audio>,
        # convertir localement en WebM/Opus via ffmpeg embarqué + cache preview disque (seek Range natif).
        if _needs_electron_audio_transcode(media_type, stream_entry):
            resp_for_tc = resp
            resp = None
            cached_webm = await _transcode_upstream_to_preview_webm(
                video_id=video_id,
                stream_url=stream_url,
                base_headers=stream_entry.get("headers"),
                initial_resp=resp_for_tc,
            )
            return FileResponse(
                path=str(cached_webm),
                media_type="audio/webm",
                filename=cached_webm.name,
                headers={
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
                    "Cache-Control": "no-cache",
                },
            )

        resp_to_close = resp
        resp = None

        async def aiter_stream():
            try:
                async for chunk in resp_to_close.aiter_bytes(chunk_size=32 * 1024):
                    yield chunk
            finally:
                await resp_to_close.aclose()

        return StreamingResponse(
            aiter_stream(),
            status_code=resp_to_close.status_code,
            media_type=media_type,
            headers=resp_headers,
            background=BackgroundTask(resp_to_close.aclose),
        )
    except Exception as e:
        if resp is not None:
            try:
                await resp.aclose()
            except Exception:
                pass
        logger.error(f"Erreur proxy streaming audio {video_id}: {e}")
        raise HTTPException(status_code=502, detail=f"Erreur passerelle audio : {str(e)}")


@router.get("/api/video/stream")
async def stream_video_endpoint(id: str = Query(..., min_length=1)):
    """
    Récupère ou diffuse le flux vidéo/audio d'un clip en format WebM haute qualité
    pour le lecteur vidéo natif HTML5 intégré (évite les blocages YouTube Error 150).
    """
    video_id = id.strip()
    if not _is_valid_youtube_video_id(video_id):
        raise HTTPException(status_code=400, detail="Identifiant média invalide.")
    preview_dir = Path(PREVIEW_CACHE_DIR)
    preview_dir.mkdir(parents=True, exist_ok=True)
    cache_file = preview_dir / f"{video_id}.video.webm"
    part_file = preview_dir / f".{video_id}.{os.getpid()}_{time.time_ns()}.video.webm.part"

    # 1. Si le clip a déjà été entièrement téléchargé et mis en cache
    if cache_file.exists() and cache_file.stat().st_size > 50000:
        return FileResponse(
            path=str(cache_file),
            media_type="video/webm",
            filename=f"{video_id}.video.webm"
        )

    # 2. Diffusion à la volée avec yt-dlp + ffmpeg
    cmd = [
        YT_DLP_PATH,
        "-4",
        "--no-warnings",
        "-f", "bv*[height<=720][ext=webm]+ba[ext=webm]/b[height<=720][ext=webm]/bv*[height<=720]+ba/b",
        "--merge-output-format", "webm",
        "-o", "-",
        "--quiet",
        f"https://www.youtube.com/watch?v={video_id}"
    ]
    if Path(FFMPEG_PATH).exists():
        cmd.insert(2, "--ffmpeg-location")
        cmd.insert(3, str(FFMPEG_PATH))

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL
        )

        async def iter_video_stream():
            completed = False
            try:
                with open(part_file, "wb") as f_out:
                    while True:
                        chunk = await asyncio.wait_for(proc.stdout.read(64 * 1024), timeout=45.0)
                        if not chunk:
                            break
                        f_out.write(chunk)
                        yield chunk
                completed = True
            except (asyncio.CancelledError, GeneratorExit):
                pass
            finally:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    await proc.wait()
                except Exception:
                    pass
                if completed and part_file.exists() and part_file.stat().st_size > 50000:
                    try:
                        if not cache_file.exists():
                            part_file.replace(cache_file)
                        else:
                            part_file.unlink(missing_ok=True)
                    except Exception:
                        try:
                            part_file.unlink(missing_ok=True)
                        except Exception:
                            pass
                elif part_file.exists():
                    try:
                        part_file.unlink(missing_ok=True)
                    except Exception:
                        pass

        return StreamingResponse(
            iter_video_stream(),
            media_type="video/webm",
            headers={
                "Accept-Ranges": "none",
                "Cache-Control": "no-cache"
            }
        )
    except Exception as e:
        logger.error(f"Erreur streaming vidéo : {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/api/audio/stream-local")
async def stream_local_audio_endpoint(request: Request, path: str = Query(..., min_length=1)):
    """
    Diffuse un fichier audio local (collection ou temporaire) avec support natif
    du saut temporel (HTTP Range bytes) pour le lecteur audio intégré.
    """
    clean_p = path.strip()
    if not clean_p:
        raise HTTPException(status_code=400, detail="Chemin de fichier audio requis.")

    p = Path(clean_p)
    if not p.is_file():
        raise HTTPException(status_code=404, detail="Fichier audio introuvable.")

    if not _is_safe_audio_path(p):
        raise HTTPException(status_code=403, detail="Accès non autorisé en dehors des dossiers musicaux configurés.")

    ext = p.suffix.lower()
    media_type = AUDIO_MIME_TYPES.get(ext, "audio/mp4")
    file_size = p.stat().st_size

    range_header = request.headers.get("Range")
    if range_header:
        range_match = re.match(r"^bytes=(\d+)-(\d*)$", range_header.strip())
        if range_match:
            start = int(range_match.group(1))
            end_str = range_match.group(2)
            end = int(end_str) if end_str else file_size - 1
            if start >= file_size or end >= file_size or start > end:
                raise HTTPException(
                    status_code=416,
                    detail="Requested range not satisfiable",
                    headers={"Content-Range": f"bytes */{file_size}"}
                )

            chunk_size = end - start + 1

            def iter_file_chunk():
                with open(p, "rb") as f:
                    f.seek(start)
                    remaining = chunk_size
                    buf_size = 64 * 1024
                    while remaining > 0:
                        chunk = f.read(min(remaining, buf_size))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                        yield chunk

            headers = {
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(chunk_size),
                "Content-Type": media_type
            }
            return StreamingResponse(iter_file_chunk(), status_code=206, headers=headers)

    return FileResponse(
        path=str(p),
        media_type=media_type,
        filename=p.name,
        headers={"Accept-Ranges": "bytes", "Content-Length": str(file_size)}
    )


@router.get("/api/audio/stream")
async def stream_audio_universal_endpoint(
    request: Request,
    path: Optional[str] = Query(None),
    video_id: Optional[str] = Query(None),
    id: Optional[str] = Query(None)
):
    """
    Point d'entrée universel de streaming audio pour SoundStash.
    - Si 'path' est spécifié : diffuse le fichier audio local (collection ou temporaire).
    - Si 'video_id' ou 'id' est spécifié : diffuse le flux audio en ligne YouTube Music.
    """
    if path and path.strip():
        return await stream_local_audio_endpoint(request, path=path.strip())
    vid = (video_id or id or "").strip()
    if vid:
        return await stream_track_endpoint(request, id=vid)
    raise HTTPException(status_code=400, detail="Paramètre 'path' ou 'id'/'video_id' requis pour la diffusion audio.")


@router.get("/api/audio/cover")
async def get_local_album_cover_endpoint(request: Request, path: str = Query(..., min_length=1)):
    """
    Renvoie la pochette d'un album local (cover.jpg, folder.jpg, etc.)
    ou le placeholder SVG si aucune image n'est présente.
    Revalidation HTTP temps réel pour affichage instantané sans cache périmé.
    """
    clean_p = path.strip()
    if not clean_p:
        raise HTTPException(status_code=400, detail="Chemin d'album requis.")

    p = Path(clean_p)
    if not p.is_dir() and p.is_file():
        p = p.parent

    if not _is_safe_audio_path(p):
        raise HTTPException(status_code=403, detail="Accès non autorisé.")

    placeholder = FRONTEND_DIR / "placeholder-cover.svg"
    if not placeholder.is_file():
        placeholder = FRONTEND_DIR / "placeholder-cover.png"

    placeholder_headers = {"Cache-Control": "no-cache, must-revalidate", "Pragma": "no-cache"}

    if not p.is_dir():
        if placeholder.is_file():
            return FileResponse(path=str(placeholder), media_type="image/svg+xml" if placeholder.suffix == ".svg" else "image/png", headers=placeholder_headers)
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable.")

    cover_search_dirs = [p]
    if DISC_SUBFOLDER_RE.match(p.name) and p.parent != p and p.parent.is_dir() and _is_safe_audio_path(p.parent):
        cover_search_dirs.append(p.parent)

    for search_dir in cover_search_dirs:
        for cover_name in ("cover.jpg", "cover.png", "cover.jpeg", "folder.jpg", "folder.png", "front.jpg", "front.png"):
            candidate = search_dir / cover_name
            if candidate.is_file() and candidate.stat().st_size > 0:
                m_type = "image/png" if candidate.suffix.lower() == ".png" else "image/jpeg"
                return _serve_cover_file(request, candidate, m_type)

    # Vérifier s'il existe une autre image dans le dossier (ou dossier parent album si sous-dossier CD <N>)
    for search_dir in cover_search_dirs:
        try:
            loose_images = [f for f in search_dir.iterdir() if f.is_file() and f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}]
            if loose_images:
                best_img = loose_images[0]
                m_type = "image/png" if best_img.suffix.lower() == ".png" else "image/jpeg"
                return _serve_cover_file(request, best_img, m_type)
        except Exception:
            pass

    # Si aucun fichier image n'est présent, tenter d'extraire la pochette intégrée depuis un fichier audio
    try:
        audio_files = _collect_album_media_files(p, AUDIO_EXTENSIONS)
        if audio_files:
            target_cover = p / "cover.jpg"
            for af in audio_files:
                if extract_embedded_cover(af, target_cover):
                    # Actualiser le statut has_cover dans library_indexer
                    p_str = str(p.resolve())
                    for alb in library_indexer.albums:
                        if alb.path == str(p) or str(Path(alb.path).resolve()) == p_str:
                            alb.cover_file = str(target_cover)
                    return _serve_cover_file(request, target_cover, "image/jpeg")
    except Exception as e:
        logger.warning(f"Erreur extraction à la volée pochette intégrée pour {p}: {e}")

    # Si toujours aucune image, vérifier s'il existe une vidéo correspondante pour cet album / single
    try:
        audio_files = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
        target_cover = p / "cover.jpg"
        matched_video: Optional[Path] = None

        # 1. Vérifier si une vidéo est présente directement dans le dossier
        local_vids = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() in VIDEO_EXTENSIONS]
        if local_vids:
            matched_video = local_vids[0]

        # 2. Chercher dans la vidéothèque locale (Mes Vidéos)
        if not matched_video:
            v_dir = video_indexer.get_video_dir()
            candidate_artists = [p.parent.name, p.name]
            for cand_art in candidate_artists:
                cand_v_dir = v_dir / cand_art
                if cand_v_dir.exists() and cand_v_dir.is_dir():
                    v_files = [f for f in cand_v_dir.iterdir() if f.is_file() and f.suffix.lower() in VIDEO_EXTENSIONS]
                    if v_files:
                        # Chercher d'abord une correspondance avec le nom d'un des fichiers audio
                        for af in audio_files:
                            stem_lower = af.stem.lower()
                            for vf in v_files:
                                vf_stem_lower = vf.stem.lower()
                                if vf_stem_lower in stem_lower or stem_lower in vf_stem_lower:
                                    matched_video = vf
                                    break
                            if matched_video:
                                break
                        # Sinon prendre la première vidéo de cet artiste
                        if not matched_video:
                            matched_video = v_files[0]
                if matched_video:
                    break

        if matched_video:
            thumb = video_indexer.get_thumbnail_path(matched_video)
            if thumb and thumb.exists() and thumb.suffix.lower() != ".svg":
                # Génération de la pochette collector 1:1 avec le macaron 'Hype Sticker'
                target_artist = p.parent.name if p.name.lower() in {"singles & rips", "singles", "singles and rips"} else p.name
                generate_rip_audio_cover(thumb, target_cover, artist_name=target_artist, subtitle="Single Vidéo")

                # Intégrer également la pochette dans les fichiers audio sans image avec Kid3
                if target_cover.exists():
                    audio_for_embed = _collect_album_media_files(p, AUDIO_EXTENSIONS)
                    embed_cover_with_kid3(audio_for_embed, target_cover, timeout=15)
                # Actualiser library_indexer
                p_str = str(p.resolve())
                for alb in library_indexer.albums:
                    if alb.path == str(p) or str(Path(alb.path).resolve()) == p_str:
                        alb.cover_file = str(target_cover)
                return _serve_cover_file(request, target_cover, "image/jpeg")
    except Exception as e:
        logger.warning(f"Erreur recherche vidéo pour pochette audio {p}: {e}")

    if placeholder.is_file():
        return FileResponse(path=str(placeholder), media_type="image/svg+xml" if placeholder.suffix == ".svg" else "image/png", headers=placeholder_headers)
    raise HTTPException(status_code=404, detail="Pochette introuvable.")


@router.get("/api/cover")
async def get_cover_image(request: Request, path: str = Query(...)):
    if not path.strip():
        raise HTTPException(status_code=400, detail="Chemin requis.")
    target = Path(path).resolve()
    if not _is_safe_audio_path(target):
        raise HTTPException(status_code=403, detail="Accès refusé.")
        
    if target.exists() and target.is_file():
        m_type = "image/png" if target.suffix.lower() == ".png" else "image/jpeg"
        return _serve_cover_file(request, target, m_type)
    if target.exists() and target.is_dir():
        return await get_local_album_cover_endpoint(request, path=str(target))
    raise HTTPException(status_code=404, detail="Image de couverture introuvable")


_COVER_CACHE = {}


_COVER_CACHE_MAX = 300


@router.get("/api/proxy-cover")
async def proxy_cover_image(url: str = Query(...)):
    """
    Relais mandataire sécurisé pour les miniatures Google CDN/YouTube Music.
    Permet de contourner les blocages de Referer ou les erreurs 429 du CDN Google.
    """
    parsed = urllib.parse.urlparse((url or "").strip())
    host = (parsed.hostname or "").lower()
    allowed_domains = ("googleusercontent.com", "ytimg.com", "ggpht.com", "youtube.com")
    if (
        parsed.scheme != "https"
        or parsed.username
        or parsed.password
        or not host
        or not any(host == d or host.endswith(f".{d}") for d in allowed_domains)
    ):
        raise HTTPException(status_code=400, detail="URL d'image non autorisée")

    if url in _COVER_CACHE:
        content_bytes, content_type = _COVER_CACHE[url]
        return Response(
            content=content_bytes,
            media_type=content_type,
            headers={"Cache-Control": "public, max-age=86400"}
        )

    try:
        clean_headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
            "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        }
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            resp = await client.get(url, headers=clean_headers)
            if resp.status_code == 200:
                content_type = resp.headers.get("content-type", "image/jpeg")
                content = resp.content
                if len(_COVER_CACHE) >= _COVER_CACHE_MAX:
                    first_key = next(iter(_COVER_CACHE))
                    del _COVER_CACHE[first_key]
                _COVER_CACHE[url] = (content, content_type)
                return Response(
                    content=content,
                    media_type=content_type,
                    headers={"Cache-Control": "public, max-age=86400"}
                )
            else:
                if "=w544-h544-" in url:
                    fallback_url = url.replace("=w544-h544-", "=w226-h226-")
                    resp_fb = await client.get(fallback_url, headers=clean_headers)
                    if resp_fb.status_code == 200:
                        content_type = resp_fb.headers.get("content-type", "image/jpeg")
                        content = resp_fb.content
                        if len(_COVER_CACHE) >= _COVER_CACHE_MAX:
                            first_key = next(iter(_COVER_CACHE))
                            del _COVER_CACHE[first_key]
                        _COVER_CACHE[url] = (content, content_type)
                        return Response(
                            content=content,
                            media_type=content_type,
                            headers={"Cache-Control": "public, max-age=86400"}
                        )
                raise HTTPException(status_code=resp.status_code, detail="Erreur chargement image CDN")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Échec du relais d'image : {str(e)}")


@router.get("/api/album/search-covers")
async def search_album_covers_endpoint(
    artist: Optional[str] = Query(None),
    album: Optional[str] = Query(None),
    query: Optional[str] = Query(None)
):
    """
    Recherche multi-sources de pochettes d'albums officielles HD :
    1. Apple Music / iTunes (haute résolution studio 1200x1200bb)
    2. Deezer API (haute résolution studio 1000x1000)
    3. YouTube Music (Innertube HD)
    """
    search_q = (query or "").strip()
    if not search_q:
        art = (artist or "").strip()
        alb = (album or "").strip()
        search_q = f"{art} {alb}".strip()
    if not search_q:
        raise HTTPException(status_code=400, detail="Terme de recherche d'album requis.")

    candidates = []
    seen_urls = set()

    clean_headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
    }

    async def _fetch_itunes():
        res_list = []
        for country in ["FR", "US"]:
            try:
                url = f"https://itunes.apple.com/search?term={urllib.parse.quote(search_q)}&entity=album&country={country}&limit=5"
                async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
                    resp = await client.get(url, headers=clean_headers)
                    if resp.status_code == 200:
                        data = resp.json()
                        for r in data.get("results", []):
                            thumb = (r.get("artworkUrl100") or "").replace("100x100bb", "1200x1200bb")
                            if thumb and thumb not in seen_urls:
                                seen_urls.add(thumb)
                                res_list.append({
                                    "title": r.get("collectionName", ""),
                                    "artist": r.get("artistName", ""),
                                    "year": (r.get("releaseDate") or "")[:4],
                                    "track_count": r.get("trackCount"),
                                    "thumbnail": thumb,
                                    "source": "Apple Music",
                                    "badge": "Apple Music (1200×1200)"
                                })
            except Exception as e:
                logger.debug(f"Erreur recherche iTunes ({country}) : {e}")
        return res_list

    async def _fetch_deezer():
        res_list = []
        try:
            url = f"https://api.deezer.com/search/album?q={urllib.parse.quote(search_q)}&limit=5"
            async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
                resp = await client.get(url, headers=clean_headers)
                if resp.status_code == 200:
                    data = resp.json()
                    for r in data.get("data", []):
                        thumb = r.get("cover_xl") or r.get("cover_big")
                        if thumb and thumb not in seen_urls:
                            seen_urls.add(thumb)
                            res_list.append({
                                "title": r.get("title", ""),
                                "artist": r.get("artist", {}).get("name", ""),
                                "year": (r.get("release_date") or "")[:4] if r.get("release_date") else "",
                                "track_count": r.get("nb_tracks"),
                                "thumbnail": thumb,
                                "source": "Deezer",
                                "badge": "Deezer HD (1000×1000)"
                            })
        except Exception as e:
            logger.debug(f"Erreur recherche Deezer : {e}")
        return res_list

    async def _fetch_ytm():
        res_list = []
        try:
            raw_results = await search_ytm_innertube(query=search_q, filter_type="album")
            items = raw_results.get("results", []) or raw_results.get("items", [])
            for item in items:
                thumb = item.get("thumbnail") or item.get("cover_url") or ""
                if thumb and "googleusercontent.com" in thumb:
                    hi_res_thumb = re.sub(r'=w\d+-h\d+[^=]*$', '=w800-h800-l90-rj', thumb)
                    if not hi_res_thumb.endswith("=w800-h800-l90-rj"):
                        hi_res_thumb = f"{thumb}=w800-h800-l90-rj" if "=" not in thumb else re.sub(r'=[^=]+$', '=w800-h800-l90-rj', thumb)
                else:
                    hi_res_thumb = thumb

                if hi_res_thumb and hi_res_thumb not in seen_urls:
                    seen_urls.add(hi_res_thumb)
                    res_list.append({
                        "title": item.get("title", ""),
                        "artist": item.get("artist", ""),
                        "year": item.get("year", ""),
                        "track_count": item.get("track_count"),
                        "thumbnail": hi_res_thumb,
                        "source": "YouTube Music",
                        "badge": "YouTube Music"
                    })
        except Exception as e:
            logger.debug(f"Erreur recherche YTM : {e}")
        return res_list

    # Lancement parallèle ultra-rapide des 3 sources
    results = await asyncio.gather(_fetch_itunes(), _fetch_deezer(), _fetch_ytm(), return_exceptions=True)

    for r in results:
        if isinstance(r, list):
            candidates.extend(r)

    return {"query": search_q, "candidates": candidates, "total": len(candidates)}


@router.post("/api/album/apply-cover")
async def apply_album_cover_endpoint(req: ApplyCoverRequest):
    """
    Applique une pochette d'album (depuis une URL ou un fichier local/base64),
    en appliquant strictement la Règle d'Or (Hauteur 100% intégrale, zéro rognage vertical),
    l'enregistre sous 'cover.jpg' en haute qualité 95,
    et l'injecte dans les tags audio de toutes les pistes via Kid3-CLI.
    """
    clean_path = req.album_path.strip()
    if not clean_path:
        raise HTTPException(status_code=400, detail="Chemin d'album requis.")
    p = Path(clean_path).resolve()
    if not p.is_dir():
        raise HTTPException(status_code=404, detail="Dossier d'album introuvable.")
    if not _is_safe_audio_path(p):
        raise HTTPException(status_code=403, detail="Accès non autorisé hors des répertoires configurés.")

    img_bytes = None

    # Option A : Image transmise en Base64 (Glisser-Déposer ou Fichier local sélectionné)
    if req.cover_base64:
        try:
            b64_data = req.cover_base64
            if "," in b64_data:
                b64_data = b64_data.split(",", 1)[1]
            import base64
            img_bytes = base64.b64decode(b64_data)
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Données d'image base64 invalides : {e}")

    # Option B : Image à télécharger depuis une URL officielle (iTunes, Deezer, YTM)
    elif req.cover_url:
        try:
            cover_url = _validate_public_http_url(req.cover_url)
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=f"URL de pochette invalide : {ve}")
        try:
            clean_headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
                "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
            }
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                resp = await client.get(cover_url, headers=clean_headers)
                if resp.status_code != 200 or len(resp.content) < 500:
                    raise HTTPException(status_code=400, detail="Impossible de télécharger l'image depuis l'URL fournie.")
                img_bytes = resp.content
        except HTTPException:
            raise
        except Exception as e:
            logger.warning(f"Erreur téléchargement pochette : {e}")
            raise HTTPException(status_code=500, detail=f"Erreur lors du téléchargement de la pochette : {e}")
    else:
        raise HTTPException(status_code=400, detail="Veuillez fournir une URL ou un fichier image.")

    if not img_bytes:
        raise HTTPException(status_code=400, detail="Aucune donnée d'image reçue.")

    target_cover = p / "cover.jpg"
    from backend.library_sync import suspend_library_watcher

    embed_warnings: list[str] = []
    unsupported_files: list[str] = []

    with suspend_library_watcher():
        try:
            import io
            from PIL import Image

            with Image.open(io.BytesIO(img_bytes)) as im:
                im = im.convert("RGB")
                w, h = im.size
                if w > h:
                    # 16:9 ou paysage -> carré centré sans couper la hauteur (y: 0 -> h)
                    cx = (w - h) // 2
                    sq = im.crop((cx, 0, cx + h, h))
                elif h > w:
                    # Portrait -> redimensionner en largeur vers h sans couper la hauteur
                    sq = im.resize((h, h), Image.Resampling.LANCZOS)
                else:
                    sq = im.copy()

                # Sauvegarde en haute qualité JPEG 95
                sq.save(target_cover, "JPEG", quality=95)

            logger.info(f"Pochette sauvegardée avec succès (Règle d'Or 100% hauteur) : {target_cover} ({target_cover.stat().st_size} octets)")
        except Exception as e:
            logger.error(f"Impossible de traiter/écrire cover.jpg dans {p} : {e}")
            raise HTTPException(status_code=500, detail=f"Erreur traitement de l'image : {e}")

        # Injection dans les tags audio si demandé via Kid3-CLI (action explicite : force=True, y compris Singles & Rips)
        if req.embed_in_tags and Path(KID3_CLI_PATH).exists():
            loop = asyncio.get_event_loop()
            sync_res = await loop.run_in_executor(
                None,
                lambda: sync_album_cover_to_tracks(
                    p,
                    force=True,
                    skip_singles_rips=False,
                    strict=True,
                    consolidate=False,
                ),
            )
            if sync_res.get("error_code") == "FILE_LOCKED":
                logger.warning(f"apply-cover (409 FILE_LOCKED) sur '{p}': {sync_res.get('locked')}")
                raise HTTPException(
                    status_code=409,
                    detail=sync_res.get("message") or "Fichier audio temporairement verrouillé.",
                )
            if sync_res.get("unsupported"):
                unsupported_files = list(sync_res["unsupported"])
                embed_warnings.append(
                    f"Format non supporté pour l'embarquement d'image : {', '.join(unsupported_files[:5])}"
                )
            if sync_res.get("failed"):
                failed_list = list(sync_res["failed"])
                logger.warning(f"apply-cover échec partiel kid3-cli sur '{p}': {failed_list}")
                embed_warnings.append(
                    f"Échec d'embarquement sur : {', '.join(failed_list[:5])}"
                )
            if sync_res.get("updated"):
                logger.info(f"Pochette injectée dans les tags de {len(sync_res['updated'])} fichier(s) via Kid3.")

        # Marquer la jaquette comme normalisée (Règle d'or)
        marker = p / ".cover_normalized"
        try:
            marker.touch()
        except Exception:
            pass

    # Mettre à jour l'indexothèque en mémoire et cache
    cov_mtime = target_cover.stat().st_mtime if target_cover.exists() else time.time()
    for alb in library_indexer.albums:
        if alb.path == str(p) or Path(alb.path).resolve() == p:
            alb.cover_file = str(target_cover)
            alb.mtime = cov_mtime
    library_indexer._save_to_cache()
    invalidate_album_cache(p)

    try:
        dispatch_library_updated()
    except Exception:
        pass

    payload = {
        "success": True,
        "album_path": str(p),
        "cover_url": _build_cover_url(p, str(target_cover), cov_mtime),
    }
    if embed_warnings:
        payload["embed_warnings"] = embed_warnings
    if unsupported_files:
        payload["unsupported_files"] = unsupported_files
    return payload


@router.post("/api/library/extract-embedded-covers")
async def extract_embedded_covers_endpoint(source: str = Query("library")):
    """
    Parcourt l'ensemble des albums indexés (ou temporaires) qui n'ont pas de jaquette disque
    et extrait leur pochette intégrée en multi-threading avec notifications temps réel.
    """
    cover_names_set = {"cover.jpg", "cover.png", "cover.jpeg", "folder.jpg", "folder.png", "front.jpg", "front.png"}
    target_albums = []

    if source == "library":
        for alb in list(library_indexer.albums):
            alb_p = Path(alb.path)
            if not alb_p.is_dir():
                continue
            has_cov = any((alb_p / cname).is_file() for cname in cover_names_set)
            if not has_cov:
                target_albums.append((alb, alb_p))
    else:
        temp_dirs = []
        if config.temp_download_dir and os.path.isdir(config.temp_download_dir):
            temp_dirs.append(Path(config.temp_download_dir))
        if Path(TEMP_DOWNLOAD_DIR).exists() and Path(TEMP_DOWNLOAD_DIR).resolve() not in [d.resolve() for d in temp_dirs]:
            temp_dirs.append(Path(TEMP_DOWNLOAD_DIR))
        seen = set()
        for t_dir in temp_dirs:
            for item in t_dir.iterdir():
                if item.is_dir() and not item.name.startswith(".") and item.name.lower() not in RESERVED_TEMP_SCAN_EXCLUDES:
                    p_str = str(item.resolve())
                    if p_str in seen:
                        continue
                    seen.add(p_str)
                    has_cov = any((item / cname).is_file() for cname in cover_names_set)
                    if not has_cov:
                        target_albums.append((None, item))

    total = len(target_albums)
    if total == 0:
        if source == "library":
            try:
                library_indexer._save_to_cache()
            except Exception:
                pass
        await ws_manager.broadcast({
            "type": "cover_extraction_completed",
            "extracted_count": 0,
            "total": 0
        })
        return {
            "success": True,
            "total": 0,
            "total_without_cover_file": 0,
            "extracted_count": 0,
            "remaining": 0,
            "message": "Toutes les jaquettes sont déjà présentes."
        }

    extracted_count = 0
    completed_count = 0
    loop = asyncio.get_event_loop()
    executor = ThreadPoolExecutor(max_workers=4)

    async def _extract_one(alb_obj, album_dir):
        res_cov = await loop.run_in_executor(executor, consolidate_album_cover, album_dir)
        return alb_obj, album_dir, res_cov

    try:
        tasks = [asyncio.create_task(_extract_one(alb_obj, album_dir)) for alb_obj, album_dir in target_albums]
        for coro in asyncio.as_completed(tasks):
            alb_obj, album_dir, res_cov = await coro
            completed_count += 1
            if res_cov and Path(res_cov).is_file():
                extracted_count += 1
                if alb_obj:
                    alb_obj.cover_file = str(res_cov)

            album_label = (alb_obj.album or alb_obj.title) if alb_obj else album_dir.name
            await ws_manager.broadcast({
                "type": "cover_extraction_progress",
                "extracted": completed_count,
                "total": total,
                "album": album_label
            })
    finally:
        executor.shutdown(wait=False)

    if source == "library" and extracted_count > 0:
        try:
            library_indexer._save_to_cache()
        except Exception as e:
            logger.warning(f"Erreur sauvegarde cache indexothèque après extraction jaquettes: {e}")

    await ws_manager.broadcast({
        "type": "cover_extraction_completed",
        "extracted_count": extracted_count,
        "total": total
    })

    return {
        "success": True,
        "total": total,
        "total_without_cover_file": total,
        "extracted_count": extracted_count,
        "remaining": total - extracted_count
    }
