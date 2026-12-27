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
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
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

from backend.config import FRONTEND_DIR, PROJECT_ROOT, atomic_write_json, config, save_config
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
OWNER_PIN_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
OWNER_PBKDF2_ITERATIONS = 120_000
MAX_OWNER_TOKENS = 20

_PWA_ICON_CACHE: Dict[int, bytes] = {}
_PWA_ICON_LOCK = threading.Lock()


def hash_owner_pin(pin: str) -> str:
    """Valide un PIN propriétaire (4 à 16 alphanumériques, sans espaces) et renvoie son hash PBKDF2-HMAC-SHA256 salé."""
    if not isinstance(pin, str):
        raise ValueError("PIN propriétaire invalide (4 à 16 caractères alphanumériques sans espaces).")
    clean = pin.strip()
    if not OWNER_PIN_RE.match(clean):
        raise ValueError("PIN propriétaire invalide (4 à 16 caractères alphanumériques sans espaces).")
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        clean.encode("utf-8"),
        salt.encode("ascii"),
        OWNER_PBKDF2_ITERATIONS,
    ).hex()
    return f"pbkdf2_sha256${salt}${digest}"


def verify_owner_pin(submitted_pin: str, stored_hash: str) -> bool:
    """Vérifie en temps constant un PIN soumis contre un hash `pbkdf2_sha256$<salt>$<hex>`."""
    if not submitted_pin or not stored_hash or not isinstance(stored_hash, str):
        return False
    parts = stored_hash.strip().split("$")
    if len(parts) != 3 or parts[0] != "pbkdf2_sha256":
        return False
    salt, expected_hex = parts[1], parts[2]
    if not salt or not expected_hex:
        return False
    try:
        actual_hex = hashlib.pbkdf2_hmac(
            "sha256",
            str(submitted_pin).strip().encode("utf-8"),
            salt.encode("ascii"),
            OWNER_PBKDF2_ITERATIONS,
        ).hex()
        return hmac.compare_digest(actual_hex, expected_hex)
    except Exception:
        return False


def _hash_owner_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _get_pwa_icon_png_bytes(size: int) -> Optional[bytes]:
    """Génère (et met en cache) une icône PNG carrée pour manifest.webmanifest / Apple Touch Icon."""
    with _PWA_ICON_LOCK:
        cached = _PWA_ICON_CACHE.get(size)
        if cached is not None:
            return cached

    candidates = [
        PROJECT_ROOT / "build" / "icon.png",
        FRONTEND_DIR / "soundstash_logo.png",
    ]
    src_path = next((p for p in candidates if p.is_file()), None)
    if src_path is None:
        return None

    raw_bytes = src_path.read_bytes()
    out_bytes = raw_bytes
    try:
        from PIL import Image  # type: ignore

        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgba = img.convert("RGBA")
            resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
            resized = rgba.resize((int(size), int(size)), resample)
            buf = io.BytesIO()
            resized.save(buf, format="PNG", optimize=True)
            out_bytes = buf.getvalue()
    except Exception:
        out_bytes = raw_bytes

    with _PWA_ICON_LOCK:
        _PWA_ICON_CACHE[size] = out_bytes
    return out_bytes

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

    def __init__(
        self,
        port: int = DEFAULT_REMOTE_PORT,
        owner_store_path: Optional[Path | str] = None,
    ):
        self._lock = threading.RLock()
        self._port = int(port) if (1024 <= int(port) <= 65535) else DEFAULT_REMOTE_PORT
        self._enabled = False
        self._running = False
        self._pin = generate_pin_code()
        self._last_error: Optional[str] = None
        self._owner_store_path: Optional[Path] = Path(owner_store_path) if owner_store_path is not None else None

        # Accès Propriétaire permanent (PBKDF2-HMAC-SHA256 salé + tokens SHA-256 persistés)
        self._owner_pin_hash: str = ""
        self._owner_token_hashes: List[Dict[str, Any]] = []
        self._load_owner_auth_state()

        # Sessions invités en RAM : token -> {"created_at": float, "ip": str, "role": "guest"}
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
        # WebSocket connectés : ws -> role ("owner" | "guest")
        self._ws_clients: Dict[WebSocket, str] = {}
        self._app: FastAPI = self._build_remote_app()

    # ------------------------------------------------------------------
    # Persistance sécurisée Accès Propriétaire (PIN hash + tokens SHA-256)
    # ------------------------------------------------------------------

    def _sanitize_owner_token_list(self, raw_list: Any) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        if not isinstance(raw_list, list):
            return out
        seen: Set[str] = set()
        for entry in raw_list:
            if not isinstance(entry, dict):
                continue
            h = str(entry.get("hash") or "").strip().lower()
            if len(h) != 64 or h in seen:
                continue
            seen.add(h)
            now_ts = time.time()
            out.append({
                "hash": h,
                "created_at": float(entry.get("created_at") or now_ts),
                "last_used": float(entry.get("last_used") or now_ts),
            })
        return out[-MAX_OWNER_TOKENS:]

    def _load_owner_auth_state(self) -> None:
        if self._owner_store_path is not None:
            if self._owner_store_path.is_file():
                try:
                    data = json.loads(self._owner_store_path.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        self._owner_pin_hash = str(data.get("remote_owner_pin_hash") or "").strip()
                        self._owner_token_hashes = self._sanitize_owner_token_list(data.get("remote_owner_token_hashes"))
                except Exception as exc:
                    logger.warning(f"[LanRemote] Impossible de charger le magasin propriétaire : {exc}")
            return

        self._owner_pin_hash = str(getattr(config, "remote_owner_pin_hash", "") or "").strip()
        self._owner_token_hashes = self._sanitize_owner_token_list(
            getattr(config, "remote_owner_token_hashes", [])
        )

    def _save_owner_auth_state(self) -> None:
        with self._lock:
            pin_hash = self._owner_pin_hash
            tok_list = [dict(x) for x in self._owner_token_hashes[-MAX_OWNER_TOKENS:]]

        if self._owner_store_path is not None:
            atomic_write_json(
                self._owner_store_path,
                {
                    "remote_owner_pin_hash": pin_hash,
                    "remote_owner_token_hashes": tok_list,
                },
                indent=2,
            )
            return

        config.remote_owner_pin_hash = pin_hash
        config.remote_owner_token_hashes = tok_list
        save_config(config)

    # ------------------------------------------------------------------
    # Authentification PIN double rôle (owner / guest) & gestion des jetons
    # ------------------------------------------------------------------

    def get_pin(self) -> str:
        with self._lock:
            return self._pin

    def set_owner_pin(self, pin: str) -> Dict[str, Any]:
        """Définit ou met à jour le PIN Propriétaire (PBKDF2-HMAC-SHA256) et révoque les anciens tokens owner."""
        new_hash = hash_owner_pin(pin)
        with self._lock:
            self._owner_pin_hash = new_hash
            self._owner_token_hashes = []
            self._rate_limits.clear()
        self._save_owner_auth_state()
        self._close_ws_by_role("owner")
        return self.get_status()

    def clear_owner_pin(self) -> Dict[str, Any]:
        """Efface le PIN Propriétaire et révoque immédiatement tous les accès permanents."""
        with self._lock:
            self._owner_pin_hash = ""
            self._owner_token_hashes = []
        self._save_owner_auth_state()
        self._close_ws_by_role("owner")
        return self.get_status()

    def revoke_owner_sessions(self) -> int:
        """Révoque uniquement les tokens propriétaires actifs sans effacer le PIN configuré."""
        with self._lock:
            revoked = len(self._owner_token_hashes)
            self._owner_token_hashes = []
        self._save_owner_auth_state()
        self._close_ws_by_role("owner")
        return revoked

    def regenerate_pin(self) -> str:
        """Génère un nouveau PIN invité 6 chiffres et révoque UNIQUEMENT les sessions invités."""
        with self._lock:
            self._pin = generate_pin_code()
            self._rate_limits.clear()
        self.disconnect_guests()
        return self._pin

    def check_pin_and_issue_token(self, submitted_pin: str, client_ip: str) -> Dict[str, Any]:
        """
        Vérifie le PIN en temps constant avec rate-limiting par IP :
        1. PIN Propriétaire (si configuré) -> token persistant (SHA-256 sur disque), role="owner".
        2. PIN Invité 6 chiffres -> token RAM temporaire, role="guest".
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

            # 1. Vérification PIN Propriétaire (si configuré)
            if self._owner_pin_hash and verify_owner_pin(clean_pin, self._owner_pin_hash):
                self._rate_limits.pop(ip, None)
                token = secrets.token_urlsafe(32)
                now_ts = time.time()
                self._owner_token_hashes.append({
                    "hash": _hash_owner_token(token),
                    "created_at": now_ts,
                    "last_used": now_ts,
                })
                if len(self._owner_token_hashes) > MAX_OWNER_TOKENS:
                    self._owner_token_hashes = self._owner_token_hashes[-MAX_OWNER_TOKENS:]
                self._save_owner_auth_state()
                return {
                    "ok": True,
                    "token": token,
                    "role": "owner",
                    "persistent": True,
                    "expires_in": None,
                }

            # 2. Vérification PIN Invité temporaire (6 chiffres)
            expected_pin = self._pin
            if len(clean_pin) == 6 and hmac.compare_digest(clean_pin, expected_pin):
                self._rate_limits.pop(ip, None)
                token = secrets.token_urlsafe(32)
                self._sessions[token] = {"created_at": time.time(), "ip": ip, "role": "guest"}
                return {
                    "ok": True,
                    "token": token,
                    "role": "guest",
                    "persistent": False,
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

    def get_token_role(self, token: Optional[str]) -> Optional[str]:
        """Retourne 'owner', 'guest', ou None si le jeton est invalide/expiré."""
        if not token or not isinstance(token, str):
            return None
        clean = token.strip()
        if not clean:
            return None

        now = time.time()
        cand_hash = _hash_owner_token(clean)
        with self._lock:
            # 1. Jetons propriétaires persistants (survivent aux redémarrages)
            for entry in self._owner_token_hashes:
                if hmac.compare_digest(cand_hash, str(entry.get("hash") or "")):
                    entry["last_used"] = now
                    return "owner"

            # 2. Jetons invités en mémoire
            meta = self._sessions.get(clean)
            if not meta:
                return None
            if now - float(meta.get("created_at", 0.0)) > SESSION_TTL_SECONDS:
                self._sessions.pop(clean, None)
                return None
            return "guest"

    def validate_token(self, token: Optional[str]) -> bool:
        return self.get_token_role(token) is not None

    def _extract_token(self, authorization: Optional[str], query_token: Optional[str]) -> Optional[str]:
        if authorization and authorization.lower().startswith("bearer "):
            return authorization[7:].strip()
        if query_token:
            return query_token.strip()
        return None

    def _close_ws_by_role(self, target_role: Optional[str] = None) -> None:
        """Ferme les WebSockets actifs pour un rôle donné ('guest' | 'owner') ou tous si None."""
        with self._lock:
            loop = self._server_loop
            ws_list = [
                ws for ws, r in self._ws_clients.items()
                if target_role is None or r == target_role
            ]
            for ws in ws_list:
                self._ws_clients.pop(ws, None)
            remaining = len(self._ws_clients)

        if loop and loop.is_running() and ws_list:
            async def _close_selected() -> None:
                for ws in ws_list:
                    try:
                        await ws.close(code=4401, reason="Disconnected by host")
                    except Exception:
                        pass

            try:
                asyncio.run_coroutine_threadsafe(_close_selected(), loop)
            except Exception:
                pass

        dispatch_remote_clients_changed(remaining)

    def disconnect_guests(self) -> int:
        """Révoque uniquement les sessions invités (RAM + WS invités) sans déconnecter les propriétaires."""
        with self._lock:
            revoked = len(self._sessions)
            self._sessions.clear()
        self._close_ws_by_role("guest")
        return revoked

    def disconnect_all(self) -> int:
        """Ferme toutes les sessions invitées et connexions WS actives (sans effacer les tokens owner persistés)."""
        with self._lock:
            revoked = len(self._sessions)
            self._sessions.clear()
        self._close_ws_by_role(None)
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
            clients = list(self._ws_clients.keys())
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
                        self._ws_clients.pop(ws, None)
                    remaining = len(self._ws_clients)
                dispatch_remote_clients_changed(remaining)

        try:
            asyncio.run_coroutine_threadsafe(_send_all(), loop)
        except Exception:
            pass

    def _broadcast_state_to_mobiles(self, snapshot: Dict[str, Any]) -> None:
        self._broadcast_ws_message({"type": "state", "state": snapshot})

    def handle_mobile_command(self, cmd: str, payload: Any = None, role: str = "guest") -> Dict[str, Any]:
        """Valide et relaie une commande mobile vers le PC via ws_manager (owner contourne PartyLock)."""
        clean_cmd = str(cmd or "").strip()
        clean_role = "owner" if str(role or "").lower() == "owner" else "guest"
        if clean_cmd not in ALLOWED_REMOTE_COMMANDS:
            return {"ok": False, "status_code": 400, "detail": f"Commande non autorisée : {clean_cmd}"}

        with self._lock:
            if self._state.get("partyLocked") and clean_role != "owner":
                return {
                    "ok": False,
                    "status_code": 423,
                    "party_locked": True,
                    "detail": "Mode Soirée actif sur le PC : commandes verrouillées.",
                }

        dispatch_remote_command(clean_cmd, payload, role=clean_role)
        return {"ok": True, "status_code": 200, "cmd": clean_cmd, "role": clean_role}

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

        @remote_app.get("/manifest.webmanifest")
        async def serve_pwa_manifest():
            manifest = {
                "name": "SoundStash Remote",
                "short_name": "SoundStash",
                "start_url": "/",
                "scope": "/",
                "display": "standalone",
                "orientation": "portrait",
                "background_color": "#0f1118",
                "theme_color": "#0f1118",
                "icons": [
                    {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any maskable"},
                    {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable"},
                ],
            }
            return Response(
                content=json.dumps(manifest, ensure_ascii=False),
                media_type="application/manifest+json",
                headers={"Cache-Control": "public, max-age=3600"},
            )

        @remote_app.get("/icon-192.png")
        async def serve_icon_192():
            data = _get_pwa_icon_png_bytes(192)
            if not data:
                return Response(status_code=404)
            return Response(content=data, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})

        @remote_app.get("/icon-512.png")
        async def serve_icon_512():
            data = _get_pwa_icon_png_bytes(512)
            if not data:
                return Response(status_code=404)
            return Response(content=data, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})

        @remote_app.get("/apple-touch-icon.png")
        async def serve_apple_touch_icon():
            data = _get_pwa_icon_png_bytes(180)
            if not data:
                return Response(status_code=404)
            return Response(content=data, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})

        @remote_app.get("/favicon.svg")
        async def serve_favicon_svg():
            fav = FRONTEND_DIR / "favicon.svg"
            if not fav.is_file():
                return Response(status_code=404)
            return FileResponse(
                path=str(fav),
                media_type="image/svg+xml",
                headers={"Cache-Control": "public, max-age=86400"},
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
            return {
                "ok": True,
                "token": res["token"],
                "role": res["role"],
                "persistent": bool(res.get("persistent", False)),
                "expires_in": res["expires_in"],
            }

        @remote_app.get("/api/me")
        @remote_app.get("/api/remote/me")
        async def remote_me(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            role = service.get_token_role(tok)
            if role is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            return {
                "authenticated": True,
                "role": role,
                "persistent": role == "owner",
            }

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
            role = service.get_token_role(tok)
            if role is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            cmd = body.get("cmd", "") if isinstance(body, dict) else ""
            payload = body.get("payload") if isinstance(body, dict) else None
            res = service.handle_mobile_command(cmd, payload, role=role)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.websocket("/ws/remote")
        async def remote_websocket(websocket: WebSocket, token: Optional[str] = Query(default=None)):
            role = service.get_token_role(token)
            if role is None:
                await websocket.close(code=4401, reason="Unauthorized")
                return
            await websocket.accept()
            with service._lock:
                service._ws_clients[websocket] = role
                count_now = len(service._ws_clients)
            dispatch_remote_clients_changed(count_now)
            try:
                await websocket.send_json({
                    "type": "state",
                    "state": service.get_public_state(),
                    "role": role,
                })
                while True:
                    msg = await websocket.receive_json()
                    cur_role = service.get_token_role(token)
                    if cur_role is None:
                        await websocket.close(code=4401, reason="Session revoked")
                        break
                    if isinstance(msg, dict) and msg.get("cmd"):
                        res = service.handle_mobile_command(msg.get("cmd", ""), msg.get("payload"), role=cur_role)
                        await websocket.send_json({"type": "ack", **res})
            except (WebSocketDisconnect, ConnectionResetError, BrokenPipeError):
                pass
            except Exception:
                pass
            finally:
                with service._lock:
                    service._ws_clients.pop(websocket, None)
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
            owner_clients = sum(1 for r in self._ws_clients.values() if r == "owner")
            guest_clients = sum(1 for r in self._ws_clients.values() if r != "owner")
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
                "guest_clients": guest_clients,
                "owner_clients": owner_clients,
                "owner_pin_configured": bool(self._owner_pin_hash),
                "owner_tokens_count": len(self._owner_token_hashes),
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
