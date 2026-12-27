"""
Serveur de Télécommande Mobile LAN isolé et sécurisé pour SoundStash v8.0.

Architecture de sécurité :
- Mini-application FastAPI entièrement distincte du backend principal (aucune route
  sensible `/api/config`, `/api/system/*`, `/api/library/*` n'est montée sur le LAN).
- Opt-in strict (`remote_enabled=False` par défaut), écoute sur `0.0.0.0:<port>`
  uniquement sur activation explicite par l'utilisateur.
- Authentification par PIN 6 chiffres (`secrets.compare_digest`), anti-brute-force
  par IP (5 échecs max -> blocage 60 s HTTP 429) et jetons de session mémoire révocables.
- `/api/remote/cover` sert uniquement la pochette de la piste active côté serveur
  (jamais de chemin arbitraire client).
"""

from __future__ import annotations

import asyncio
import ctypes
import json
import mimetypes
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import uvicorn
from fastapi import FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from starlette.responses import Response

from backend.config import FRONTEND_DIR, config
from backend.deps import _is_safe_audio_path
from backend.logger import get_logger
from backend.qr_svg import generate_qr_svg
from backend.ws_manager import dispatch_remote_clients_changed, dispatch_remote_command

logger = get_logger(__name__)

DEFAULT_REMOTE_PORT = 8766
FIREWALL_RULE_NAME = "SoundStash Remote"
ALLOWED_FIREWALL_ACTIONS = frozenset({"allow", "remove"})
ERROR_CANCELLED = 1223
SEE_MASK_NOCLOSEPROCESS = 0x00000040
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
SESSION_TTL_SECONDS = 12 * 3600  # 12 heures
MAX_PIN_FAILURES = 5
LOCKOUT_SECONDS = 60.0

ALLOWED_REMOTE_COMMANDS = frozenset({
    "play-pause",
    "next",
    "prev",
    "seek",
    "volume",
    "mute",
    "play-radio",
    "stop-radio",
    "play-queue-index",
    "toggle-ambient",
})


def detect_lan_ip() -> str:
    """
    Détecte l'adresse IPv4 locale LAN sans émettre aucun paquet réseau réel
    (socket UDP connect sur 8.8.8.8:80), avec repli propre sur 127.0.0.1 hors-ligne.
    """
    sock: Optional[socket.socket] = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(0.5)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
    return "127.0.0.1"


def generate_pin_code() -> str:
    """Génère un code PIN aléatoire cryptographiquement sûr à 6 chiffres."""
    return f"{secrets.randbelow(1_000_000):06d}"


class RemoteControlService:
    """Gestionnaire autonome du serveur LAN Télécommande SoundStash."""

    def __init__(self, port: int = DEFAULT_REMOTE_PORT):
        self._lock = threading.RLock()
        self._port = int(port) if (1024 <= int(port) <= 65535) else DEFAULT_REMOTE_PORT
        self._enabled = False
        self._running = False
        self._pin = generate_pin_code()
        self._last_error: Optional[str] = None

        # Sessions mémoire : token -> {"created_at": float, "ip": str}
        self._sessions: Dict[str, Dict[str, Any]] = {}
        # Anti-brute-force par IP : ip -> {"failures": int, "locked_until": float}
        self._rate_limits: Dict[str, Dict[str, Any]] = {}

        # État de lecture courant poussé par le PC (strictement assaini pour le LAN)
        self._state: Dict[str, Any] = {
            "title": "",
            "artist": "",
            "album": "",
            "isPlaying": False,
            "isRadio": False,
            "currentTime": 0.0,
            "duration": 0.0,
            "volume": 0.85,
            "muted": False,
            "queue": [],
            "radios": [],
            "ambientActive": False,
            "partyLocked": False,
            "hasCover": False,
            "coverVersion": 0,
            "lang": "fr",
        }
        self._current_cover_path: Optional[Path] = None
        self._last_cover_lookup_key: Optional[tuple] = None

        # Runtime Uvicorn isolé
        self._server_thread: Optional[threading.Thread] = None
        self._server_loop: Optional[asyncio.AbstractEventLoop] = None
        self._uvicorn_server: Optional[uvicorn.Server] = None
        self._ws_clients: Set[WebSocket] = set()
        self._app: FastAPI = self._build_remote_app()

    # ------------------------------------------------------------------
    # Authentification PIN, anti-brute-force & gestion des jetons
    # ------------------------------------------------------------------

    def get_pin(self) -> str:
        with self._lock:
            return self._pin

    def regenerate_pin(self) -> str:
        """Génère un nouveau PIN 6 chiffres et révoque immédiatement toutes les sessions."""
        with self._lock:
            self._pin = generate_pin_code()
            self._rate_limits.clear()
        self.disconnect_all()
        return self._pin

    def check_pin_and_issue_token(self, submitted_pin: str, client_ip: str) -> Dict[str, Any]:
        """
        Vérifie le PIN en temps constant avec rate-limiting par IP.
        Retourne {"ok": True, "token": ..., "expires_in": ...}
        ou {"ok": False, "status_code": 401|429, "detail": ..., "retry_after": ...}.
        """
        ip = (client_ip or "unknown").strip()
        now = time.monotonic()

        with self._lock:
            bucket = self._rate_limits.get(ip)
            if bucket and bucket.get("locked_until", 0.0) > now:
                retry_after = max(1, int(bucket["locked_until"] - now))
                return {
                    "ok": False,
                    "status_code": 429,
                    "detail": "Trop de tentatives invalides. Réessayez plus tard.",
                    "retry_after": retry_after,
                }

            clean_pin = str(submitted_pin or "").strip()
            expected_pin = self._pin
            if len(clean_pin) == 6 and secrets.compare_digest(clean_pin, expected_pin):
                self._rate_limits.pop(ip, None)
                token = secrets.token_urlsafe(32)
                self._sessions[token] = {"created_at": time.time(), "ip": ip}
                return {
                    "ok": True,
                    "token": token,
                    "expires_in": SESSION_TTL_SECONDS,
                }

            # Échec PIN : incrémenter le compteur et bloquer 60s après 5 essais
            if bucket is None or bucket.get("locked_until", 0.0) <= now and bucket.get("failures", 0) >= MAX_PIN_FAILURES:
                bucket = {"failures": 0, "locked_until": 0.0}
                self._rate_limits[ip] = bucket
            bucket["failures"] = int(bucket.get("failures", 0)) + 1
            if bucket["failures"] >= MAX_PIN_FAILURES:
                bucket["locked_until"] = now + LOCKOUT_SECONDS
                return {
                    "ok": False,
                    "status_code": 429,
                    "detail": "Trop de tentatives invalides. Accès bloqué pendant 60 secondes.",
                    "retry_after": int(LOCKOUT_SECONDS),
                }

            return {
                "ok": False,
                "status_code": 401,
                "detail": "Code PIN incorrect.",
                "remaining_attempts": max(0, MAX_PIN_FAILURES - bucket["failures"]),
            }

    def validate_token(self, token: Optional[str]) -> bool:
        if not token or not isinstance(token, str):
            return False
        clean = token.strip()
        if not clean:
            return False
        now = time.time()
        with self._lock:
            meta = self._sessions.get(clean)
            if not meta:
                return False
            if now - float(meta.get("created_at", 0.0)) > SESSION_TTL_SECONDS:
                self._sessions.pop(clean, None)
                return False
            return True

    def _extract_token(self, authorization: Optional[str], query_token: Optional[str]) -> Optional[str]:
        if authorization and authorization.lower().startswith("bearer "):
            return authorization[7:].strip()
        if query_token:
            return query_token.strip()
        return None

    def disconnect_all(self) -> int:
        """Révoque tous les jetons et ferme tous les WebSockets mobiles actifs."""
        with self._lock:
            revoked = len(self._sessions)
            self._sessions.clear()
            loop = self._server_loop
            ws_list = list(self._ws_clients)

        if loop and loop.is_running() and ws_list:
            async def _close_all() -> None:
                for ws in ws_list:
                    try:
                        await ws.close(code=4401, reason="Disconnected by host")
                    except Exception:
                        pass
                with self._lock:
                    self._ws_clients.clear()

            try:
                asyncio.run_coroutine_threadsafe(_close_all(), loop)
            except Exception:
                pass
        else:
            with self._lock:
                self._ws_clients.clear()

        dispatch_remote_clients_changed(0)
        return revoked

    # ------------------------------------------------------------------
    # État partagé PC -> Mobiles & Relay commandes Mobiles -> PC
    # ------------------------------------------------------------------

    def _resolve_safe_cover_file(self, cover_path: Optional[str], track_path: Optional[str]) -> Optional[Path]:
        candidates: List[Path] = []
        if cover_path and str(cover_path).strip():
            candidates.append(Path(str(cover_path).strip()))
        if track_path and str(track_path).strip():
            tp = Path(str(track_path).strip())
            if tp.parent.is_dir():
                for name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg", "folder.png"):
                    candidates.append(tp.parent / name)

        for cand in candidates:
            try:
                if cand.is_file() and cand.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp", ".svg"):
                    if _is_safe_audio_path(cand, include_video=True):
                        return cand.resolve()
            except Exception:
                continue
        return None

    def update_state_from_pc(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Met à jour l'état courant depuis le renderer PC et diffuse aux mobiles connectés."""
        if not isinstance(payload, dict):
            return self.get_public_state()

        # Chemin rapide pour les ticks de progression (zéro I/O disque, zéro copie queue/radios)
        if payload.get("tick_only"):
            cur_t = float(payload.get("currentTime") or 0.0)
            dur = float(payload.get("duration") or 0.0)
            playing = bool(payload.get("isPlaying", self._state.get("isPlaying", False)))
            with self._lock:
                self._state["currentTime"] = cur_t
                self._state["duration"] = dur
                self._state["isPlaying"] = playing
                has_clients = bool(self._ws_clients)
            if has_clients:
                self._broadcast_ws_message({
                    "type": "tick",
                    "currentTime": cur_t,
                    "duration": dur,
                    "isPlaying": playing,
                })
            return self.get_public_state()

        cov_key = (
            str(payload.get("cover_path") or "").strip(),
            str(payload.get("track_path") or "").strip(),
        )
        with self._lock:
            same_cov_key = (cov_key == self._last_cover_lookup_key)
            cached_cover = self._current_cover_path
        if same_cov_key:
            cover_file = cached_cover
        else:
            cover_file = self._resolve_safe_cover_file(cov_key[0], cov_key[1])
            with self._lock:
                self._last_cover_lookup_key = cov_key

        # Assainir la file d'attente résumée (max 40 éléments, aucun chemin disque exposé)
        raw_queue = payload.get("queue") if isinstance(payload.get("queue"), list) else []
        safe_queue: List[Dict[str, Any]] = []
        for idx, item in enumerate(raw_queue[:40]):
            if not isinstance(item, dict):
                continue
            safe_queue.append({
                "index": int(item.get("index", idx)),
                "title": str(item.get("title") or "")[:140],
                "artist": str(item.get("artist") or "")[:120],
                "album": str(item.get("album") or "")[:120],
                "isCurrent": bool(item.get("isCurrent", False)),
                "fromUserQueue": bool(item.get("fromUserQueue", False)),
            })

        # Assainir la liste des radios Web disponibles (max 50 stations)
        raw_radios = payload.get("radios") if isinstance(payload.get("radios"), list) else []
        safe_radios: List[Dict[str, Any]] = []
        for item in raw_radios[:50]:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or item.get("stationuuid") or item.get("name") or "").strip()
            if not sid:
                continue
            safe_radios.append({
                "id": sid[:120],
                "name": str(item.get("name") or sid)[:120],
                "country": str(item.get("country") or "")[:40],
                "tags": str(item.get("tags") or "")[:80],
                "isActive": bool(item.get("isActive", False)),
            })

        with self._lock:
            prev_cover = self._current_cover_path
            self._current_cover_path = cover_file
            cover_ver = int(self._state.get("coverVersion", 0))
            if cover_file != prev_cover:
                cover_ver += 1

            self._state = {
                "title": str(payload.get("title") or "")[:180],
                "artist": str(payload.get("artist") or "")[:160],
                "album": str(payload.get("album") or "")[:160],
                "isPlaying": bool(payload.get("isPlaying", False)),
                "isRadio": bool(payload.get("isRadio", False)),
                "currentTime": float(payload.get("currentTime") or 0.0),
                "duration": float(payload.get("duration") or 0.0),
                "volume": max(0.0, min(1.0, float(payload.get("volume", 0.85)))),
                "muted": bool(payload.get("muted", False)),
                "queue": safe_queue,
                "radios": safe_radios,
                "ambientActive": bool(payload.get("ambientActive", False)),
                "partyLocked": bool(payload.get("partyLocked", False)),
                "hasCover": cover_file is not None,
                "coverVersion": cover_ver,
                "lang": "en" if str(payload.get("lang") or "").lower() == "en" else "fr",
            }
            snapshot = dict(self._state)

        self._broadcast_state_to_mobiles(snapshot)
        return snapshot

    def get_public_state(self) -> Dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def _broadcast_ws_message(self, msg: Dict[str, Any]) -> None:
        with self._lock:
            loop = self._server_loop
            clients = list(self._ws_clients)
        if not loop or not loop.is_running() or not clients:
            return

        async def _send_all() -> None:
            dead: List[WebSocket] = []
            for ws in clients:
                try:
                    await ws.send_json(msg)
                except Exception:
                    dead.append(ws)
            if dead:
                with self._lock:
                    for ws in dead:
                        self._ws_clients.discard(ws)
                    remaining = len(self._ws_clients)
                dispatch_remote_clients_changed(remaining)

        try:
            asyncio.run_coroutine_threadsafe(_send_all(), loop)
        except Exception:
            pass

    def _broadcast_state_to_mobiles(self, snapshot: Dict[str, Any]) -> None:
        self._broadcast_ws_message({"type": "state", "state": snapshot})

    def handle_mobile_command(self, cmd: str, payload: Any = None) -> Dict[str, Any]:
        """Valide et relaie une commande mobile vers le PC via ws_manager."""
        clean_cmd = str(cmd or "").strip()
        if clean_cmd not in ALLOWED_REMOTE_COMMANDS:
            return {"ok": False, "status_code": 400, "detail": f"Commande non autorisée : {clean_cmd}"}

        with self._lock:
            if self._state.get("partyLocked"):
                return {
                    "ok": False,
                    "status_code": 423,
                    "party_locked": True,
                    "detail": "Mode Soirée actif sur le PC : commandes verrouillées.",
                }

        dispatch_remote_command(clean_cmd, payload)
        return {"ok": True, "status_code": 200, "cmd": clean_cmd}

    # ------------------------------------------------------------------
    # Mini-application FastAPI isolée (LAN uniquement)
    # ------------------------------------------------------------------

    def _build_remote_app(self) -> FastAPI:
        remote_app = FastAPI(title="SoundStash LAN Remote", docs_url=None, redoc_url=None, openapi_url=None)
        service = self

        @remote_app.get("/")
        async def serve_remote_page():
            remote_html = FRONTEND_DIR / "remote.html"
            if not remote_html.is_file():
                return HTMLResponse("<h1>SoundStash Remote indisponible</h1>", status_code=404)
            return HTMLResponse(
                content=remote_html.read_text(encoding="utf-8"),
                headers={"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"},
            )

        @remote_app.post("/api/remote/auth")
        async def remote_auth(request: Request):
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            pin = body.get("pin", "") if isinstance(body, dict) else ""
            client_ip = request.client.host if request.client else "unknown"
            res = service.check_pin_and_issue_token(pin, client_ip)
            if not res.get("ok"):
                headers = {}
                if res.get("retry_after"):
                    headers["Retry-After"] = str(res["retry_after"])
                return JSONResponse(
                    status_code=int(res.get("status_code", 401)),
                    content={"detail": res.get("detail", "Non autorisé")},
                    headers=headers,
                )
            return {"token": res["token"], "expires_in": res["expires_in"]}

        @remote_app.get("/api/remote/state")
        async def remote_get_state(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            if not service.validate_token(tok):
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            return service.get_public_state()

        @remote_app.get("/api/remote/cover")
        async def remote_get_cover(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            if not service.validate_token(tok):
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            with service._lock:
                cover_p = service._current_cover_path
            if cover_p is None or not cover_p.is_file():
                return Response(status_code=204)
            mime, _ = mimetypes.guess_type(str(cover_p))
            return FileResponse(
                path=str(cover_p),
                media_type=mime or "image/jpeg",
                headers={"Cache-Control": "no-cache, must-revalidate"},
            )

        @remote_app.post("/api/remote/command")
        async def remote_post_command(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            if not service.validate_token(tok):
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            cmd = body.get("cmd", "") if isinstance(body, dict) else ""
            payload = body.get("payload") if isinstance(body, dict) else None
            res = service.handle_mobile_command(cmd, payload)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.websocket("/ws/remote")
        async def remote_websocket(websocket: WebSocket, token: Optional[str] = Query(default=None)):
            if not service.validate_token(token):
                await websocket.close(code=4401, reason="Unauthorized")
                return
            await websocket.accept()
            with service._lock:
                service._ws_clients.add(websocket)
                count_now = len(service._ws_clients)
            dispatch_remote_clients_changed(count_now)
            try:
                await websocket.send_json({"type": "state", "state": service.get_public_state()})
                while True:
                    msg = await websocket.receive_json()
                    if not service.validate_token(token):
                        await websocket.close(code=4401, reason="Session revoked")
                        break
                    if isinstance(msg, dict) and msg.get("cmd"):
                        res = service.handle_mobile_command(msg.get("cmd", ""), msg.get("payload"))
                        await websocket.send_json({"type": "ack", **res})
            except (WebSocketDisconnect, ConnectionResetError, BrokenPipeError):
                pass
            except Exception:
                pass
            finally:
                with service._lock:
                    service._ws_clients.discard(websocket)
                    count_after = len(service._ws_clients)
                dispatch_remote_clients_changed(count_after)

        return remote_app

    # ------------------------------------------------------------------
    # Démarrage / Arrêt du serveur Uvicorn dédié & Statut PC
    # ------------------------------------------------------------------

    def start(self, port: Optional[int] = None) -> Dict[str, Any]:
        with self._lock:
            if port is not None:
                p_int = int(port)
                if not (1024 <= p_int <= 65535):
                    raise ValueError("Le port doit être compris entre 1024 et 65535.")
                if self._running and p_int != self._port:
                    self.stop()
                self._port = p_int

            if self._running and self._server_thread and self._server_thread.is_alive():
                self._enabled = True
                return self.get_status()

            self._enabled = True
            self._last_error = None
            started_evt = threading.Event()
            error_holder: Dict[str, Optional[str]] = {"err": None}

            def _run_server() -> None:
                loop = asyncio.new_event_loop()
                asyncio.set_event_loop(loop)
                uv_config = uvicorn.Config(
                    self._app,
                    host="0.0.0.0",
                    port=self._port,
                    log_level="warning",
                    access_log=False,
                    lifespan="off",
                )
                server = uvicorn.Server(uv_config)
                server.install_signal_handlers = lambda: None  # Ne jamais altérer les signaux du processus principal

                with self._lock:
                    self._server_loop = loop
                    self._uvicorn_server = server

                async def _serve_and_signal() -> None:
                    async def _watch_started() -> None:
                        for _ in range(100):
                            if server.started:
                                with self._lock:
                                    self._running = True
                                started_evt.set()
                                return
                            if server.should_exit:
                                started_evt.set()
                                return
                            await asyncio.sleep(0.025)
                        started_evt.set()

                    watcher = asyncio.create_task(_watch_started())
                    try:
                        await server.serve()
                    except BaseException as exc:
                        error_holder["err"] = str(exc)
                    finally:
                        watcher.cancel()
                        started_evt.set()

                try:
                    loop.run_until_complete(_serve_and_signal())
                except BaseException as exc:
                    error_holder["err"] = str(exc)
                finally:
                    with self._lock:
                        self._running = False
                        self._uvicorn_server = None
                        self._server_loop = None
                        self._ws_clients.clear()
                        if error_holder["err"]:
                            self._last_error = error_holder["err"]
                    try:
                        loop.close()
                    except Exception:
                        pass
                    started_evt.set()

            self._server_thread = threading.Thread(
                target=_run_server,
                name="SoundStash-LanRemote",
                daemon=True,
            )
            self._server_thread.start()

        started_evt.wait(timeout=3.0)
        with self._lock:
            if not self._running and not self._last_error:
                self._last_error = f"Impossible de démarrer le serveur LAN sur le port {self._port}."
            if self._running:
                logger.info(f"[LanRemote] Serveur télécommande actif sur http://{detect_lan_ip()}:{self._port}/")
        return self.get_status()

    def stop(self, timeout: float = 3.0) -> Dict[str, Any]:
        self.disconnect_all()
        with self._lock:
            self._enabled = False
            server = self._uvicorn_server
            th = self._server_thread
            if server is not None:
                server.should_exit = True

        if th is not None and th.is_alive() and threading.current_thread() is not th:
            th.join(timeout=timeout)

        with self._lock:
            self._running = False
            self._server_thread = None
            self._uvicorn_server = None
            self._server_loop = None
        return self.get_status()

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            lan_ip = detect_lan_ip()
            port = self._port
            url = f"http://{lan_ip}:{port}/"
            pair_url = f"http://{lan_ip}:{port}/?pin={self._pin}"
            qr_svg = ""
            if self._enabled or self._running:
                try:
                    qr_svg = generate_qr_svg(pair_url, ec_level="M", size_px=196)
                except Exception as exc:
                    logger.warning(f"[LanRemote] Erreur génération QR SVG : {exc}")
            return {
                "enabled": bool(self._enabled),
                "running": bool(self._running),
                "lan_ip": lan_ip,
                "port": port,
                "url": url,
                "pair_url": pair_url,
                "pin": self._pin,
                "qr_svg": qr_svg,
                "connected_clients": len(self._ws_clients),
                "last_error": self._last_error,
            }


# Instance singleton globale (strictement inactive au démarrage tant que remote_enabled=False)
remote_control_service = RemoteControlService(
    port=getattr(config, "remote_port", DEFAULT_REMOTE_PORT)
)


def create_remote_lan_app(service: Optional[RemoteControlService] = None) -> FastAPI:
    """Retourne l'application FastAPI LAN isolée (sans aucune route localhost/pare-feu)."""
    return (service or remote_control_service)._build_remote_app()


# ------------------------------------------------------------------
# Diagnostic réseau & Pare-feu Windows (localhost-only, UAC officiel)
# ------------------------------------------------------------------


def _validate_firewall_port(port: Any) -> int:
    if isinstance(port, bool):
        raise ValueError("Port invalide (entier requis entre 1024 et 65535).")
    if isinstance(port, str):
        clean = port.strip()
        if not clean.isdigit():
            raise ValueError("Port invalide (entier requis entre 1024 et 65535).")
        p_int = int(clean)
    elif isinstance(port, int):
        p_int = port
    else:
        raise ValueError("Port invalide (entier requis entre 1024 et 65535).")
    if not (1024 <= p_int <= 65535):
        raise ValueError("Port hors bornes (attendu entre 1024 et 65535).")
    return p_int


def _validate_firewall_action(action: Any) -> str:
    if not isinstance(action, str):
        raise ValueError("Action pare-feu invalide (attendu : 'allow' ou 'remove').")
    clean = action.strip().lower()
    if clean not in ALLOWED_FIREWALL_ACTIONS:
        raise ValueError("Action pare-feu invalide (attendu : 'allow' ou 'remove').")
    return clean


def _parse_firewall_rule_port_matches(rule_port_raw: Any, expected_port: int) -> Tuple[Optional[str], bool]:
    if rule_port_raw is None:
        return None, False
    raw_str = str(rule_port_raw).strip()
    if not raw_str:
        return None, False
    tokens = [tok.strip() for tok in raw_str.replace(";", ",").split(",") if tok.strip()]
    expected_str = str(expected_port)
    matches = expected_str in tokens
    return raw_str, matches


def get_firewall_diagnostic(port: int) -> Dict[str, Any]:
    """
    Interroge sans droits administrateur le profil réseau actif Windows et l'état
    de la règle entrante `SoundStash Remote` pour le port configuré.
    Repli gracieux `{ supported: False }` hors Windows.
    """
    port_int = _validate_firewall_port(port)
    python_exe = os.path.abspath(sys.executable)

    base: Dict[str, Any] = {
        "supported": sys.platform == "win32",
        "port": port_int,
        "network_profile": "Unknown",
        "rule_name": FIREWALL_RULE_NAME,
        "rule_exists": False,
        "rule_enabled": False,
        "rule_matches_port": False,
        "rule_port": None,
        "python_exe": python_exe,
        "error": None,
    }
    if sys.platform != "win32":
        return base

    ps_script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$cats=@(Get-NetConnectionProfile | Select-Object -ExpandProperty NetworkCategory);"
        "$prof='Unknown';"
        "if($cats -contains 'Private'){$prof='Private'}"
        "elseif($cats -contains 'DomainAuthenticated'){$prof='Domain'}"
        "elseif($cats -contains 'Public'){$prof='Public'};"
        "$rule=Get-NetFirewallRule -DisplayName 'SoundStash Remote' -Direction Inbound | Select-Object -First 1;"
        "$exists=$false;$enabled=$false;$rport=$null;"
        "if($rule){"
        "$exists=$true;"
        "$enabled=([string]$rule.Enabled -eq 'True');"
        "$pf=$rule | Get-NetFirewallPortFilter;"
        "if($pf){$rport=($pf.LocalPort -join ',')}"
        "};"
        "[PSCustomObject]@{profile=$prof;rule_exists=$exists;rule_enabled=$enabled;rule_port=$rport} | ConvertTo-Json -Compress"
    )

    kwargs: Dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": 5.0,
    }
    if hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW

    try:
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            **kwargs,
        )
    except subprocess.TimeoutExpired:
        base["error"] = "Délai dépassé lors du diagnostic réseau Windows."
        return base
    except OSError as exc:
        base["error"] = f"Impossible d'exécuter le diagnostic réseau : {exc}"
        return base

    stdout_txt = (proc.stdout or "").strip()
    if not stdout_txt:
        if proc.returncode != 0:
            err_line = ((proc.stderr or "").strip().splitlines() or [""])[0][:180]
            base["error"] = err_line or f"Diagnostic réseau interrompu (code {proc.returncode})."
        return base

    try:
        parsed = json.loads(stdout_txt)
    except Exception as exc:
        base["error"] = f"Sortie diagnostic réseau invalide : {exc}"
        return base

    if isinstance(parsed, dict):
        raw_prof = str(parsed.get("profile") or "Unknown").strip()
        if raw_prof in ("Private", "Public", "Domain", "Unknown"):
            base["network_profile"] = raw_prof
        elif raw_prof.lower().startswith("domain"):
            base["network_profile"] = "Domain"

        rule_exists = bool(parsed.get("rule_exists"))
        rule_enabled = bool(parsed.get("rule_enabled"))
        rule_port_str, port_ok = _parse_firewall_rule_port_matches(parsed.get("rule_port"), port_int)
        base["rule_exists"] = rule_exists
        base["rule_enabled"] = rule_enabled
        base["rule_port"] = rule_port_str
        base["rule_matches_port"] = bool(rule_exists and rule_enabled and port_ok)

    return base


class _SHELLEXECUTEINFOW(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint32),
        ("fMask", ctypes.c_uint32),
        ("hwnd", ctypes.c_void_p),
        ("lpVerb", ctypes.c_wchar_p),
        ("lpFile", ctypes.c_wchar_p),
        ("lpParameters", ctypes.c_wchar_p),
        ("lpDirectory", ctypes.c_wchar_p),
        ("nShow", ctypes.c_int),
        ("hInstApp", ctypes.c_void_p),
        ("lpIDList", ctypes.c_void_p),
        ("lpClass", ctypes.c_wchar_p),
        ("hkeyClass", ctypes.c_void_p),
        ("dwHotKey", ctypes.c_uint32),
        ("hIconOrMonitor", ctypes.c_void_p),
        ("hProcess", ctypes.c_void_p),
    ]


def _execute_elevated_powershell(ps_command: str, timeout_sec: float = 30.0) -> Dict[str, Any]:
    """
    Déclenche une élévation UAC officielle via ShellExecuteExW (`runas`, fenêtre masquée)
    et attend la fin du processus élevé.
    """
    if sys.platform != "win32":
        return {"ok": False, "cancelled": False, "exit_code": None, "error": "Windows uniquement."}

    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    shell32.ShellExecuteExW.argtypes = [ctypes.POINTER(_SHELLEXECUTEINFOW)]
    shell32.ShellExecuteExW.restype = ctypes.c_int

    params = f'-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "{ps_command}"'
    sei = _SHELLEXECUTEINFOW()
    sei.cbSize = ctypes.sizeof(_SHELLEXECUTEINFOW)
    sei.fMask = SEE_MASK_NOCLOSEPROCESS
    sei.hwnd = None
    sei.lpVerb = "runas"
    sei.lpFile = "powershell.exe"
    sei.lpParameters = params
    sei.lpDirectory = None
    sei.nShow = 0  # SW_HIDE

    ok_launch = bool(shell32.ShellExecuteExW(ctypes.byref(sei)))
    if not ok_launch:
        win_err = ctypes.get_last_error()
        if win_err == ERROR_CANCELLED:
            return {"ok": False, "cancelled": True, "exit_code": None, "error": None}
        return {
            "ok": False,
            "cancelled": False,
            "exit_code": None,
            "error": f"Échec de l'élévation UAC (code Windows {win_err}).",
        }

    h_proc = sei.hProcess
    if not h_proc:
        return {"ok": True, "cancelled": False, "exit_code": 0, "error": None}

    try:
        wait_ms = max(1000, int(timeout_sec * 1000))
        wait_res = kernel32.WaitForSingleObject(ctypes.c_void_p(h_proc), ctypes.c_uint32(wait_ms))
        if wait_res == WAIT_TIMEOUT:
            return {
                "ok": False,
                "cancelled": False,
                "exit_code": None,
                "error": "Délai dépassé lors de la configuration du Pare-feu Windows.",
            }
        exit_code = ctypes.c_uint32(0)
        kernel32.GetExitCodeProcess(ctypes.c_void_p(h_proc), ctypes.byref(exit_code))
        code_val = int(exit_code.value)
        return {
            "ok": code_val == 0,
            "cancelled": False,
            "exit_code": code_val,
            "error": None if code_val == 0 else f"La commande pare-feu a échoué (code {code_val}).",
        }
    finally:
        try:
            kernel32.CloseHandle(ctypes.c_void_p(h_proc))
        except Exception:
            pass


def configure_windows_firewall(action: str, port: int) -> Dict[str, Any]:
    """
    Autorise (`allow`) ou retire (`remove`) la règle entrante `SoundStash Remote`
    dans le Pare-feu Windows via élévation UAC officielle.
    """
    clean_action = _validate_firewall_action(action)
    port_int = _validate_firewall_port(port)

    if sys.platform != "win32":
        return {
            "ok": False,
            "supported": False,
            "cancelled": False,
            "error": "Configuration pare-feu disponible uniquement sur Windows.",
            "diagnostic": get_firewall_diagnostic(port_int),
        }

    # Commande strictement statique (port entier validé 1024..65535, nom de règle constant)
    if clean_action == "allow":
        ps_cmd = (
            f"netsh advfirewall firewall delete rule name='{FIREWALL_RULE_NAME}' >$null 2>&1; "
            f"netsh advfirewall firewall add rule name='{FIREWALL_RULE_NAME}' "
            f"dir=in action=allow protocol=TCP localport={port_int} profile=private"
        )
    else:
        ps_cmd = f"netsh advfirewall firewall delete rule name='{FIREWALL_RULE_NAME}'"

    exec_res = _execute_elevated_powershell(ps_cmd, timeout_sec=30.0)
    diag = get_firewall_diagnostic(port_int)

    return {
        "ok": bool(exec_res.get("ok")),
        "supported": True,
        "cancelled": bool(exec_res.get("cancelled")),
        "error": exec_res.get("error"),
        "diagnostic": diag,
    }
