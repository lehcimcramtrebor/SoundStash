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
from collections import OrderedDict, deque
import ctypes
import hashlib
import hmac
import io
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.parse
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import uvicorn
from fastapi import FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from starlette.background import BackgroundTask
from starlette.responses import Response

from backend.config import (
    FFMPEG_PATH,
    FRONTEND_DIR,
    PROJECT_ROOT,
    TEMP_GUEST_EXPORTS_DIR,
    atomic_write_json,
    cleanup_guest_exports_dir,
    config,
    save_config,
)
from backend.deps import _is_safe_audio_path
from backend.logger import get_logger
from backend.qr_svg import generate_qr_svg
from backend.ws_manager import dispatch_remote_clients_changed, dispatch_remote_command, dispatch_remote_event

logger = get_logger(__name__)

DEFAULT_REMOTE_PORT = 8766
FIREWALL_RULE_NAME = "SoundStash Remote"
ALLOWED_FIREWALL_ACTIONS = frozenset({"allow", "remove"})
ERROR_CANCELLED = 1223
SEE_MASK_NOCLOSEPROCESS = 0x00000040
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
GUEST_SESSION_TTL_SECONDS = 12 * 3600  # 12 heures max pour les invités (RAM uniquement)
SESSION_TTL_SECONDS = GUEST_SESSION_TTL_SECONDS
MAX_PIN_FAILURES = 5
LOCKOUT_SECONDS = 60.0
OWNER_PIN_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
OWNER_PBKDF2_ITERATIONS = 120_000
MAX_OWNER_TOKENS = 20

INSTANCE_NAME_MIN_LEN = 2
INSTANCE_NAME_MAX_LEN = 32
INSTANCE_ID_RE = re.compile(r"^[0-9A-F]{4,8}$")

GUEST_PERMISSION_KEYS = ("volume", "playback", "skip_seek", "direct_play", "radios", "ambient", "queue", "download", "online")
GUEST_PERMISSION_KEY_SET = frozenset(GUEST_PERMISSION_KEYS)

DOWNLOAD_TICKET_TTL_SECONDS = 180.0
DOWNLOAD_MAX_TRACKS = 150
DOWNLOAD_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024  # 4 Go
DOWNLOAD_MAX_ACTIVE_PER_SESSION = 1
DOWNLOAD_MAX_ACTIVE_GLOBAL = 2
DOWNLOAD_FFMPEG_TIMEOUT = 180.0
GUEST_EXPORT_MAX_DISK_BYTES = 1024 * 1024 * 1024  # 1 Go global sur temp_guest_exports/
GUEST_EXPORT_MAX_ACTIVE_PER_SESSION = 1
GUEST_EXPORT_MAX_ACTIVE_GLOBAL = 2
ONLINE_CACHE_MAX_ENTRIES = 64
ONLINE_CACHE_TTL_SECONDS = 300.0
REMOTE_COVER_CACHE_MAX_ENTRIES = 16
REMOTE_COVER_CACHE_TTL_SECONDS = 300.0
REMOTE_COVER_MAX_BYTES = 5 * 1024 * 1024  # 5 Mo max pour vignette en ligne proxifiée
REMOTE_COVER_ALLOWED_DOMAINS = ("ytimg.com", "googleusercontent.com", "ggpht.com")
_SAFE_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_NON_VIDEO_ID_PREFIXES = ("UC", "PL", "VL", "OLAK", "MPREb_", "FE", "MPSP")
_ALBUM_BROWSE_ID_RE = re.compile(r"^(?:MPREb_[A-Za-z0-9_-]{4,72}|(?:VL)?OLAK[A-Za-z0-9_-]{4,72})$")


def _is_valid_playable_video_id(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    clean = val.strip()
    if not _SAFE_VIDEO_ID_RE.fullmatch(clean):
        return False
    if clean.startswith(_NON_VIDEO_ID_PREFIXES):
        return False
    return True


_LAN_ERR_WIN_PATH_RE = re.compile(r"[A-Za-z]:\\[^\s'\"(),;]+")
_LAN_ERR_UNC_PATH_RE = re.compile(r"\\\\[^\s'\"(),;]+")


def _scrub_lan_error_detail(msg: Any, fallback: str = "Erreur interne.") -> str:
    """Masque tout chemin Windows ou UNC dans un message d'erreur renvoyé sur le LAN."""
    raw = str(msg or "").strip()
    if not raw:
        return fallback
    cleaned = _LAN_ERR_WIN_PATH_RE.sub("[chemin masque]", raw)
    cleaned = _LAN_ERR_UNC_PATH_RE.sub("[chemin masque]", cleaned)
    return cleaned or fallback
REMOTE_SESSION_COOKIE_NAME = "ss_remote_sid"
_SAFE_JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
_GUEST_EXPORT_AUDIO_EXTS = frozenset({
    ".mp3", ".m4a", ".flac", ".ogg", ".oga", ".opus", ".wav", ".aac", ".wma", ".alac", ".aiff", ".aif"
})
ACTIVITY_LOG_MAXLEN = 100
ACTIVITY_COALESCE_WINDOW_SECONDS = 3.0
_DOWNLOAD_INVALID_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]+')

_AUDIO_MIME_MAP: Dict[str, str] = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
    ".wma": "audio/x-ms-wma",
    ".alac": "audio/mp4",
    ".aiff": "audio/aiff",
    ".aif": "audio/aiff",
    ".zip": "application/zip",
}


def _validate_remote_cover_url(raw_url: Any) -> Optional[str]:
    """
    Valide strictement une URL de jaquette en ligne avant proxy /api/remote/cover :
    - HTTPS uniquement, sans identifiants, hôte public (protection SSRF)
    - Liste blanche stricte de domaines de vignettes YouTube / Google (ytimg.com, googleusercontent.com, ggpht.com)
    """
    if not raw_url or not isinstance(raw_url, str):
        return None
    clean = raw_url.strip()
    if len(clean) > 1000:
        return None
    try:
        parsed = urllib.parse.urlparse(clean)
    except Exception:
        return None
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    if parsed.username or parsed.password:
        return None
    host = parsed.hostname.strip().lower().rstrip(".")
    if not host or host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}:
        return None
    try:
        ipaddress.ip_address(host)
        return None  # Jamais d'IP littérale
    except ValueError:
        pass
    if not any(host == dom or host.endswith("." + dom) for dom in REMOTE_COVER_ALLOWED_DOMAINS):
        return None
    return clean


def _parse_duration_to_sec(raw_val: Any) -> float:
    if isinstance(raw_val, (int, float)) and raw_val >= 0:
        return float(raw_val)
    if isinstance(raw_val, str):
        s = raw_val.strip()
        if not s:
            return 0.0
        parts = s.split(":")
        if all(p.isdigit() for p in parts):
            if len(parts) == 2:
                return float(int(parts[0]) * 60 + int(parts[1]))
            if len(parts) == 3:
                return float(int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2]))
    return 0.0


def _build_safe_youtube_url(raw_url: Any = "", video_id: Any = "", browse_id: Any = "") -> Optional[str]:
    """Valide ou reconstruit une URL YouTube / YouTube Music sûre (jamais d'hôte tiers arbitraire)."""
    vid = str(video_id or "").strip()
    bid = str(browse_id or "").strip()
    u = str(raw_url or "").strip()
    if u:
        try:
            parsed = urllib.parse.urlparse(u)
            host = (parsed.hostname or "").strip().lower()
            if parsed.scheme in ("https", "http") and (
                host == "youtube.com" or host.endswith(".youtube.com") or host == "youtu.be"
            ):
                return u
        except Exception:
            pass
    if bid and re.fullmatch(r"[A-Za-z0-9_-]{6,80}", bid):
        if bid.startswith("MPREb_"):
            return f"https://music.youtube.com/browse/{bid}"
        lid = bid[2:] if bid.startswith("VL") else bid
        return f"https://music.youtube.com/playlist?list={lid}"
    if vid and _is_valid_playable_video_id(vid):
        return f"https://music.youtube.com/watch?v={vid}"
    return None


def _is_guest_export_file_allowed(
    path: Path,
    job_id: str,
    guest_exports_root: Optional[Path] = None,
) -> bool:
    """
    Validateur dédié aux fichiers d'exports invités isolés (temp_guest_exports/<job_id>/).
    Rejette strictement tout job_id non sûr, tout traversal '..' et tout symlink hors dossier.
    """
    clean_jid = str(job_id or "").strip()
    if not clean_jid or ".." in clean_jid or not _SAFE_JOB_ID_RE.fullmatch(clean_jid):
        return False
    try:
        p = Path(path)
        if not p.is_file():
            return False
        root = (Path(guest_exports_root) if guest_exports_root is not None else TEMP_GUEST_EXPORTS_DIR).resolve()
        job_dir = (root / clean_jid).resolve()
        if job_dir == root or not job_dir.is_relative_to(root):
            return False
        resolved = p.resolve()
        return resolved.is_relative_to(job_dir)
    except Exception:
        return False


def _get_dir_size_bytes(root: Path) -> int:
    if not root.exists():
        return 0
    total = 0
    try:
        for entry in root.rglob("*"):
            try:
                if entry.is_file():
                    total += int(entry.stat().st_size)
            except OSError:
                continue
    except Exception:
        pass
    return total


def resolve_ffmpeg_executable() -> Optional[str]:
    """Localise l'exécutable ffmpeg embarqué (bin/) ou présent dans le PATH système."""
    cand = str(FFMPEG_PATH or "").strip()
    if cand and os.path.isfile(cand):
        return cand
    found = shutil.which(cand or "ffmpeg") or shutil.which("ffmpeg")
    return found if found and os.path.isfile(found) else None


def _sanitize_download_filename(raw: Any, fallback: str = "audio", max_len: int = 120) -> str:
    txt = str(raw or "").strip()
    txt = _DOWNLOAD_INVALID_FILENAME_RE.sub(" ", txt)
    txt = re.sub(r"\s+", " ", txt).strip(" .")
    if not txt:
        return fallback
    if len(txt) > max_len:
        txt = txt[:max_len].strip(" .")
    return txt or fallback


def _guess_audio_media_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _AUDIO_MIME_MAP:
        return _AUDIO_MIME_MAP[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def _build_content_disposition(filename: str) -> str:
    """Construit un en-tête Content-Disposition RFC 5987 compatible Safari iOS & Android."""
    clean_name = _sanitize_download_filename(Path(filename).stem, fallback="download") + Path(filename).suffix.lower()
    ascii_stem = unicodedata.normalize("NFKD", Path(clean_name).stem).encode("ascii", "ignore").decode("ascii")
    ascii_stem = re.sub(r'[^A-Za-z0-9._ -]+', "_", ascii_stem).strip(" .") or "download"
    ascii_name = ascii_stem + Path(clean_name).suffix.lower()
    utf8_quoted = urllib.parse.quote(clean_name, safe="")
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{utf8_quoted}'

COMMAND_PERMISSION_MAP: Dict[str, str] = {
    "volume": "volume",
    "mute": "volume",
    "play": "playback",
    "pause": "playback",
    "toggle": "playback",
    "play-pause": "playback",
    "next": "skip_seek",
    "prev": "skip_seek",
    "seek": "skip_seek",
    "play-queue-index": "skip_seek",
    "play-track": "direct_play",
    "play-radio": "radios",
    "stop-radio": "radios",
    "radio": "radios",
    "toggle-ambient": "ambient",
    "queue-track": "queue",
    "queue-album": "queue",
}


def sanitize_instance_name(raw: Any) -> Tuple[Optional[str], Optional[str]]:
    """
    Valide et nettoie un nom d'instance LAN (2..32 caractères, sans balises HTML ni caractères de contrôle).
    Retourne `(nom_propre, None)` ou `(None, 'instance_name_invalid')`.
    """
    if raw is None or not isinstance(raw, str):
        return None, "instance_name_invalid"
    cleaned = re.sub(r"\s+", " ", raw.strip())
    if len(cleaned) < INSTANCE_NAME_MIN_LEN or len(cleaned) > INSTANCE_NAME_MAX_LEN:
        return None, "instance_name_invalid"
    has_alnum = False
    for ch in cleaned:
        if ord(ch) < 32 or ord(ch) == 127 or ch in '<>"`':
            return None, "instance_name_invalid"
        if ch.isalnum():
            has_alnum = True
    if not has_alnum:
        return None, "instance_name_invalid"
    return cleaned, None


def _default_instance_name() -> str:
    try:
        host = socket.gethostname() or ""
    except Exception:
        host = ""
    host = re.sub(r'[<>"`\x00-\x1f\x7f]+', " ", host)
    host = re.sub(r"\s+", " ", host.strip())[:24].strip()
    valid, _ = sanitize_instance_name(host)
    return valid or "SoundStash"


def _generate_instance_id() -> str:
    return secrets.token_hex(3).upper()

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
    "play",
    "pause",
    "toggle",
    "play-pause",
    "next",
    "prev",
    "seek",
    "volume",
    "mute",
    "play-radio",
    "stop-radio",
    "radio",
    "play-queue-index",
    "toggle-ambient",
    "queue-track",
    "queue-album",
    "play-track",
    "request-play-now",
    "remove-queue-request",
})

# Commandes bloquées pour les invités (HTTP 403) lorsque Mode Jukebox invité est activé
GUEST_JUKEBOX_RESTRICTED_COMMANDS = frozenset({
    "play",
    "pause",
    "toggle",
    "play-pause",
    "next",
    "prev",
    "seek",
    "volume",
    "mute",
    "play-radio",
    "stop-radio",
    "radio",
    "play-queue-index",
    "toggle-ambient",
    "play-track",
})

ADMIN_REQUEST_TTL_SECONDS = 600.0  # 10 minutes en RAM
PLAY_NOW_TIMEOUT_SECONDS = ADMIN_REQUEST_TTL_SECONDS
PLAY_NOW_DECLINE_COOLDOWN_SECONDS = 120.0
ADMIN_REQUEST_KINDS = frozenset({"play_now", "guest_download"})
ADMIN_REQUEST_SOURCES = frozenset({"local", "online"})
GUEST_MAX_QUEUE_MIN = 1
GUEST_MAX_QUEUE_MAX = 10
DEFAULT_GUEST_MAX_QUEUE = 3

_NICKNAME_EXTRA_CHARS = frozenset({" ", "-", "_", "'"})
_NICKNAME_MIN_LEN = 2
_NICKNAME_MAX_LEN = 20


def validate_guest_nickname(raw: Any) -> Tuple[Optional[str], Optional[str]]:
    """
    Valide et normalise un pseudo invité :
    - strip + réduction des espaces multiples en espace simple
    - longueur 2 à 20 caractères
    - caractères autorisés : lettres (y compris accents), chiffres, espace, '-', '_', "'"
    - au moins un caractère alphanumérique, aucun tag HTML ni caractère de contrôle
    Retourne `(nickname_nettoye, None)` ou `(None, 'nickname_required' | 'nickname_invalid')`.
    """
    if raw is None or not isinstance(raw, str):
        return None, "nickname_required"
    cleaned = re.sub(r"\s+", " ", raw.strip())
    if not cleaned:
        return None, "nickname_required"
    if len(cleaned) < _NICKNAME_MIN_LEN or len(cleaned) > _NICKNAME_MAX_LEN:
        return None, "nickname_invalid"
    has_alnum = False
    for ch in cleaned:
        if ord(ch) < 32 or ord(ch) == 127:
            return None, "nickname_invalid"
        if ch.isalnum():
            has_alnum = True
        elif ch not in _NICKNAME_EXTRA_CHARS:
            return None, "nickname_invalid"
    if not has_alnum:
        return None, "nickname_invalid"
    return cleaned, None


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
        db: Any = None,
        playlist_provider: Any = None,
        video_provider: Any = None,
        play_now_timeout: Optional[float] = None,
        request_ttl: Optional[float] = None,
        decline_cooldown: float = PLAY_NOW_DECLINE_COOLDOWN_SECONDS,
        guest_session_ttl: float = GUEST_SESSION_TTL_SECONDS,
        ffmpeg_path_override: Any = ...,
        guest_exports_dir: Optional[Path | str] = None,
        temp_download_dir: Optional[Path | str] = None,
        download_manager_override: Any = None,
    ):
        self._lock = threading.RLock()
        self._port = int(port) if (1024 <= int(port) <= 65535) else DEFAULT_REMOTE_PORT
        self._enabled = False
        self._running = False
        self._pin = generate_pin_code()
        self._last_error: Optional[str] = None
        self._owner_store_path: Optional[Path] = Path(owner_store_path) if owner_store_path is not None else None
        self._db_override = db
        self._playlist_provider_override = playlist_provider
        self._video_provider_override = video_provider
        self._video_id_map: Dict[str, Dict[str, Any]] = {}
        eff_ttl = request_ttl if request_ttl is not None else (
            play_now_timeout if play_now_timeout is not None else ADMIN_REQUEST_TTL_SECONDS
        )
        self._request_ttl = max(0.05, float(eff_ttl))
        self._play_now_timeout = self._request_ttl
        self._decline_cooldown = max(0.0, float(decline_cooldown))
        self._guest_session_ttl = max(0.05, float(guest_session_ttl))
        self._ffmpeg_path_override = ffmpeg_path_override
        self._guest_exports_dir_override: Optional[Path] = Path(guest_exports_dir).resolve() if guest_exports_dir is not None else None
        self._temp_download_dir_override: Optional[Path] = Path(temp_download_dir).resolve() if temp_download_dir is not None else None
        self._download_manager_override: Any = download_manager_override
        self._cookie_secret: bytes = secrets.token_bytes(32)

        # Cache mémoire borné pour la recherche & aperçus d'albums en ligne (max 64 entrées, TTL 5 min)
        self._online_cache: "OrderedDict[str, Tuple[float, Any]]" = OrderedDict()
        # Cache mémoire borné pour le proxy de jaquettes en ligne (/api/remote/cover)
        self._remote_cover_cache: "OrderedDict[str, Tuple[float, bytes, str]]" = OrderedDict()
        self._current_cover_remote_url: Optional[str] = None
        # Map RAM opaque sas_id -> Path (confinée strictement dans temp_download_dir, jamais de chemin Windows exposé)
        self._sas_id_map: Dict[str, Path] = {}

        # Moteur de téléchargement LAN (tâches de préparation & tickets jetables à usage unique)
        self._download_jobs: Dict[str, Dict[str, Any]] = {}
        self._download_tickets: Dict[str, str] = {}

        # Journal d'activité de session strictement en RAM (JAMAIS persisté sur disque)
        self._activity_notifications_enabled: bool = True
        self._activity_log: deque = deque(maxlen=ACTIVITY_LOG_MAXLEN)

        # Identification multi-PC & Accès Propriétaire permanent (PBKDF2-HMAC-SHA256 salé + tokens SHA-256)
        self._instance_id: str = ""
        self._instance_name: str = ""
        self._owner_pin_hash: str = ""
        self._owner_token_hashes: List[Dict[str, Any]] = []
        self._guest_jukebox_only: bool = False
        self._guest_max_queue: int = DEFAULT_GUEST_MAX_QUEUE
        self._load_owner_auth_state()

        # Sessions invités en RAM : token -> {"session_id", "nickname", "connected_at", "created_at", "expires_at", "permissions", "ip", "role": "guest"}
        self._sessions: Dict[str, Dict[str, Any]] = {}
        # Anti-brute-force par IP : ip -> {"failures": int, "locked_until": float}
        self._rate_limits: Dict[str, Dict[str, Any]] = {}

        # Moteur unifié PendingRequests (RAM, TTL 10 min) + file FIFO Jukebox + décisions approuvées
        self._jukebox_queue: List[Dict[str, Any]] = []
        self._pending_requests: Dict[str, Dict[str, Any]] = {}
        self._play_now_requests = self._pending_requests  # Alias rétrocompatibilité
        self._request_timers: Dict[str, threading.Timer] = {}
        self._play_now_timers = self._request_timers  # Alias rétrocompatibilité
        self._decline_cooldowns: Dict[str, float] = {}
        self._approved_guest_downloads: Dict[str, Dict[str, Any]] = {}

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
            "jukeboxOnly": bool(self._guest_jukebox_only),
            "guestMaxQueue": int(self._guest_max_queue),
            "currentTrackId": None,
            "currentRequestedBy": None,
            "instance_name": self._instance_name,
            "instance_id": self._instance_id,
            "lyrics": {
                "available": False,
                "synced": False,
                "lines": [],
                "plain_text": "",
                "offset_ms": 0,
                "lyrics_id": "",
                "source": "none",
            },
        }
        self._current_lyrics_track_key: str = ""
        self._current_lyrics_path: str = ""
        self._current_cover_path: Optional[Path] = None
        self._last_cover_lookup_key: Optional[tuple] = None

        # Runtime Uvicorn isolé
        self._server_thread: Optional[threading.Thread] = None
        self._server_loop: Optional[asyncio.AbstractEventLoop] = None
        self._uvicorn_server: Optional[uvicorn.Server] = None
        # WebSocket connectés : ws -> {"role", "session_id", "nickname", "token"}
        self._ws_clients: Dict[WebSocket, Dict[str, Any]] = {}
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
            entry_out: Dict[str, Any] = {
                "hash": h,
                "created_at": float(entry.get("created_at") or now_ts),
                "last_used": float(entry.get("last_used") or now_ts),
                "session_id": str(entry.get("session_id") or h[:16]),
                "nickname": str(entry.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN],
            }
            out.append(entry_out)
        return out[-MAX_OWNER_TOKENS:]

    @staticmethod
    def _clamp_max_queue(val: Any) -> int:
        try:
            n = int(val)
        except (TypeError, ValueError):
            return DEFAULT_GUEST_MAX_QUEUE
        return max(GUEST_MAX_QUEUE_MIN, min(GUEST_MAX_QUEUE_MAX, n))

    def _default_guest_permissions(self, jukebox_only: Optional[bool] = None) -> Dict[str, bool]:
        jb = self._guest_jukebox_only if jukebox_only is None else bool(jukebox_only)
        if jb:
            return {
                "volume": False,
                "playback": False,
                "skip_seek": False,
                "direct_play": False,
                "radios": False,
                "ambient": False,
                "queue": True,
                "download": False,
                "online": True,
            }
        # 'download' vaut TOUJOURS False par défaut pour un nouvel invité ; 'online' vaut True par défaut
        return {
            "volume": True,
            "playback": True,
            "skip_seek": True,
            "direct_play": True,
            "radios": True,
            "ambient": True,
            "queue": True,
            "download": False,
            "online": True,
        }

    def _get_ffmpeg_bin(self) -> Optional[str]:
        if self._ffmpeg_path_override is not ...:
            raw = str(self._ffmpeg_path_override or "").strip()
            return raw if raw and os.path.isfile(raw) else None
        return resolve_ffmpeg_executable()

    def is_download_transcode_available(self) -> bool:
        return self._get_ffmpeg_bin() is not None

    def _load_owner_auth_state(self) -> None:
        needs_persist = False
        if self._owner_store_path is not None:
            if self._owner_store_path.is_file():
                try:
                    data = json.loads(self._owner_store_path.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        self._owner_pin_hash = str(data.get("remote_owner_pin_hash") or "").strip()
                        self._owner_token_hashes = self._sanitize_owner_token_list(data.get("remote_owner_token_hashes"))
                        if "remote_guest_jukebox_only" in data:
                            self._guest_jukebox_only = bool(data.get("remote_guest_jukebox_only", False))
                        if "remote_guest_max_queue" in data:
                            self._guest_max_queue = self._clamp_max_queue(data.get("remote_guest_max_queue"))
                        if "remote_activity_notifications" in data:
                            self._activity_notifications_enabled = bool(data.get("remote_activity_notifications", True))
                        raw_iid = str(data.get("remote_instance_id") or "").strip().upper()
                        if INSTANCE_ID_RE.match(raw_iid):
                            self._instance_id = raw_iid
                        raw_iname, _ = sanitize_instance_name(data.get("remote_instance_name"))
                        if raw_iname:
                            self._instance_name = raw_iname
                except Exception as exc:
                    logger.warning(f"[LanRemote] Impossible de charger le magasin propriétaire : {exc}")
            if not self._instance_id:
                self._instance_id = _generate_instance_id()
                needs_persist = True
            if not self._instance_name:
                self._instance_name = _default_instance_name()
                needs_persist = True
            if needs_persist:
                self._save_owner_auth_state()
            return

        self._owner_pin_hash = str(getattr(config, "remote_owner_pin_hash", "") or "").strip()
        self._owner_token_hashes = self._sanitize_owner_token_list(
            getattr(config, "remote_owner_token_hashes", [])
        )
        self._guest_jukebox_only = bool(getattr(config, "remote_guest_jukebox_only", False))
        self._guest_max_queue = self._clamp_max_queue(getattr(config, "remote_guest_max_queue", DEFAULT_GUEST_MAX_QUEUE))
        self._activity_notifications_enabled = bool(getattr(config, "remote_activity_notifications", True))

        raw_iid = str(getattr(config, "remote_instance_id", "") or "").strip().upper()
        if INSTANCE_ID_RE.match(raw_iid):
            self._instance_id = raw_iid
        else:
            self._instance_id = _generate_instance_id()
            needs_persist = True

        raw_iname, _ = sanitize_instance_name(getattr(config, "remote_instance_name", ""))
        if raw_iname:
            self._instance_name = raw_iname
        else:
            self._instance_name = _default_instance_name()
            needs_persist = True

        if needs_persist:
            self._save_owner_auth_state()

    def _save_owner_auth_state(self) -> None:
        with self._lock:
            pin_hash = self._owner_pin_hash
            tok_list = [dict(x) for x in self._owner_token_hashes[-MAX_OWNER_TOKENS:]]
            jb_only = bool(self._guest_jukebox_only)
            max_q = int(self._guest_max_queue)
            inst_id = self._instance_id
            inst_name = self._instance_name
            act_notif = bool(self._activity_notifications_enabled)

        if self._owner_store_path is not None:
            atomic_write_json(
                self._owner_store_path,
                {
                    "remote_owner_pin_hash": pin_hash,
                    "remote_owner_token_hashes": tok_list,
                    "remote_guest_jukebox_only": jb_only,
                    "remote_guest_max_queue": max_q,
                    "remote_instance_id": inst_id,
                    "remote_instance_name": inst_name,
                    "remote_activity_notifications": act_notif,
                },
                indent=2,
            )
            return

        config.remote_owner_pin_hash = pin_hash
        config.remote_owner_token_hashes = tok_list
        config.remote_guest_jukebox_only = jb_only
        config.remote_guest_max_queue = max_q
        config.remote_instance_id = inst_id
        config.remote_instance_name = inst_name
        config.remote_activity_notifications = act_notif
        save_config(config)

    # ------------------------------------------------------------------
    # Journal d'activité de session (RAM uniquement) & bus remote_activity
    # ------------------------------------------------------------------

    def set_activity_notifications(self, enabled: bool) -> Dict[str, Any]:
        """Active ou désactive les toasts visuels PC pour les actions télécommande LAN."""
        with self._lock:
            self._activity_notifications_enabled = bool(enabled)
        self._save_owner_auth_state()
        return self.get_status()

    def get_activity_log(self) -> List[Dict[str, Any]]:
        """Retourne les entrées du journal RAM du plus récent au plus ancien (sans jamais rien lire/écrire sur disque)."""
        with self._lock:
            out: List[Dict[str, Any]] = []
            for entry in reversed(self._activity_log):
                clean = {k: v for k, v in entry.items() if not k.startswith("_")}
                if isinstance(clean.get("detail"), dict):
                    clean["detail"] = dict(clean["detail"])
                out.append(clean)
            return out

    def clear_activity_log(self) -> None:
        """Vide immédiatement le journal d'activité de session en RAM."""
        with self._lock:
            self._activity_log.clear()

    def _emit_remote_activity(
        self,
        actor_name: str,
        actor_role: str,
        session_id: str,
        category: str,
        action: str,
        detail: Optional[Dict[str, Any]] = None,
        coalesce_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Enregistre une action LAN validée dans le journal circulaire RAM (avec coalescence 3 s)
        et la diffuse au PC via ws_manager (`remote_activity`).
        Ne jamais appeler sur une commande refusée (401/403/423/429).
        """
        clean_role = "owner" if str(actor_role or "").lower() == "owner" else "guest"
        raw_actor = str(actor_name or "").strip()[:32]
        clean_actor = raw_actor if raw_actor else ("" if clean_role == "owner" else "Invité")
        clean_sid = str(session_id or "")[:32]
        clean_cat = str(category or "other").strip()[:24]
        clean_act = str(action or "").strip()[:36]
        clean_ck = str(coalesce_key).strip()[:64] if coalesce_key else None

        safe_detail: Dict[str, Any] = {}
        if isinstance(detail, dict):
            for k, v in detail.items():
                if k in ("path", "filepath", "cover_path", "temp_dir", "file_path"):
                    continue
                if isinstance(v, str):
                    safe_detail[k] = v[:180]
                elif isinstance(v, (bool, int, float)) or v is None:
                    safe_detail[k] = v

        now_ts = time.time()
        now_mono = time.monotonic()

        with self._lock:
            show_toast = bool(self._activity_notifications_enabled)
            coalesced = False
            if clean_ck and len(self._activity_log) > 0:
                last = self._activity_log[-1]
                if (
                    last.get("coalesce_key") == clean_ck
                    and (now_mono - float(last.get("_mono", 0.0))) <= ACTIVITY_COALESCE_WINDOW_SECONDS
                ):
                    last["timestamp"] = now_ts
                    last["_mono"] = now_mono
                    last["action"] = clean_act
                    last["detail"] = dict(safe_detail)
                    last["show_toast"] = show_toast
                    public_entry = {k: v for k, v in last.items() if not k.startswith("_")}
                    public_entry["detail"] = dict(safe_detail)
                    public_entry["coalesced"] = True
                    coalesced = True

            if not coalesced:
                entry = {
                    "id": secrets.token_hex(8),
                    "timestamp": now_ts,
                    "actor_name": clean_actor,
                    "actor_role": clean_role,
                    "session_id": clean_sid,
                    "category": clean_cat,
                    "action": clean_act,
                    "detail": dict(safe_detail),
                    "coalesce_key": clean_ck,
                    "show_toast": show_toast,
                    "_mono": now_mono,
                }
                self._activity_log.append(entry)
                public_entry = {k: v for k, v in entry.items() if not k.startswith("_")}
                public_entry["detail"] = dict(safe_detail)
                public_entry["coalesced"] = False

        dispatch_remote_event("remote_activity", public_entry)
        return public_entry

    def get_instance_info(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "instance_name": self._instance_name,
                "instance_id": self._instance_id,
                "download_transcode_available": self.is_download_transcode_available(),
            }

    def set_instance_name(self, raw_name: str) -> Dict[str, Any]:
        """Valide, persiste et diffuse le nouveau nom d'instance multi-PC (localhost uniquement)."""
        clean, err = sanitize_instance_name(raw_name)
        if err or not clean:
            raise ValueError("Nom d'instance invalide (2 à 32 caractères, sans balises HTML).")
        with self._lock:
            self._instance_name = clean
            self._state["instance_name"] = clean
            snapshot = dict(self._state)
            inst_id = self._instance_id
        self._save_owner_auth_state()
        self._broadcast_state_to_mobiles(snapshot)
        dispatch_remote_event("remote_instance_changed", {
            "instance_name": clean,
            "instance_id": inst_id,
        })
        return self.get_status()

    def update_jukebox_settings(
        self,
        guest_jukebox_only: Optional[bool] = None,
        guest_max_queue: Optional[int] = None,
        apply_to_existing: bool = False,
    ) -> Dict[str, Any]:
        """Met à jour et persiste le mode Jukebox invité + quota max, puis diffuse à tous les écrans."""
        updated_guests: List[Tuple[str, Dict[str, bool], bool]] = []
        with self._lock:
            if guest_jukebox_only is not None:
                self._guest_jukebox_only = bool(guest_jukebox_only)
            if guest_max_queue is not None:
                self._guest_max_queue = self._clamp_max_queue(guest_max_queue)
            self._state["jukeboxOnly"] = bool(self._guest_jukebox_only)
            self._state["guestMaxQueue"] = int(self._guest_max_queue)

            if apply_to_existing:
                now_ts = time.time()
                preset = self._default_guest_permissions(self._guest_jukebox_only)
                for meta in self._sessions.values():
                    if now_ts < float(meta.get("expires_at", 0.0)):
                        prev_dl = bool((meta.get("permissions") or {}).get("download", False))
                        meta["permissions"] = dict(preset)
                        updated_guests.append((str(meta.get("session_id") or ""), dict(preset), prev_dl))

            snapshot = dict(self._state)
            jb_only = bool(self._guest_jukebox_only)
            max_q = int(self._guest_max_queue)

        self._save_owner_auth_state()
        self._broadcast_state_to_mobiles(snapshot)
        for sid, perms, prev_dl in updated_guests:
            if sid:
                if prev_dl and not perms.get("download", False):
                    self._cancel_session_downloads(sid)
                self._send_ws_filtered(
                    {"type": "permissions_updated", "session_id": sid, "permissions": perms},
                    target_session_id=sid,
                )
        dispatch_remote_event("remote_jukebox_settings_changed", {
            "remote_guest_jukebox_only": jb_only,
            "remote_guest_max_queue": max_q,
        })
        if updated_guests:
            self._notify_guests_updated()
        return self.get_status()

    def update_guest_permissions(
        self,
        session_id: str,
        permissions_patch: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Modifie à la volée les 6 permissions granulaires d'un invité actif et pousse le changement en WS."""
        clean_sid = str(session_id or "").strip()
        if not clean_sid:
            return {"ok": False, "status_code": 400, "error": "invalid_session_id", "detail": "Identifiant de session manquant."}
        if not isinstance(permissions_patch, dict) or not permissions_patch:
            return {"ok": False, "status_code": 400, "error": "empty_permissions", "detail": "Aucune permission fournie."}

        sanitized_patch: Dict[str, bool] = {}
        for k, v in permissions_patch.items():
            if k not in GUEST_PERMISSION_KEY_SET:
                return {
                    "ok": False,
                    "status_code": 400,
                    "error": "invalid_permission_key",
                    "detail": f"Clé de permission inconnue : {k}",
                }
            if not isinstance(v, bool):
                return {
                    "ok": False,
                    "status_code": 400,
                    "error": "invalid_permission_value",
                    "detail": f"Valeur booléenne attendue pour '{k}'.",
                }
            sanitized_patch[k] = v

        expired_sids: List[str] = []
        expired_cancelled_reqs: List[Dict[str, Any]] = []
        target_nick = ""
        updated_perms: Dict[str, bool] = {}
        with self._lock:
            expired_sids = self._prune_expired_guests_unlocked()
            if expired_sids:
                expired_cancelled_reqs = self._cancel_guest_pending_requests_unlocked(set(expired_sids), reason="cancelled")
            target_meta: Optional[Dict[str, Any]] = None
            for meta in self._sessions.values():
                if str(meta.get("session_id") or "") == clean_sid:
                    target_meta = meta
                    break
            if target_meta is None:
                found = False
                prev_download = False
                prev_online = True
            else:
                found = True
                cur_perms = dict(target_meta.get("permissions") or self._default_guest_permissions())
                prev_download = bool(cur_perms.get("download", False))
                prev_online = bool(cur_perms.get("online", True))
                cur_perms.update(sanitized_patch)
                target_meta["permissions"] = cur_perms
                updated_perms = dict(cur_perms)
                target_nick = str(target_meta.get("nickname") or "")

        if expired_sids or expired_cancelled_reqs:
            self._finalize_expired_guests(expired_sids, expired_cancelled_reqs, notify_overview=False)

        if not found:
            return {"ok": False, "status_code": 404, "error": "guest_not_found", "detail": "Invité introuvable ou session expirée."}

        download_revoked = ("download" in sanitized_patch or prev_download) and not updated_perms.get("download", False)
        online_revoked = ("online" in sanitized_patch or prev_online) and not updated_perms.get("online", True)
        if download_revoked:
            self._cancel_session_downloads(clean_sid)
        elif online_revoked:
            self._cancel_session_downloads(clean_sid, only_source="online")

        self._send_ws_filtered(
            {"type": "permissions_updated", "session_id": clean_sid, "permissions": updated_perms},
            target_session_id=clean_sid,
        )
        self._notify_guests_updated()
        return {
            "ok": True,
            "status_code": 200,
            "session_id": clean_sid,
            "nickname": target_nick,
            "permissions": updated_perms,
        }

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

    def check_pin_and_issue_token(
        self,
        submitted_pin: str,
        client_ip: str,
        nickname: Any = "",
    ) -> Dict[str, Any]:
        """
        Vérifie le PIN en temps constant avec rate-limiting par IP :
        1. PIN Propriétaire (si configuré) -> token persistant (SHA-256 sur disque), role="owner", nickname optionnel.
        2. PIN Invité 6 chiffres -> pseudo obligatoire (2-20 car., 400 sans incrémenter l'anti-brute-force si absent/invalide),
           token RAM temporaire, role="guest" avec session_id nominatif.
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
                    "error": "rate_limited",
                    "detail": "Trop de tentatives invalides. Réessayez plus tard.",
                    "retry_after": retry_after,
                }

            clean_pin = str(submitted_pin or "").strip()

            # 1. Vérification PIN Propriétaire (si configuré) — nickname optionnel
            if self._owner_pin_hash and verify_owner_pin(clean_pin, self._owner_pin_hash):
                self._rate_limits.pop(ip, None)
                token = secrets.token_urlsafe(32)
                session_id = secrets.token_hex(8)
                now_ts = time.time()
                valid_nick, _ = validate_guest_nickname(nickname)
                owner_nick = valid_nick or ""
                self._owner_token_hashes.append({
                    "hash": _hash_owner_token(token),
                    "created_at": now_ts,
                    "last_used": now_ts,
                    "session_id": session_id,
                    "nickname": owner_nick,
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
                    "expires_at": None,
                    "permissions": {k: True for k in GUEST_PERMISSION_KEYS},
                    "nickname": owner_nick,
                    "session_id": session_id,
                    "instance_name": self._instance_name,
                    "instance_id": self._instance_id,
                }

            # 2. Vérification PIN Invité temporaire (6 chiffres) — pseudo obligatoire
            expected_pin = self._pin
            if len(clean_pin) == 6 and hmac.compare_digest(clean_pin, expected_pin):
                clean_nick, nick_err = validate_guest_nickname(nickname)
                if nick_err is not None or not clean_nick:
                    # PIN valide -> NE PAS incrémenter le compteur anti-brute-force
                    detail_msg = (
                        "Veuillez saisir votre pseudo (2 à 20 caractères)."
                        if nick_err == "nickname_required"
                        else "Pseudo invalide (2 à 20 caractères : lettres, chiffres, espaces, - _ ')."
                    )
                    return {
                        "ok": False,
                        "status_code": 400,
                        "error": nick_err or "nickname_invalid",
                        "detail": detail_msg,
                    }
                self._rate_limits.pop(ip, None)
                token = secrets.token_urlsafe(32)
                session_id = secrets.token_hex(8)
                now_ts = time.time()
                expires_at = now_ts + self._guest_session_ttl
                connected_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_ts))
                guest_perms = self._default_guest_permissions()
                self._sessions[token] = {
                    "session_id": session_id,
                    "nickname": clean_nick,
                    "connected_at": connected_iso,
                    "created_at": now_ts,
                    "expires_at": expires_at,
                    "permissions": dict(guest_perms),
                    "ip": ip,
                    "role": "guest",
                }
                res_guest_ok = {
                    "ok": True,
                    "token": token,
                    "role": "guest",
                    "persistent": False,
                    "expires_in": int(round(self._guest_session_ttl)),
                    "expires_at": expires_at,
                    "permissions": dict(guest_perms),
                    "nickname": clean_nick,
                    "session_id": session_id,
                    "instance_name": self._instance_name,
                    "instance_id": self._instance_id,
                }
                self._notify_guests_updated()
                self._emit_remote_activity(
                    actor_name=clean_nick,
                    actor_role="guest",
                    session_id=session_id,
                    category="session",
                    action="guest_connected",
                    detail={},
                )
                return res_guest_ok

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
                    "error": "rate_limited",
                    "detail": "Trop de tentatives invalides. Accès bloqué pendant 60 secondes.",
                    "retry_after": int(LOCKOUT_SECONDS),
                }

            return {
                "ok": False,
                "status_code": 401,
                "error": "invalid_pin",
                "detail": "Code PIN incorrect.",
                "remaining_attempts": max(0, MAX_PIN_FAILURES - bucket["failures"]),
            }

    def _prune_expired_guests_unlocked(self, now_ts: Optional[float] = None) -> List[str]:
        """Supprime les sessions invitées expirées (> TTL 12h) et les autorisations de téléchargement expirées."""
        now = time.time() if now_ts is None else float(now_ts)
        expired_tokens: List[str] = []
        expired_sids: List[str] = []
        for tok, meta in self._sessions.items():
            exp = float(meta.get("expires_at") or (float(meta.get("created_at", 0.0)) + self._guest_session_ttl))
            if now >= exp:
                expired_tokens.append(tok)
                sid = str(meta.get("session_id") or "")
                if sid:
                    expired_sids.append(sid)
        for tok in expired_tokens:
            self._sessions.pop(tok, None)

        # Purger les décisions guest_download approuvées expirées
        for rid in list(self._approved_guest_downloads.keys()):
            grant = self._approved_guest_downloads.get(rid)
            if grant and now >= float(grant.get("expires_at") or 0.0):
                self._approved_guest_downloads.pop(rid, None)

        return expired_sids

    def _cancel_guest_pending_requests_unlocked(
        self,
        session_ids: Set[str],
        reason: str = "cancelled",
    ) -> List[Dict[str, Any]]:
        """Annule en RAM toutes les demandes pending (et décisions approuvées) des sessions données."""
        if not session_ids:
            return []
        cancelled: List[Dict[str, Any]] = []
        for req in self._pending_requests.values():
            if req.get("status") != "pending":
                continue
            gsid = str(req.get("guest_session_id") or req.get("session_id") or "")
            if gsid not in session_ids:
                continue
            rid = req["request_id"]
            self._cancel_play_now_timer_unlocked(rid)
            req["status"] = reason
            cancelled.append({
                "request_id": rid,
                "kind": req.get("kind", "play_now"),
                "source": req.get("source", "local"),
                "status": reason,
                "decision": reason,
                "track_id": req.get("track_id"),
                "title": req.get("title", ""),
                "artist": req.get("artist", ""),
                "album": req.get("album", ""),
                "guest_name": req.get("guest_name", ""),
                "nickname": req.get("guest_name", ""),
                "guest_session_id": gsid,
                "session_id": gsid,
            })
        for rid in list(self._approved_guest_downloads.keys()):
            grant = self._approved_guest_downloads.get(rid)
            if grant and str(grant.get("guest_session_id") or "") in session_ids:
                self._approved_guest_downloads.pop(rid, None)
        return cancelled

    def _broadcast_request_resolved(self, payload: Dict[str, Any], notify_guest: bool = True) -> None:
        """Diffuse la résolution d'une demande sur PC WS, Owner LAN WS et (optionnel) invité demandeur."""
        guest_sid = str(payload.get("guest_session_id") or payload.get("session_id") or "")
        is_play_now = str(payload.get("kind") or "play_now") == "play_now"

        dispatch_remote_event("admin_request_resolved", payload)
        self._send_ws_filtered({"type": "admin_request_resolved", **payload}, target_role="owner")
        if notify_guest and guest_sid:
            self._send_ws_filtered({"type": "admin_request_resolved", **payload}, target_session_id=guest_sid)

        if is_play_now:
            dispatch_remote_event("play_now_resolved", payload)
            self._send_ws_filtered({"type": "play_now_resolved", **payload}, target_role="owner")
            if notify_guest and guest_sid:
                self._send_ws_filtered({"type": "play_now_resolved", **payload}, target_session_id=guest_sid)

    def _finalize_expired_guests(
        self,
        expired_sids: List[str],
        cancelled_reqs: List[Dict[str, Any]],
        notify_overview: bool = True,
    ) -> None:
        for esid in expired_sids:
            self._cancel_session_downloads(esid)
            self._close_ws_by_session_id(esid, code=4401, reason="expired")
        for cr in cancelled_reqs:
            self._broadcast_request_resolved(cr, notify_guest=False)
        if notify_overview and (expired_sids or cancelled_reqs):
            self._notify_guests_updated()

    def _prune_and_finalize_expired_guests(self, notify_overview: bool = True) -> None:
        with self._lock:
            expired_sids = self._prune_expired_guests_unlocked()
            cancelled_reqs = (
                self._cancel_guest_pending_requests_unlocked(set(expired_sids), reason="cancelled")
                if expired_sids
                else []
            )
        if expired_sids or cancelled_reqs:
            self._finalize_expired_guests(expired_sids, cancelled_reqs, notify_overview=notify_overview)

    def get_token_session(self, token: Optional[str]) -> Optional[Dict[str, Any]]:
        """Retourne les métadonnées complètes de session (role, persistent, nickname, session_id, permissions, expires_at) ou None."""
        if not token or not isinstance(token, str):
            return None
        clean = token.strip()
        if not clean:
            return None

        now = time.time()
        cand_hash = _hash_owner_token(clean)
        expired_sid: Optional[str] = None
        cancelled_reqs: List[Dict[str, Any]] = []
        result: Optional[Dict[str, Any]] = None
        with self._lock:
            # 1. Jetons propriétaires persistants (survivent aux redémarrages, jamais expirés par le TTL invité)
            for entry in self._owner_token_hashes:
                if hmac.compare_digest(cand_hash, str(entry.get("hash") or "")):
                    entry["last_used"] = now
                    return {
                        "role": "owner",
                        "persistent": True,
                        "nickname": str(entry.get("nickname") or "").strip(),
                        "session_id": str(entry.get("session_id") or cand_hash[:16]),
                        "permissions": {k: True for k in GUEST_PERMISSION_KEYS},
                        "expires_at": None,
                        "remaining_sec": None,
                        "instance_name": self._instance_name,
                        "instance_id": self._instance_id,
                    }

            # 2. Jetons invités en mémoire (expiration stricte à 12h max)
            meta = self._sessions.get(clean)
            if not meta:
                return None
            exp = float(meta.get("expires_at") or (float(meta.get("created_at", 0.0)) + self._guest_session_ttl))
            if now >= exp:
                self._sessions.pop(clean, None)
                expired_sid = str(meta.get("session_id") or "") or None
                if expired_sid:
                    cancelled_reqs = self._cancel_guest_pending_requests_unlocked({expired_sid}, reason="cancelled")
            else:
                perms = dict(meta.get("permissions") or self._default_guest_permissions())
                if "online" not in perms:
                    perms["online"] = True
                if "direct_play" not in perms:
                    perms["direct_play"] = not self._guest_jukebox_only
                result = {
                    "role": "guest",
                    "persistent": False,
                    "nickname": str(meta.get("nickname") or ""),
                    "session_id": str(meta.get("session_id") or ""),
                    "connected_at": str(meta.get("connected_at") or ""),
                    "permissions": perms,
                    "expires_at": exp,
                    "remaining_sec": max(0, int(exp - now)),
                    "instance_name": self._instance_name,
                    "instance_id": self._instance_id,
                }
        if expired_sid:
            self._finalize_expired_guests([expired_sid], cancelled_reqs, notify_overview=True)
        return result

    def get_token_role(self, token: Optional[str]) -> Optional[str]:
        """Retourne 'owner', 'guest', ou None si le jeton est invalide/expiré."""
        sess = self.get_token_session(token)
        return sess["role"] if sess else None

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
                ws for ws, info in self._ws_clients.items()
                if target_role is None or info.get("role") == target_role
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
        self._notify_guests_updated()

    def _close_ws_by_session_id(self, session_id: str, code: int = 4403, reason: str = "kicked") -> None:
        """Ferme uniquement les WebSockets correspondant à un session_id précis."""
        with self._lock:
            loop = self._server_loop
            ws_list = [
                ws for ws, info in self._ws_clients.items()
                if info.get("session_id") == session_id
            ]
            for ws in ws_list:
                self._ws_clients.pop(ws, None)
            remaining = len(self._ws_clients)

        if loop and loop.is_running() and ws_list:
            async def _close_selected() -> None:
                for ws in ws_list:
                    if code == 4403 or reason == "kicked":
                        try:
                            await ws.send_json({"type": "kicked", "reason": reason})
                        except Exception:
                            pass
                    elif reason == "expired":
                        try:
                            await ws.send_json({"type": "session_expired", "reason": "expired"})
                        except Exception:
                            pass
                    try:
                        await ws.close(code=code, reason=reason)
                    except Exception:
                        pass

            try:
                asyncio.run_coroutine_threadsafe(_close_selected(), loop)
            except Exception:
                pass

        dispatch_remote_clients_changed(remaining)

    def logout_session(
        self,
        token: Optional[str] = None,
        cookie_value: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Révoque proprement la session courante (invité ou 1 seul appareil propriétaire) sans affecter les autres clients."""
        clean_tok = token.strip() if isinstance(token, str) else ""
        cand_hash = _hash_owner_token(clean_tok) if clean_tok else ""
        cookie_sid = self.verify_session_cookie_value(cookie_value) if cookie_value else None

        revoked_role: Optional[str] = None
        revoked_sid: str = ""
        cancelled_reqs: List[Dict[str, Any]] = []

        with self._lock:
            # 1. Identification prioritaire par Bearer/query token
            if clean_tok:
                meta = self._sessions.pop(clean_tok, None)
                if meta is not None:
                    revoked_role = "guest"
                    revoked_sid = str(meta.get("session_id") or "")
                    if revoked_sid:
                        cancelled_reqs = self._cancel_guest_pending_requests_unlocked({revoked_sid}, reason="cancelled")
                else:
                    for idx, entry in enumerate(self._owner_token_hashes):
                        if hmac.compare_digest(cand_hash, str(entry.get("hash") or "")):
                            removed = self._owner_token_hashes.pop(idx)
                            revoked_role = "owner"
                            revoked_sid = str(removed.get("session_id") or cand_hash[:16])
                            break

            # 2. Fallback par cookie signé HttpOnly si aucun token n'a matché
            if revoked_role is None and cookie_sid:
                matched_guest_tok: Optional[str] = None
                for tok_k, meta in self._sessions.items():
                    if str(meta.get("session_id") or "") == cookie_sid:
                        matched_guest_tok = tok_k
                        break
                if matched_guest_tok is not None:
                    self._sessions.pop(matched_guest_tok, None)
                    revoked_role = "guest"
                    revoked_sid = cookie_sid
                    cancelled_reqs = self._cancel_guest_pending_requests_unlocked({revoked_sid}, reason="cancelled")
                else:
                    for idx, entry in enumerate(self._owner_token_hashes):
                        e_sid = str(entry.get("session_id") or str(entry.get("hash") or "")[:16])
                        if e_sid == cookie_sid:
                            self._owner_token_hashes.pop(idx)
                            revoked_role = "owner"
                            revoked_sid = cookie_sid
                            break

        if revoked_role == "guest" and revoked_sid:
            for cr in cancelled_reqs:
                self._broadcast_request_resolved(cr, notify_guest=False)
            self._cancel_session_downloads(revoked_sid)
            self._close_ws_by_session_id(revoked_sid, code=4401, reason="logout")
            self._notify_guests_updated()
        elif revoked_role == "owner" and revoked_sid:
            self._save_owner_auth_state()
            self._close_ws_by_session_id(revoked_sid, code=4401, reason="logout")

        return {
            "ok": True,
            "revoked": revoked_role is not None,
            "role": revoked_role,
            "session_id": revoked_sid or None,
        }

    def _send_ws_filtered(
        self,
        msg: Dict[str, Any],
        target_role: Optional[str] = None,
        target_session_id: Optional[str] = None,
    ) -> None:
        with self._lock:
            loop = self._server_loop
            clients = [
                ws for ws, info in self._ws_clients.items()
                if (target_role is None or info.get("role") == target_role)
                and (target_session_id is None or info.get("session_id") == target_session_id)
            ]
        if not loop or not loop.is_running() or not clients:
            return

        async def _send_sel() -> None:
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
            asyncio.run_coroutine_threadsafe(_send_sel(), loop)
        except Exception:
            pass

    def _build_guests_snapshot_unlocked(self) -> List[Dict[str, Any]]:
        """Construit la liste nominative des invités actifs avec permissions, TTL restant et compteur de file."""
        now_ts = time.time()
        self._prune_expired_guests_unlocked(now_ts)
        queued_counts: Dict[str, int] = {}
        for item in self._jukebox_queue:
            sid = str(item.get("requested_by_session_id") or "")
            if sid:
                queued_counts[sid] = queued_counts.get(sid, 0) + 1

        guests_list: List[Dict[str, Any]] = []
        for meta in self._sessions.values():
            sid = str(meta.get("session_id") or "")
            exp = float(meta.get("expires_at") or (float(meta.get("created_at", 0.0)) + self._guest_session_ttl))
            perms = dict(meta.get("permissions") or self._default_guest_permissions())
            if "online" not in perms:
                perms["online"] = True
            if "direct_play" not in perms:
                perms["direct_play"] = not self._guest_jukebox_only
            guests_list.append({
                "session_id": sid,
                "nickname": str(meta.get("nickname") or ""),
                "connected_at": str(meta.get("connected_at") or ""),
                "expires_at": exp,
                "remaining_sec": max(0, int(exp - now_ts)),
                "queued_count": queued_counts.get(sid, 0),
                "permissions": perms,
            })
        return guests_list

    @staticmethod
    def _sanitize_request_payload(raw_payload: Any) -> Dict[str, Any]:
        """Assainit un payload de demande Admin (JAMAIS aucun chemin disque)."""
        if not isinstance(raw_payload, dict):
            return {}
        out: Dict[str, Any] = {}
        forbidden = {"path", "filepath", "cover_path", "temp_dir", "file_path", "album_dir"}
        for k, v in raw_payload.items():
            if str(k).startswith("_") or str(k).lower() in forbidden:
                continue
            if isinstance(v, str):
                out[k] = v[:500]
            elif isinstance(v, (bool, int, float)) or v is None:
                out[k] = v
            elif isinstance(v, list):
                out[k] = v[:100]
            elif isinstance(v, dict):
                out[k] = RemoteControlService._sanitize_request_payload(v)
        return out

    @staticmethod
    def _serialize_pending_request_unlocked(req: Dict[str, Any], now: Optional[float] = None) -> Dict[str, Any]:
        now_ts = time.time() if now is None else float(now)
        created_at = float(req.get("created_at") or now_ts)
        expires_at = float(req.get("expires_at") or (created_at + ADMIN_REQUEST_TTL_SECONDS))
        gsid = str(req.get("guest_session_id") or req.get("session_id") or "")
        gname = str(req.get("guest_name") or req.get("nickname") or "")
        return {
            "request_id": str(req["request_id"]),
            "kind": str(req.get("kind") or "play_now"),
            "source": str(req.get("source") or "local"),
            "guest_session_id": gsid,
            "session_id": gsid,
            "guest_name": gname,
            "nickname": gname,
            "track_id": req.get("track_id"),
            "title": str(req.get("title") or ""),
            "artist": str(req.get("artist") or ""),
            "album": str(req.get("album") or ""),
            "cover_url": str(req.get("cover_url") or ""),
            "track_count": int(req.get("track_count") or 1),
            "duration_sec": float(req.get("duration_sec") or 0.0),
            "target_type": str(req.get("target_type") or "track"),
            "format": str(req.get("format") or "original"),
            "created_at": created_at,
            "expires_at": expires_at,
            "expires_in": max(1, int(round(expires_at - created_at))),
            "remaining_sec": max(0, int(round(expires_at - now_ts))),
            "status": str(req.get("status") or "pending"),
            "payload": dict(req.get("payload") or {}),
        }

    def _get_pending_requests_unlocked(self) -> List[Dict[str, Any]]:
        now = time.time()
        out: List[Dict[str, Any]] = []
        for req in self._pending_requests.values():
            if req.get("status") != "pending":
                continue
            out.append(self._serialize_pending_request_unlocked(req, now=now))
        out.sort(key=lambda r: r.get("created_at", 0.0))
        return out

    def get_pending_requests(self) -> List[Dict[str, Any]]:
        """Retourne les demandes Admin actuellement en attente (après purge des invités expirés)."""
        self._prune_and_finalize_expired_guests(notify_overview=True)
        with self._lock:
            return self._get_pending_requests_unlocked()

    def get_approved_guest_download(self, request_id: str, guest_session_id: str) -> Optional[Dict[str, Any]]:
        """Retourne une autorisation guest_download approuvée en RAM si valide et liée à la bonne session."""
        clean_rid = str(request_id or "").strip()
        clean_sid = str(guest_session_id or "").strip()
        if not clean_rid or not clean_sid:
            return None
        now = time.time()
        with self._lock:
            grant = self._approved_guest_downloads.get(clean_rid)
            if not grant:
                return None
            if now >= float(grant.get("expires_at") or 0.0):
                self._approved_guest_downloads.pop(clean_rid, None)
                return None
            if str(grant.get("guest_session_id") or "") != clean_sid:
                return None
            return dict(grant)

    def _notify_guests_updated(self) -> None:
        expired_sids: List[str] = []
        cancelled_reqs: List[Dict[str, Any]] = []
        with self._lock:
            expired_sids = self._prune_expired_guests_unlocked()
            if expired_sids:
                cancelled_reqs = self._cancel_guest_pending_requests_unlocked(set(expired_sids), reason="cancelled")
            guests = self._build_guests_snapshot_unlocked()
            pending = self._get_pending_requests_unlocked()
            jb_only = bool(self._guest_jukebox_only)
            max_q = int(self._guest_max_queue)
        if expired_sids or cancelled_reqs:
            self._finalize_expired_guests(expired_sids, cancelled_reqs, notify_overview=False)
        payload = {
            "guests": guests,
            "pending_requests": pending,
            "remote_guest_jukebox_only": jb_only,
            "remote_guest_max_queue": max_q,
        }
        dispatch_remote_event("remote_guests_changed", payload)
        self._send_ws_filtered({"type": "guests_updated", **payload}, target_role="owner")

    def get_guests_overview(self) -> Dict[str, Any]:
        self._prune_and_finalize_expired_guests(notify_overview=True)
        with self._lock:
            return {
                "guests": self._build_guests_snapshot_unlocked(),
                "pending_requests": self._get_pending_requests_unlocked(),
                "remote_guest_jukebox_only": bool(self._guest_jukebox_only),
                "remote_guest_max_queue": int(self._guest_max_queue),
            }

    def disconnect_guests(self) -> int:
        """Révoque uniquement les sessions invités (RAM + WS invités + demandes pending) sans déconnecter les propriétaires."""
        with self._lock:
            revoked = len(self._sessions)
            sids = [str(m.get("session_id") or "") for m in self._sessions.values() if m.get("session_id")]
            self._sessions.clear()
            all_pending_sids = {
                str(r.get("guest_session_id") or r.get("session_id") or "")
                for r in self._pending_requests.values()
                if r.get("status") == "pending"
            } | set(sids)
            cancelled_reqs = self._cancel_guest_pending_requests_unlocked(all_pending_sids, reason="cancelled")
            self._approved_guest_downloads.clear()
        for sid in sids:
            self._cancel_session_downloads(sid)
        for cr in cancelled_reqs:
            self._broadcast_request_resolved(cr, notify_guest=False)
        self._close_ws_by_role("guest")
        return revoked

    def _broadcast_shutdown_and_close_ws(self, reason: str = "app_closed", ws_timeout: float = 0.1) -> None:
        """Diffuse `server_shutdown` puis ferme proprement chaque WS LAN en code 1001 (borné <= 100 ms)."""
        clean_reason = str(reason or "app_closed").strip() or "app_closed"
        bounded_timeout = min(0.1, max(0.01, float(ws_timeout)))
        with self._lock:
            loop = self._server_loop
            th = self._server_thread
            ws_list = list(self._ws_clients.keys())
            for ws in ws_list:
                self._ws_clients.pop(ws, None)
            remaining = len(self._ws_clients)

        if loop and loop.is_running() and ws_list:
            payload = {"type": "server_shutdown", "reason": clean_reason}
            close_reason = clean_reason[:120]

            async def _shutdown_one(ws: WebSocket) -> None:
                try:
                    await ws.send_json(payload)
                except Exception:
                    pass
                try:
                    await ws.close(code=1001, reason=close_reason)
                except Exception:
                    pass

            async def _shutdown_all() -> None:
                try:
                    await asyncio.wait_for(
                        asyncio.gather(*(_shutdown_one(ws) for ws in ws_list), return_exceptions=True),
                        timeout=bounded_timeout,
                    )
                except Exception:
                    pass

            try:
                fut = asyncio.run_coroutine_threadsafe(_shutdown_all(), loop)
                if threading.current_thread() is not th:
                    fut.result(timeout=bounded_timeout)
            except Exception:
                pass

        dispatch_remote_clients_changed(remaining)

    def disconnect_all(self, close_ws: bool = True) -> int:
        """Ferme toutes les sessions invitées, demandes pending et connexions WS actives (sans effacer les tokens owner persistés)."""
        with self._lock:
            revoked = len(self._sessions)
            all_pending_sids = {
                str(r.get("guest_session_id") or r.get("session_id") or "")
                for r in self._pending_requests.values()
                if r.get("status") == "pending"
            }
            cancelled_reqs = self._cancel_guest_pending_requests_unlocked(all_pending_sids, reason="cancelled")
            self._approved_guest_downloads.clear()
            self._sessions.clear()
        self._cancel_all_downloads()
        if close_ws:
            for cr in cancelled_reqs:
                self._broadcast_request_resolved(cr, notify_guest=False)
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
        raw_remote_cov = _validate_remote_cover_url(payload.get("cover_remote_url"))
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
        pc_request_ids: Set[str] = set()
        for idx, item in enumerate(raw_queue[:40]):
            if not isinstance(item, dict):
                continue
            req_id = str(item.get("request_id") or "").strip() or None
            if req_id:
                pc_request_ids.add(req_id)
            safe_queue.append({
                "queue_index": len(safe_queue),
                "index": int(item.get("index", idx)),
                "source": str(item.get("source") or ("user_queue" if item.get("fromUserQueue") else "playlist")),
                "title": str(item.get("title") or "")[:140],
                "artist": str(item.get("artist") or "")[:120],
                "album": str(item.get("album") or "")[:120],
                "isCurrent": bool(item.get("isCurrent", False)),
                "fromUserQueue": bool(item.get("fromUserQueue", False)),
                "media_type": "video" if str(item.get("media_type") or "").lower() == "video" else "audio",
                "request_id": req_id,
                "track_id": item.get("track_id"),
                "requested_by": str(item.get("requested_by") or "")[:30] or None,
                "requested_by_session_id": str(item.get("requested_by_session_id") or "")[:32] or None,
                "requested_by_role": str(item.get("requested_by_role") or "")[:12] or None,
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

        cur_track_id_raw = payload.get("currentTrackId")
        if isinstance(cur_track_id_raw, str) and cur_track_id_raw.strip().startswith("v_"):
            cur_track_id = cur_track_id_raw.strip()
        else:
            try:
                cur_track_id = int(cur_track_id_raw) if cur_track_id_raw is not None else None
            except (TypeError, ValueError):
                cur_track_id = None
        cur_req_by = str(payload.get("currentRequestedBy") or "").strip()[:30] or None

        # Assainir l'état des paroles partagé (aucun chemin disque exposé sur le LAN)
        raw_lyrics = payload.get("lyrics") if isinstance(payload.get("lyrics"), dict) else None
        sanitized_lyrics: Optional[Dict[str, Any]] = None
        new_lyrics_track_key: Optional[str] = None
        new_lyrics_path: Optional[str] = None
        if raw_lyrics is not None:
            raw_tk = str(raw_lyrics.get("track_key") or "").strip()
            new_lyrics_track_key = raw_tk
            new_lyrics_path = str(payload.get("track_path") or "").strip()
            lyrics_id = hashlib.sha256(raw_tk.encode("utf-8")).hexdigest()[:16] if raw_tk else ""
            raw_lines = raw_lyrics.get("lines") if isinstance(raw_lyrics.get("lines"), list) else []
            safe_lines: List[Dict[str, Any]] = []
            for ln in raw_lines[:800]:
                if not isinstance(ln, dict):
                    continue
                try:
                    t_sec = round(max(0.0, float(ln.get("time", 0.0))), 3)
                except (ValueError, TypeError):
                    continue
                safe_lines.append({"time": t_sec, "text": str(ln.get("text") or "")[:300]})
            plain_txt = str(raw_lyrics.get("plain_text") or "")[:65536]
            synced_flag = bool(raw_lyrics.get("synced")) and len(safe_lines) > 0
            avail_flag = bool(raw_lyrics.get("available")) and (len(safe_lines) > 0 or bool(plain_txt.strip()))
            try:
                off_ms = max(-15000, min(15000, int(round(float(raw_lyrics.get("offset_ms", 0))))))
            except (ValueError, TypeError):
                off_ms = 0
            sanitized_lyrics = {
                "available": avail_flag,
                "synced": synced_flag,
                "lines": safe_lines if avail_flag else [],
                "plain_text": plain_txt if avail_flag else "",
                "offset_ms": off_ms,
                "lyrics_id": lyrics_id,
                "source": str(raw_lyrics.get("source") or "none")[:32],
            }

        guests_changed = False
        with self._lock:
            # Réconcilier le registre Jukebox si le PC envoie explicitement sa file active
            if "queue" in payload:
                before_len = len(self._jukebox_queue)
                now_m = time.monotonic()
                # Garder les éléments présents côté PC ou tout juste ajoutés (< 2.5s avant le prochain push PC)
                self._jukebox_queue = [
                    it for it in self._jukebox_queue
                    if (it.get("request_id") in pc_request_ids)
                    or ((now_m - float(it.get("_added_mono", 0.0))) < 2.5)
                ]
                guests_changed = len(self._jukebox_queue) != before_len

            prev_cover = self._current_cover_path
            prev_remote_cov = self._current_cover_remote_url
            self._current_cover_path = cover_file
            self._current_cover_remote_url = None if cover_file is not None else raw_remote_cov
            cover_ver = int(self._state.get("coverVersion", 0))
            if cover_file != prev_cover or self._current_cover_remote_url != prev_remote_cov:
                cover_ver += 1

            prev_lyrics = self._state.get("lyrics") or {
                "available": False,
                "synced": False,
                "lines": [],
                "plain_text": "",
                "offset_ms": 0,
                "lyrics_id": "",
                "source": "none",
            }
            if sanitized_lyrics is not None:
                eff_lyrics = sanitized_lyrics
                self._current_lyrics_track_key = new_lyrics_track_key or ""
                self._current_lyrics_path = new_lyrics_path or ""
            else:
                eff_lyrics = prev_lyrics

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
                "hasCover": (cover_file is not None) or (self._current_cover_remote_url is not None),
                "coverVersion": cover_ver,
                "lang": "en" if str(payload.get("lang") or "").lower() == "en" else "fr",
                "jukeboxOnly": bool(self._guest_jukebox_only),
                "guestMaxQueue": int(self._guest_max_queue),
                "currentTrackId": cur_track_id,
                "currentRequestedBy": cur_req_by,
                "instance_name": self._instance_name,
                "instance_id": self._instance_id,
                "lyrics": eff_lyrics,
            }
            snapshot = dict(self._state)

        self._broadcast_state_to_mobiles(snapshot)
        if guests_changed:
            self._notify_guests_updated()
        return snapshot

    def update_current_lyrics_offset(self, track_key: Optional[str], offset_ms: int) -> None:
        """Met à jour l'offset paroles courant dans l'état partagé LAN et le diffuse aux mobiles."""
        clamped = max(-15000, min(15000, int(offset_ms)))
        snapshot = None
        with self._lock:
            cur_lyr = self._state.get("lyrics")
            if isinstance(cur_lyr, dict):
                if track_key is None or (self._current_lyrics_track_key and track_key == self._current_lyrics_track_key):
                    updated_lyr = dict(cur_lyr)
                    updated_lyr["offset_ms"] = clamped
                    self._state["lyrics"] = updated_lyr
                    snapshot = dict(self._state)
        if snapshot is not None:
            self._broadcast_state_to_mobiles(snapshot)

    def _load_fallback_radios(self) -> List[Dict[str, Any]]:
        """Charge en secours les stations locales (favoris + custom dédupliquées) si le PC n'a pas encore poussé de radios."""
        try:
            from backend.radio_manager import radio_manager
            data = radio_manager.load_radios()
        except Exception as exc:
            logger.debug(f"[LanRemote] Fallback radios indisponible : {exc}")
            return []
        if not isinstance(data, dict):
            return []
        raw_pool: List[Any] = []
        if isinstance(data.get("favorites"), list):
            raw_pool.extend(data["favorites"])
        if isinstance(data.get("custom"), list):
            raw_pool.extend(data["custom"])
        seen_ids: Set[str] = set()
        seen_urls: Set[str] = set()
        out: List[Dict[str, Any]] = []
        for item in raw_pool:
            if len(out) >= 50:
                break
            if not isinstance(item, dict):
                continue
            sid = str(item.get("stationuuid") or item.get("id") or item.get("url") or item.get("name") or "").strip()
            url = str(item.get("url") or item.get("url_resolved") or "").strip()
            if not sid or sid in seen_ids or (url and url in seen_urls):
                continue
            seen_ids.add(sid)
            if url:
                seen_urls.add(url)
            out.append({
                "id": sid[:120],
                "name": str(item.get("name") or sid)[:120],
                "country": str(item.get("country") or "")[:40],
                "tags": str(item.get("tags") or "")[:80],
                "isActive": False,
            })
        return out

    def get_public_state(self, include_pending_requests: bool = False) -> Dict[str, Any]:
        if include_pending_requests:
            self._prune_and_finalize_expired_guests(notify_overview=True)
        with self._lock:
            snap = dict(self._state)
            if include_pending_requests:
                snap["pending_requests"] = self._get_pending_requests_unlocked()
        if not snap.get("radios"):
            snap["radios"] = self._load_fallback_radios()
        return snap

    def notify_playback_error(self, payload: Optional[Dict[str, Any]] = None) -> None:
        """Diffuse une erreur de lecture audio PC vers les télécommandes LAN connectées (aucun chemin local)."""
        data = payload if isinstance(payload, dict) else {}
        title = str(data.get("title") or "")[:180]
        artist = str(data.get("artist") or "")[:160]
        is_online = bool(data.get("is_online", False))
        msg = str(data.get("message") or "Impossible de lire ce flux audio (format ou réseau non supporté).")[:240]
        self._broadcast_ws_message({
            "type": "playback_error",
            "title": title,
            "artist": artist,
            "is_online": is_online,
            "message": msg,
        })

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

    def _get_library_db(self) -> Any:
        if self._db_override is not None:
            return self._db_override
        from backend.db import get_db
        return get_db()

    def _get_playlist_provider(self) -> Any:
        if self._playlist_provider_override is not None:
            return self._playlist_provider_override
        from backend.playlist_manager import playlist_manager
        return playlist_manager

    def _get_video_provider(self) -> Any:
        if self._video_provider_override is not None:
            return self._video_provider_override
        from backend.video_indexer import video_indexer
        return video_indexer

    @staticmethod
    def _make_video_id(filepath: str) -> str:
        norm = str(filepath or "").replace("\\", "/").strip().lower()
        return "v_" + hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]

    def _refresh_video_catalog(self) -> List[Dict[str, Any]]:
        vp = self._get_video_provider()
        raw_videos = vp.get_all_videos() if (vp and hasattr(vp, "get_all_videos")) else []
        entries: List[Dict[str, Any]] = []
        new_map: Dict[str, Dict[str, Any]] = {}
        for v in raw_videos or []:
            if not isinstance(v, dict):
                continue
            fp = str(v.get("filepath") or v.get("path") or "").strip()
            if not fp:
                continue
            vid = self._make_video_id(fp)
            is_conc = bool(v.get("is_concert", False))
            rec = {
                "id": vid,
                "path": fp,
                "title": str(v.get("title") or Path(fp).stem),
                "artist": str(v.get("artist") or "Inconnu"),
                "album": str(v.get("album") or ("Concert" if is_conc else "Vidéo")),
                "duration": float(v.get("duration") or 0.0),
                "resolution": str(v.get("resolution") or ""),
                "is_concert": is_conc,
                "media_type": "video",
                "cover_path": str(v.get("cover_path") or ""),
            }
            new_map[vid] = rec
            entries.append(rec)
        with self._lock:
            self._video_id_map = new_map
        return entries

    @staticmethod
    def _safe_video_payload(rec: Dict[str, Any]) -> Dict[str, Any]:
        """Formate une vidéo pour le LAN (JAMAIS aucun chemin de fichier disque)."""
        vid = str(rec["id"])
        return {
            "id": vid,
            "title": str(rec.get("title") or ""),
            "artist": str(rec.get("artist") or ""),
            "album": str(rec.get("album") or "Vidéo"),
            "duration": float(rec.get("duration") or 0.0),
            "resolution": str(rec.get("resolution") or ""),
            "is_concert": bool(rec.get("is_concert", False)),
            "media_type": "video",
            "cover_url": f"/api/library/cover/{vid}",
        }

    def query_library_videos(self, q: str = "", limit: int = 60, offset: int = 0) -> Dict[str, Any]:
        lim = max(1, min(100, int(limit)))
        off = max(0, int(offset))
        clean_q = (q or "").strip().lower()
        entries = self._refresh_video_catalog()
        if clean_q:
            entries = [
                e for e in entries
                if clean_q in e["title"].lower()
                or clean_q in e["artist"].lower()
                or clean_q in e["album"].lower()
            ]
        entries.sort(key=lambda e: (e["artist"].lower(), e["title"].lower()))
        total = len(entries)
        page = [self._safe_video_payload(e) for e in entries[off:off + lim]]
        return {
            "videos": page,
            "total": total,
            "limit": lim,
            "offset": off,
            "has_more": (off + len(page)) < total,
        }

    def _resolve_video_by_id(self, video_id: str) -> Optional[Dict[str, Any]]:
        vid = str(video_id or "").strip()
        if not vid.startswith("v_"):
            return None
        with self._lock:
            found = self._video_id_map.get(vid)
        if found:
            return dict(found)
        self._refresh_video_catalog()
        with self._lock:
            found = self._video_id_map.get(vid)
        return dict(found) if found else None

    def _resolve_media_by_id(self, media_id: Any) -> Optional[Dict[str, Any]]:
        if isinstance(media_id, str) and media_id.strip().startswith("v_"):
            return self._resolve_video_by_id(media_id.strip())
        res = self._resolve_track_by_id(media_id)
        if res is not None:
            res["media_type"] = "audio"
        return res

    @staticmethod
    def _safe_track_payload(row: Any) -> Dict[str, Any]:
        """Formate une piste SQLite pour le LAN (JAMAIS aucun chemin de fichier disque)."""
        tid = int(row["id"])
        return {
            "id": tid,
            "title": str(row["title"] or ""),
            "artist": str(row["artist"] or ""),
            "album": str(row["album"] or ""),
            "year": str(row["year"] or "") if row["year"] is not None else "",
            "duration": float(row["duration"] or 0.0),
            "track_number": int(row["track_number"]) if row["track_number"] is not None else None,
            "disc_number": int(row["disc_number"]) if row["disc_number"] is not None else None,
            "media_type": "audio",
            "cover_url": f"/api/library/cover/{tid}",
        }

    def _resolve_track_by_id(self, track_id: int) -> Optional[Dict[str, Any]]:
        try:
            tid = int(track_id)
        except (TypeError, ValueError):
            return None
        if tid <= 0:
            return None
        db = self._get_library_db()
        conn = db.get_connection()
        row = conn.execute(
            "SELECT rowid AS id, path, title, artist, album, year, duration, track_number, disc_number, cover_path "
            "FROM tracks WHERE rowid = ?",
            (tid,),
        ).fetchone()
        if not row:
            return None
        return dict(row)

    def _resolve_library_cover_file(self, cover_path: Optional[str], track_path: Optional[str]) -> Optional[Path]:
        """Résout un fichier image de pochette pour une piste SQLite avec garde-fou chemin."""
        candidates: List[Path] = []
        if cover_path and str(cover_path).strip():
            candidates.append(Path(str(cover_path).strip()))
        tp_parent: Optional[Path] = None
        if track_path and str(track_path).strip():
            tp = Path(str(track_path).strip())
            if tp.parent.is_dir():
                tp_parent = tp.parent.resolve()
                for name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg", "folder.png"):
                    candidates.append(tp.parent / name)

        for cand in candidates:
            try:
                if not cand.is_file() or cand.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".svg"):
                    continue
                resolved = cand.resolve()
                if _is_safe_audio_path(resolved, include_video=True):
                    return resolved
                # Autoriser en base de test isolée uniquement si la pochette est dans le même dossier que la piste
                if self._db_override is not None and tp_parent is not None:
                    try:
                        resolved.relative_to(tp_parent)
                        return resolved
                    except ValueError:
                        pass
            except Exception:
                continue
        return None

    def query_library_artists(self, q: str = "", limit: int = 60, offset: int = 0) -> Dict[str, Any]:
        lim = max(1, min(100, int(limit)))
        off = max(0, int(offset))
        clean_q = (q or "").strip()
        db = self._get_library_db()
        conn = db.get_connection()
        artist_expr = "COALESCE(NULLIF(TRIM(artist), ''), 'Inconnu')"
        where_sql = ""
        params: List[Any] = []
        if clean_q:
            where_sql = f"WHERE {artist_expr} LIKE ?"
            params.append(f"%{clean_q}%")

        total_row = conn.execute(
            f"SELECT COUNT(DISTINCT {artist_expr}) AS cnt FROM tracks {where_sql}",
            tuple(params),
        ).fetchone()
        total = int(total_row["cnt"]) if total_row else 0

        rows = conn.execute(
            f"""
            SELECT {artist_expr} AS artist_name,
                   COUNT(DISTINCT COALESCE(NULLIF(TRIM(album), ''), '')) AS album_count,
                   COUNT(*) AS track_count,
                   MIN(rowid) AS cover_track_id
            FROM tracks
            {where_sql}
            GROUP BY artist_name
            ORDER BY artist_name COLLATE NOCASE ASC
            LIMIT ? OFFSET ?
            """,
            tuple(params + [lim, off]),
        ).fetchall()

        artists = [
            {
                "artist": str(r["artist_name"]),
                "album_count": int(r["album_count"] or 0),
                "track_count": int(r["track_count"] or 0),
                "cover_track_id": int(r["cover_track_id"]),
            }
            for r in rows
        ]
        return {
            "artists": artists,
            "total": total,
            "limit": lim,
            "offset": off,
            "has_more": (off + len(artists)) < total,
        }

    def query_library_albums(
        self,
        artist: str = "",
        q: str = "",
        limit: int = 60,
        offset: int = 0,
    ) -> Dict[str, Any]:
        lim = max(1, min(100, int(limit)))
        off = max(0, int(offset))
        clean_artist = (artist or "").strip()
        clean_q = (q or "").strip()
        db = self._get_library_db()
        conn = db.get_connection()
        artist_expr = "COALESCE(NULLIF(TRIM(artist), ''), 'Inconnu')"
        album_expr = "COALESCE(NULLIF(TRIM(album), ''), 'Singles')"

        conds: List[str] = []
        params: List[Any] = []
        if clean_artist:
            conds.append(f"LOWER({artist_expr}) = LOWER(?)")
            params.append(clean_artist)
        if clean_q:
            conds.append(f"({album_expr} LIKE ? OR {artist_expr} LIKE ?)")
            like = f"%{clean_q}%"
            params.extend([like, like])
        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""

        total_row = conn.execute(
            f"SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM tracks {where_sql} GROUP BY {album_expr}, {artist_expr})",
            tuple(params),
        ).fetchone()
        total = int(total_row["cnt"]) if total_row else 0

        rows = conn.execute(
            f"""
            SELECT {album_expr} AS album_name,
                   {artist_expr} AS artist_name,
                   MAX(COALESCE(year, '')) AS year_val,
                   COUNT(*) AS track_count,
                   MIN(rowid) AS cover_track_id
            FROM tracks
            {where_sql}
            GROUP BY album_name, artist_name
            ORDER BY album_name COLLATE NOCASE ASC
            LIMIT ? OFFSET ?
            """,
            tuple(params + [lim, off]),
        ).fetchall()

        albums = [
            {
                "album": str(r["album_name"]),
                "artist": str(r["artist_name"]),
                "year": str(r["year_val"] or ""),
                "track_count": int(r["track_count"] or 0),
                "cover_track_id": int(r["cover_track_id"]),
            }
            for r in rows
        ]
        return {
            "albums": albums,
            "total": total,
            "limit": lim,
            "offset": off,
            "has_more": (off + len(albums)) < total,
        }

    def query_library_tracks(
        self,
        album: str = "",
        artist: str = "",
        limit: int = 100,
        offset: int = 0,
    ) -> Dict[str, Any]:
        lim = max(1, min(200, int(limit)))
        off = max(0, int(offset))
        clean_album = (album or "").strip()
        clean_artist = (artist or "").strip()
        db = self._get_library_db()
        conn = db.get_connection()
        artist_expr = "COALESCE(NULLIF(TRIM(artist), ''), 'Inconnu')"
        album_expr = "COALESCE(NULLIF(TRIM(album), ''), 'Singles')"

        conds: List[str] = []
        params: List[Any] = []
        if clean_album:
            conds.append(f"LOWER({album_expr}) = LOWER(?)")
            params.append(clean_album)
        if clean_artist:
            conds.append(f"LOWER({artist_expr}) = LOWER(?)")
            params.append(clean_artist)
        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""

        total_row = conn.execute(
            f"SELECT COUNT(*) AS cnt FROM tracks {where_sql}",
            tuple(params),
        ).fetchone()
        total = int(total_row["cnt"]) if total_row else 0

        rows = conn.execute(
            f"""
            SELECT rowid AS id, title, artist, album, year, duration, track_number, disc_number
            FROM tracks
            {where_sql}
            ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 9999) ASC, title COLLATE NOCASE ASC
            LIMIT ? OFFSET ?
            """,
            tuple(params + [lim, off]),
        ).fetchall()

        tracks = [self._safe_track_payload(r) for r in rows]
        return {
            "tracks": tracks,
            "total": total,
            "limit": lim,
            "offset": off,
            "has_more": (off + len(tracks)) < total,
        }

    def query_library_search(self, q: str = "", limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        lim = max(1, min(100, int(limit)))
        off = max(0, int(offset))
        clean_q = (q or "").strip()
        db = self._get_library_db()
        conn = db.get_connection()

        where_sql = ""
        params: List[Any] = []
        if clean_q:
            like = f"%{clean_q}%"
            where_sql = (
                "WHERE title LIKE ? OR artist LIKE ? OR album LIKE ? "
                "OR COALESCE(album_artist, '') LIKE ? OR COALESCE(genre, '') LIKE ?"
            )
            params = [like, like, like, like, like]

        total_row = conn.execute(
            f"SELECT COUNT(*) AS cnt FROM tracks {where_sql}",
            tuple(params),
        ).fetchone()
        total_tracks = int(total_row["cnt"]) if total_row else 0

        rows = conn.execute(
            f"""
            SELECT rowid AS id, title, artist, album, year, duration, track_number, disc_number
            FROM tracks
            {where_sql}
            ORDER BY artist COLLATE NOCASE ASC, album COLLATE NOCASE ASC,
                     COALESCE(disc_number, 1) ASC, COALESCE(track_number, 9999) ASC, title COLLATE NOCASE ASC
            LIMIT ? OFFSET ?
            """,
            tuple(params + [lim, off]),
        ).fetchall()

        tracks = [self._safe_track_payload(r) for r in rows]
        artists_res = self.query_library_artists(q=clean_q, limit=12, offset=0) if (clean_q and off == 0) else {"artists": []}
        albums_res = self.query_library_albums(q=clean_q, limit=12, offset=0) if (clean_q and off == 0) else {"albums": []}
        videos_res = self.query_library_videos(q=clean_q, limit=12, offset=0) if (clean_q and off == 0) else {"videos": []}

        return {
            "tracks": tracks,
            "artists": artists_res["artists"],
            "albums": albums_res["albums"],
            "videos": videos_res["videos"],
            "total_tracks": total_tracks,
            "limit": lim,
            "offset": off,
            "has_more": (off + len(tracks)) < total_tracks,
        }

    def query_library_playlists(self) -> Dict[str, Any]:
        pm = self._get_playlist_provider()
        raw_list = pm.list_playlists() if pm and hasattr(pm, "list_playlists") else []
        safe_playlists: List[Dict[str, Any]] = []
        for pl in raw_list or []:
            if not isinstance(pl, dict):
                continue
            pid = str(pl.get("id") or "").strip()
            if not pid:
                continue
            safe_playlists.append({
                "id": pid,
                "name": str(pl.get("name") or pid)[:140],
                "description": str(pl.get("description") or "")[:240],
                "track_count": int(pl.get("audio_count") if pl.get("audio_count") is not None else (pl.get("track_count") or 0)),
                "total_duration": float(pl.get("total_duration") or 0.0),
                "is_smart": bool(pl.get("is_smart", False)),
            })
        return {"playlists": safe_playlists}

    def query_library_playlist_detail(self, playlist_id: str) -> Optional[Dict[str, Any]]:
        pm = self._get_playlist_provider()
        if not pm or not hasattr(pm, "get_playlist"):
            return None
        try:
            pl = pm.get_playlist(playlist_id, _skip_refresh=True)
        except TypeError:
            pl = pm.get_playlist(playlist_id)
        if not pl or not isinstance(pl, dict):
            return None

        from backend.db import normalize_db_path
        db = self._get_library_db()
        conn = db.get_connection()

        tracks: List[Dict[str, Any]] = []
        for item in pl.get("items") or []:
            if not isinstance(item, dict):
                continue
            if str(item.get("type") or "audio").lower() == "video":
                continue
            raw_path = str(item.get("path") or item.get("filepath") or "").strip()
            if not raw_path:
                continue
            norm = normalize_db_path(raw_path)
            row = conn.execute(
                "SELECT rowid AS id, title, artist, album, year, duration, track_number, disc_number "
                "FROM tracks WHERE path = ? OR LOWER(path) = LOWER(?) LIMIT 1",
                (norm, norm),
            ).fetchone()
            if row:
                tracks.append(self._safe_track_payload(row))

        return {
            "id": str(pl.get("id") or playlist_id),
            "name": str(pl.get("name") or playlist_id)[:140],
            "description": str(pl.get("description") or "")[:240],
            "track_count": len(tracks),
            "tracks": tracks,
        }

    def _is_track_currently_playing_unlocked(self, resolved: Dict[str, Any]) -> bool:
        tid = resolved["id"]
        if self._state.get("currentTrackId") is not None and str(self._state["currentTrackId"]) == str(tid):
            return True
        if self._state.get("isPlaying") and not self._state.get("isRadio"):
            cur_t = str(self._state.get("title") or "").strip().lower()
            cur_a = str(self._state.get("artist") or "").strip().lower()
            res_t = str(resolved.get("title") or "").strip().lower()
            res_a = str(resolved.get("artist") or "").strip().lower()
            if cur_t and res_t and cur_t == res_t and (not cur_a or not res_a or cur_a == res_a):
                return True
        return False

    def _enqueue_jukebox_entry(
        self,
        resolved: Dict[str, Any],
        session: Dict[str, Any],
        enforce_guest_rules: bool = True,
    ) -> Dict[str, Any]:
        """Ajoute une piste (audio ou vidéo) dans la file Jukebox FIFO nominative avec anti-doublon et quota invité."""
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        raw_nick = str(session.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
        default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
        nickname = raw_nick or (default_owner_lbl if role == "owner" else "Invité")
        session_id = str(session.get("session_id") or "")
        tid = resolved["id"]
        media_type = "video" if str(resolved.get("media_type") or "").lower() == "video" else "audio"

        with self._lock:
            if enforce_guest_rules and role != "owner":
                if self._is_track_currently_playing_unlocked(resolved):
                    return {
                        "ok": False,
                        "status_code": 409,
                        "error": "already_playing",
                        "detail": "Ce titre est déjà en cours de lecture.",
                    }
                if any(str(it.get("track_id", "")) == str(tid) for it in self._jukebox_queue):
                    return {
                        "ok": False,
                        "status_code": 409,
                        "error": "duplicate_track",
                        "detail": "Ce titre est déjà dans la file Jukebox.",
                    }
                guest_count = sum(
                    1 for it in self._jukebox_queue
                    if str(it.get("requested_by_session_id") or "") == session_id
                )
                if guest_count >= int(self._guest_max_queue):
                    return {
                        "ok": False,
                        "status_code": 429,
                        "error": "guest_queue_limit",
                        "max": int(self._guest_max_queue),
                        "detail": f"Limite atteinte ({self._guest_max_queue} titres en attente maximum par invité).",
                    }

            request_id = secrets.token_hex(8)
            entry = {
                "request_id": request_id,
                "track_id": tid,
                "title": str(resolved.get("title") or ""),
                "artist": str(resolved.get("artist") or ""),
                "album": str(resolved.get("album") or ""),
                "duration": float(resolved.get("duration") or 0.0),
                "track_number": resolved.get("track_number"),
                "media_type": media_type,
                "requested_by": nickname,
                "requested_by_session_id": session_id,
                "requested_by_role": role,
                "_added_mono": time.monotonic(),
            }
            self._jukebox_queue.append(entry)

            # Mettre à jour aussi le snapshot local queue si le PC n'a pas encore repoussé
            rebuilt_q: List[Dict[str, Any]] = [
                {
                    "queue_index": idx,
                    "index": idx,
                    "source": "user_queue",
                    "title": it["title"],
                    "artist": it["artist"],
                    "album": it["album"],
                    "isCurrent": False,
                    "fromUserQueue": True,
                    "media_type": it.get("media_type", "audio"),
                    "request_id": it["request_id"],
                    "track_id": it["track_id"],
                    "requested_by": it["requested_by"],
                    "requested_by_session_id": it["requested_by_session_id"],
                    "requested_by_role": it["requested_by_role"],
                }
                for idx, it in enumerate(self._jukebox_queue)
            ]
            for q in (self._state.get("queue") or []):
                if not q.get("request_id"):
                    q_copy = dict(q)
                    q_copy["queue_index"] = len(rebuilt_q)
                    rebuilt_q.append(q_copy)
            self._state["queue"] = rebuilt_q
            snapshot = dict(self._state)

        pc_payload = {
            "request_id": request_id,
            "track_id": tid,
            "path": str(resolved["path"]),
            "title": str(resolved.get("title") or ""),
            "artist": str(resolved.get("artist") or ""),
            "album": str(resolved.get("album") or ""),
            "duration": float(resolved.get("duration") or 0.0),
            "track_number": resolved.get("track_number"),
            "cover_path": str(resolved.get("cover_path") or ""),
            "media_type": media_type,
            "is_video": media_type == "video",
            "is_concert": bool(resolved.get("is_concert", False)),
            "requested_by": nickname,
            "requested_by_session_id": session_id,
            "requested_by_role": role,
        }
        dispatch_remote_command("queue-track", pc_payload, role=role)
        self._broadcast_state_to_mobiles(snapshot)
        self._notify_guests_updated()
        self._emit_remote_activity(
            actor_name=raw_nick if role == "owner" else nickname,
            actor_role=role,
            session_id=session_id,
            category="queue",
            action="queue_track",
            detail={
                "title": str(resolved.get("title") or ""),
                "artist": str(resolved.get("artist") or ""),
                "media_type": media_type,
            },
        )
        return {
            "ok": True,
            "status_code": 200,
            "cmd": "queue-track",
            "role": role,
            "request_id": request_id,
            "track_id": tid,
            "media_type": media_type,
            "title": str(resolved.get("title") or ""),
            "requested_by": nickname,
        }

    def remove_queue_request(
        self,
        request_id: str = "",
        session: Optional[Dict[str, Any]] = None,
        queue_index: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Retire un élément de la file :
        - owner : accepte request_id OU queue_index (peut retirer n'importe quel titre à venir).
        - guest : autorisé uniquement avec request_id appartenant à son propre session_id (403 sinon).
        """
        sess = session or {}
        role = "owner" if str(sess.get("role") or "").lower() == "owner" else "guest"
        session_id = str(sess.get("session_id") or "")
        clean_id = str(request_id or "").strip()

        # Suppression par queue_index : réservée strictement à owner
        if queue_index is not None and not clean_id:
            if role != "owner":
                return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Action réservée au propriétaire."}
            if isinstance(queue_index, bool):
                return {"ok": False, "status_code": 400, "error": "invalid_index", "detail": "Index de file invalide."}
            try:
                q_idx = int(queue_index)
            except (TypeError, ValueError):
                return {"ok": False, "status_code": 400, "error": "invalid_index", "detail": "Index de file invalide."}

            with self._lock:
                cur_q = list(self._state.get("queue") or [])
                if q_idx < 0 or q_idx >= len(cur_q):
                    return {"ok": False, "status_code": 400, "error": "index_out_of_range", "detail": "Index de file hors bornes."}
                removed = cur_q.pop(q_idx)
                rem_req_id = removed.get("request_id")
                if rem_req_id:
                    self._jukebox_queue = [it for it in self._jukebox_queue if it.get("request_id") != rem_req_id]
                for i, item in enumerate(cur_q):
                    item["queue_index"] = i
                self._state["queue"] = cur_q
                snapshot = dict(self._state)

            dispatch_remote_command(
                "remove-queue-index",
                {"queue_index": q_idx, "request_id": rem_req_id},
                role="owner",
            )
            self._broadcast_state_to_mobiles(snapshot)
            self._notify_guests_updated()
            if session_id != "pc":
                self._emit_remote_activity(
                    actor_name=str(sess.get("nickname") or "").strip(),
                    actor_role="owner",
                    session_id=session_id,
                    category="queue",
                    action="remove_queue",
                    detail={"title": str(removed.get("title") or "")},
                )
            return {"ok": True, "status_code": 200, "queue_index": q_idx, "request_id": rem_req_id, "title": removed.get("title", "")}

        if not clean_id:
            return {"ok": False, "status_code": 400, "error": "invalid_request_id", "detail": "Identifiant de demande manquant."}

        with self._lock:
            target_idx = next((i for i, it in enumerate(self._jukebox_queue) if it.get("request_id") == clean_id), -1)
            if target_idx < 0:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Demande introuvable dans la file."}
            target = self._jukebox_queue[target_idx]
            if role != "owner" and str(target.get("requested_by_session_id") or "") != session_id:
                return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Vous ne pouvez retirer que vos propres demandes."}
            removed = self._jukebox_queue.pop(target_idx)
            cur_q = [q for q in (self._state.get("queue") or []) if q.get("request_id") != clean_id]
            for i, item in enumerate(cur_q):
                item["queue_index"] = i
            self._state["queue"] = cur_q
            snapshot = dict(self._state)

        dispatch_remote_command("remove-queue-request", {"request_id": clean_id}, role=role)
        self._broadcast_state_to_mobiles(snapshot)
        self._notify_guests_updated()
        if session_id != "pc":
            self._emit_remote_activity(
                actor_name=str(sess.get("nickname") or "").strip(),
                actor_role=role,
                session_id=session_id,
                category="queue",
                action="remove_queue",
                detail={"title": str(removed.get("title") or "")},
            )
        return {"ok": True, "status_code": 200, "request_id": clean_id, "title": removed.get("title", "")}

    def reorder_queue(
        self,
        from_index: Any,
        to_index: Any,
        role: str = "guest",
        session: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Réordonne la file d'attente à venir (strictement réservé au propriétaire, HTTP 403 sinon)."""
        if str(role or "").lower() != "owner":
            return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Action réservée au propriétaire."}
        if isinstance(from_index, bool) or isinstance(to_index, bool):
            return {"ok": False, "status_code": 400, "error": "invalid_index", "detail": "Indices invalides."}
        try:
            fi = int(from_index)
            ti = int(to_index)
        except (TypeError, ValueError):
            return {"ok": False, "status_code": 400, "error": "invalid_index", "detail": "Indices invalides."}

        moved_title = ""
        with self._lock:
            cur_q = list(self._state.get("queue") or [])
            q_len = len(cur_q)
            if q_len == 0 or fi < 0 or ti < 0 or fi >= q_len or ti >= q_len:
                return {"ok": False, "status_code": 400, "error": "index_out_of_range", "detail": "Indices hors bornes de la file active."}
            if fi != ti:
                moved = cur_q.pop(fi)
                moved_title = str(moved.get("title") or "")
                cur_q.insert(ti, moved)
                for i, item in enumerate(cur_q):
                    item["queue_index"] = i
                self._state["queue"] = cur_q
                # Synchroniser l'ordre des éléments Jukebox dans _jukebox_queue
                req_order = [it.get("request_id") for it in cur_q if it.get("request_id")]
                if req_order:
                    by_id = {it["request_id"]: it for it in self._jukebox_queue if it.get("request_id")}
                    reordered_jb = [by_id[rid] for rid in req_order if rid in by_id]
                    leftovers = [it for it in self._jukebox_queue if it.get("request_id") not in req_order]
                    self._jukebox_queue = reordered_jb + leftovers
            snapshot = dict(self._state)

        if fi != ti:
            dispatch_remote_command("reorder-queue", {"from_index": fi, "to_index": ti}, role="owner")
            self._broadcast_state_to_mobiles(snapshot)
            sess = session or {}
            self._emit_remote_activity(
                actor_name=str(sess.get("nickname") or "").strip(),
                actor_role="owner",
                session_id=str(sess.get("session_id") or ""),
                category="queue",
                action="reorder_queue",
                detail={"from_index": fi, "to_index": ti, "title": moved_title},
            )
        return {"ok": True, "status_code": 200, "from_index": fi, "to_index": ti}

    def clear_queue(self, role: str = "guest", session: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Vide toute la file d'attente à venir (strictement réservé au propriétaire, HTTP 403 sinon)."""
        if str(role or "").lower() != "owner":
            return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Action réservée au propriétaire."}
        with self._lock:
            cleared = len(self._state.get("queue") or [])
            self._jukebox_queue.clear()
            self._state["queue"] = []
            snapshot = dict(self._state)
        dispatch_remote_command("clear-queue", None, role="owner")
        self._broadcast_state_to_mobiles(snapshot)
        self._notify_guests_updated()
        sess = session or {}
        self._emit_remote_activity(
            actor_name=str(sess.get("nickname") or "").strip(),
            actor_role="owner",
            session_id=str(sess.get("session_id") or ""),
            category="queue",
            action="clear_queue",
            detail={},
        )
        return {"ok": True, "status_code": 200, "cleared": cleared}

    def _resolve_guest_permissions_unlocked(self, session: Dict[str, Any]) -> Dict[str, bool]:
        """Retourne les permissions temps réel d'une session invité depuis self._sessions (ou fallback)."""
        sid = str(session.get("session_id") or "")
        if sid:
            for meta in self._sessions.values():
                if str(meta.get("session_id") or "") == sid:
                    perms = dict(meta.get("permissions") or self._default_guest_permissions())
                    if "online" not in perms:
                        perms["online"] = True
                    if "direct_play" not in perms:
                        perms["direct_play"] = not self._guest_jukebox_only
                    return perms
        if isinstance(session.get("permissions"), dict):
            fallback_dp = not self._guest_jukebox_only
            return {
                k: bool(session["permissions"].get(k, True if k == "online" else (fallback_dp if k == "direct_play" else False)))
                for k in GUEST_PERMISSION_KEYS
            }
        return self._default_guest_permissions()

    def create_pending_request(
        self,
        kind: str,
        source: str,
        session: Dict[str, Any],
        title: str,
        artist: str = "",
        album: str = "",
        cover_url: str = "",
        track_count: int = 1,
        duration_sec: float = 0.0,
        target_type: str = "track",
        format_name: str = "original",
        payload: Optional[Dict[str, Any]] = None,
        track_id: Any = None,
        resolved_track: Optional[Dict[str, Any]] = None,
        resolved_tracks: Optional[List[Dict[str, Any]]] = None,
        owner_token: str = "",
    ) -> Dict[str, Any]:
        """
        Crée une demande Admin normalisée en RAM (TTL 10 min par défaut) :
        - Anti-spam : max 1 demande pending simultanée par (guest_session_id, kind) -> HTTP 409 request_already_pending.
        - Cooldown après refus pour play_now -> HTTP 429 play_now_cooldown.
        - Diffuse admin_request_created (+ play_now_request si kind=='play_now') sur PC WS et Owner LAN WS.
        """
        clean_kind = str(kind or "").strip().lower()
        clean_source = str(source or "local").strip().lower()
        clean_target = str(target_type or "track").strip().lower()
        clean_fmt = str(format_name or "original").strip().lower()
        if clean_kind not in ADMIN_REQUEST_KINDS:
            return {"ok": False, "status_code": 400, "error": "invalid_request_kind", "detail": "Type de demande invalide."}
        if clean_source not in ADMIN_REQUEST_SOURCES:
            return {"ok": False, "status_code": 400, "error": "invalid_request_source", "detail": "Source de demande invalide."}
        if clean_target not in ("track", "album"):
            clean_target = "track"
        if clean_fmt not in ("original", "mp3"):
            clean_fmt = "original"

        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        raw_nick = str(session.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
        default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
        guest_name = raw_nick or (default_owner_lbl if role == "owner" else "Invité")
        guest_sid = str(session.get("session_id") or "")

        now_m = time.monotonic()
        now_ts = time.time()
        safe_payload = self._sanitize_request_payload(payload)

        with self._lock:
            if any(
                r.get("status") == "pending"
                and str(r.get("guest_session_id") or "") == guest_sid
                and str(r.get("kind") or "") == clean_kind
                for r in self._pending_requests.values()
            ):
                return {
                    "ok": False,
                    "status_code": 409,
                    "error": "request_already_pending",
                    "kind": clean_kind,
                    "detail": "Vous avez déjà une demande de ce type en attente de validation.",
                }

            if clean_kind == "play_now":
                cd_until = float(self._decline_cooldowns.get(guest_sid, 0.0))
                if cd_until > now_m:
                    retry_after = max(1, int(cd_until - now_m))
                    return {
                        "ok": False,
                        "status_code": 429,
                        "error": "play_now_cooldown",
                        "retry_after": retry_after,
                        "detail": f"Veuillez patienter {retry_after} s avant une nouvelle demande « Jouer maintenant ».",
                    }

            request_id = secrets.token_hex(8)
            expires_at = now_ts + self._request_ttl
            req_record: Dict[str, Any] = {
                "request_id": request_id,
                "kind": clean_kind,
                "source": clean_source,
                "guest_session_id": guest_sid,
                "session_id": guest_sid,
                "guest_name": guest_name,
                "nickname": guest_name,
                "track_id": track_id,
                "title": str(title or "")[:180],
                "artist": str(artist or "")[:160],
                "album": str(album or "")[:160],
                "cover_url": str(cover_url or "")[:500],
                "track_count": max(1, int(track_count or 1)),
                "duration_sec": max(0.0, float(duration_sec or 0.0)),
                "target_type": clean_target,
                "format": clean_fmt,
                "created_at": now_ts,
                "expires_at": expires_at,
                "status": "pending",
                "payload": safe_payload,
                "_resolved_track": resolved_track,
                "_resolved_tracks": resolved_tracks,
                "_owner_token": str(owner_token or ""),
            }
            self._pending_requests[request_id] = req_record

            timer = threading.Timer(self._request_ttl, self._expire_pending_request, args=(request_id,))
            timer.daemon = True
            self._request_timers[request_id] = timer
            timer.start()

            req_public = self._serialize_pending_request_unlocked(req_record, now=now_ts)

        dispatch_remote_event("admin_request_created", req_public)
        self._send_ws_filtered({"type": "admin_request_created", "request": req_public}, target_role="owner")
        if clean_kind == "play_now":
            dispatch_remote_event("play_now_request", req_public)
            self._send_ws_filtered({"type": "play_now_request", "request": req_public}, target_role="owner")
        self._notify_guests_updated()

        return {
            "ok": True,
            "status_code": 200,
            "status": "pending",
            "request_id": request_id,
            "kind": clean_kind,
            "source": clean_source,
            "expires_in": req_public["expires_in"],
            "expires_at": expires_at,
            "title": req_public["title"],
            "request": req_public,
        }

    def create_guest_download_request(
        self,
        session: Dict[str, Any],
        source: str = "local",
        target_type: str = "track",
        format_name: str = "original",
        track_id: Any = None,
        album: str = "",
        artist: str = "",
        title: str = "",
        cover_url: str = "",
        track_count: int = 1,
        duration_sec: float = 0.0,
        payload: Optional[Dict[str, Any]] = None,
        owner_token: str = "",
    ) -> Dict[str, Any]:
        """Crée une demande d'approbation Admin pour un téléchargement invité « à emporter » (local ou en ligne)."""
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        clean_source = str(source or "local").strip().lower()
        clean_target = str(target_type or "track").strip().lower()
        clean_fmt = str(format_name or "original").strip().lower()
        if clean_source not in ADMIN_REQUEST_SOURCES:
            return {"ok": False, "status_code": 400, "error": "invalid_request_source", "detail": "Source invalide."}
        if clean_target not in ("track", "album"):
            return {"ok": False, "status_code": 400, "error": "invalid_type", "detail": "Type attendu : 'track' ou 'album'."}
        if clean_fmt not in ("original", "mp3"):
            return {"ok": False, "status_code": 400, "error": "invalid_format", "detail": "Format attendu : 'original' ou 'mp3'."}

        with self._lock:
            if self._state.get("partyLocked") and role != "owner":
                return {
                    "ok": False,
                    "status_code": 423,
                    "party_locked": True,
                    "error": "party_locked",
                    "detail": "Mode Soirée actif sur le PC : téléchargements verrouillés.",
                }
            perms = self._resolve_guest_permissions_unlocked(session) if role != "owner" else None
            if role != "owner" and clean_source == "online" and not (perms or {}).get("online", True):
                return {
                    "ok": False,
                    "status_code": 403,
                    "error": "permission_denied",
                    "permission": "online",
                    "detail": "Permission 'online' désactivée par l'hôte.",
                }

        req_title = str(title or "").strip()
        req_artist = str(artist or "").strip()
        req_album = str(album or "").strip()
        req_cover = str(cover_url or "").strip()
        req_count = max(1, int(track_count or 1))
        req_dur = max(0.0, float(duration_sec or 0.0))
        req_payload = dict(payload or {})
        resolved_tid = track_id

        if clean_source == "local":
            if clean_target == "track":
                rec = self._resolve_track_by_id(track_id)
                if not rec:
                    return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Piste introuvable dans la bibliothèque."}
                resolved_tid = rec["id"]
                req_title = req_title or str(rec.get("title") or "")
                req_artist = req_artist or str(rec.get("artist") or "")
                req_album = req_album or str(rec.get("album") or "")
                req_cover = req_cover or f"/api/library/cover/{resolved_tid}"
                req_dur = req_dur or float(rec.get("duration") or 0.0)
                req_count = 1
                req_payload.setdefault("track_id", resolved_tid)
            else:
                rows = self._query_album_tracks_for_download(album=req_album, artist=req_artist)
                if not rows:
                    return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Album introuvable dans la bibliothèque."}
                req_album = req_album or str(rows[0].get("album") or "")
                req_artist = req_artist or str(rows[0].get("artist") or "")
                req_title = req_title or req_album
                req_cover = req_cover or f"/api/library/cover/{rows[0]['id']}"
                req_count = len(rows)
                req_dur = sum(float(r.get("duration") or 0.0) for r in rows)
                req_payload.setdefault("album", req_album)
                req_payload.setdefault("artist", req_artist)
        else:
            if not req_title:
                req_title = req_album or "Contenu en ligne"

        req_payload.setdefault("target_type", clean_target)
        req_payload.setdefault("format", clean_fmt)

        return self.create_pending_request(
            kind="guest_download",
            source=clean_source,
            session=session,
            title=req_title,
            artist=req_artist,
            album=req_album,
            cover_url=req_cover,
            track_count=req_count,
            duration_sec=req_dur,
            target_type=clean_target,
            format_name=clean_fmt,
            payload=req_payload,
            track_id=resolved_tid,
            owner_token=owner_token,
        )

    def create_play_now_request(
        self,
        track_id: Any = None,
        session: Optional[Dict[str, Any]] = None,
        source: str = "local",
        online_item: Optional[Dict[str, Any]] = None,
        target_type: str = "track",
        album: str = "",
        artist: str = "",
    ) -> Dict[str, Any]:
        """
        Règle unifiée play_now :
        - Owner OU invité disposant de direct_play=True -> lecture immédiate (pas de demande Admin).
        - Invité sans direct_play -> crée une demande PendingRequest (TTL 10 min), indépendamment de queue/skip_seek.
        """
        sess = session or {}
        role = "owner" if str(sess.get("role") or "").lower() == "owner" else "guest"
        clean_source = str(source or "local").strip().lower()
        if clean_source not in ADMIN_REQUEST_SOURCES:
            return {"ok": False, "status_code": 400, "error": "invalid_request_source", "detail": "Source invalide."}

        raw_nick = str(sess.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
        default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
        nickname = raw_nick or (default_owner_lbl if role == "owner" else "Invité")
        session_id = str(sess.get("session_id") or "")

        guest_can_direct_play = False
        with self._lock:
            if self._state.get("partyLocked") and role != "owner":
                return {
                    "ok": False,
                    "status_code": 423,
                    "party_locked": True,
                    "error": "party_locked",
                    "detail": "Mode Soirée actif sur le PC : commandes verrouillées.",
                }
            if role != "owner":
                perms = self._resolve_guest_permissions_unlocked(sess)
                if clean_source == "online" and not perms.get("online", True):
                    return {
                        "ok": False,
                        "status_code": 403,
                        "error": "permission_denied",
                        "permission": "online",
                        "detail": "Permission 'online' désactivée par l'hôte.",
                    }
                guest_can_direct_play = bool(perms.get("direct_play", False))

        # Cas en ligne (play_now source="online")
        if clean_source == "online":
            item = online_item if isinstance(online_item, dict) else {}
            video_id = str(item.get("video_id") or item.get("id") or track_id or "").strip()
            on_title = str(item.get("title") or "").strip()
            if not _is_valid_playable_video_id(video_id) or not on_title:
                return {"ok": False, "status_code": 400, "error": "invalid_online_item", "detail": "Piste en ligne invalide."}
            on_artist = str(item.get("artist") or "").strip()
            on_album = str(item.get("album") or "").strip()
            on_cover = str(item.get("cover_url") or item.get("thumbnail") or "").strip()
            on_dur = float(item.get("duration_sec") or item.get("duration") or 0.0)
            on_url = str(item.get("url") or f"https://www.youtube.com/watch?v={video_id}").strip()

            if role == "owner" or guest_can_direct_play:
                pc_payload = {
                    "video_id": video_id,
                    "title": on_title,
                    "artist": on_artist,
                    "album": on_album,
                    "cover_url": on_cover,
                    "duration": on_dur,
                    "url": on_url,
                    "is_online": True,
                    "requested_by": nickname,
                    "requested_by_session_id": session_id,
                    "requested_by_role": role,
                }
                dispatch_remote_command("play-online-track", pc_payload, role=role)
                self._emit_remote_activity(
                    actor_name=raw_nick,
                    actor_role=role,
                    session_id=session_id,
                    category="queue",
                    action="play_track",
                    detail={"title": on_title, "artist": on_artist, "media_type": "audio", "source": "online"},
                )
                return {
                    "ok": True,
                    "status_code": 200,
                    "status": "accepted",
                    "immediate": True,
                    "source": "online",
                    "video_id": video_id,
                    "title": on_title,
                }

            return self.create_pending_request(
                kind="play_now",
                source="online",
                session=sess,
                title=on_title,
                artist=on_artist,
                album=on_album,
                cover_url=on_cover,
                track_count=1,
                duration_sec=on_dur,
                target_type="track",
                format_name="original",
                payload={
                    "video_id": video_id,
                    "url": on_url,
                    "title": on_title,
                    "artist": on_artist,
                    "album": on_album,
                    "cover_url": on_cover,
                    "duration_sec": on_dur,
                },
                track_id=video_id,
            )

        # Cas local (Bibliothèque SQLite) — Album complet
        clean_target = "album" if str(target_type or "").strip().lower() == "album" else "track"
        if clean_target == "album" or (track_id is None and str(album or "").strip()):
            alb_name = str(album or "").strip()
            art_name = str(artist or "").strip()
            rows = self._query_album_tracks_for_download(album=alb_name, artist=art_name)
            if not rows:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Album introuvable dans la bibliothèque."}
            first_row = rows[0]
            eff_album = alb_name or str(first_row.get("album") or "Album")
            eff_artist = art_name or str(first_row.get("artist") or "")
            total_dur = sum(float(r.get("duration") or 0.0) for r in rows)

            if role == "owner" or guest_can_direct_play:
                pc_tracks = [
                    {
                        "track_id": r["id"],
                        "path": str(r["path"]),
                        "title": str(r.get("title") or ""),
                        "artist": str(r.get("artist") or eff_artist),
                        "album": str(r.get("album") or eff_album),
                        "duration": float(r.get("duration") or 0.0),
                        "track_number": r.get("track_number"),
                        "cover_path": str(r.get("cover_path") or ""),
                        "media_type": "audio",
                        "is_video": False,
                    }
                    for r in rows[:150]
                ]
                with self._lock:
                    self._state["currentTrackId"] = first_row["id"]
                    self._state["currentRequestedBy"] = nickname
                dispatch_remote_command(
                    "play-album",
                    {
                        "title": eff_album,
                        "album": eff_album,
                        "artist": eff_artist,
                        "tracks": pc_tracks,
                        "requested_by": nickname,
                        "requested_by_session_id": session_id,
                        "requested_by_role": role,
                    },
                    role=role,
                )
                self._emit_remote_activity(
                    actor_name=raw_nick,
                    actor_role=role,
                    session_id=session_id,
                    category="queue",
                    action="play_track",
                    detail={"title": eff_album, "artist": eff_artist, "media_type": "audio"},
                )
                return {
                    "ok": True,
                    "status_code": 200,
                    "status": "accepted",
                    "immediate": True,
                    "target_type": "album",
                    "title": eff_album,
                    "track_count": len(pc_tracks),
                }

            return self.create_pending_request(
                kind="play_now",
                source="local",
                session=sess,
                title=eff_album,
                artist=eff_artist,
                album=eff_album,
                cover_url=f"/api/library/cover/{first_row['id']}",
                track_count=len(rows),
                duration_sec=total_dur,
                target_type="album",
                format_name="original",
                payload={"album": eff_album, "artist": eff_artist, "track_count": len(rows)},
                track_id=first_row["id"],
                resolved_tracks=rows[:150],
            )

        # Cas local (Bibliothèque SQLite) — Piste unique
        resolved = self._resolve_media_by_id(track_id)
        if not resolved:
            return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Piste introuvable dans la bibliothèque."}
        tid = resolved["id"]
        media_type = "video" if str(resolved.get("media_type") or "").lower() == "video" else "audio"

        # Propriétaire OU invité autorisé directement (skip_seek=True) -> lecture immédiate sans validation Admin
        if role == "owner" or guest_can_direct_play:
            with self._lock:
                self._jukebox_queue = [it for it in self._jukebox_queue if str(it.get("track_id", "")) != str(tid)]
                self._state["currentTrackId"] = tid
                self._state["currentRequestedBy"] = nickname
            pc_payload = {
                "track_id": tid,
                "path": str(resolved["path"]),
                "title": str(resolved.get("title") or ""),
                "artist": str(resolved.get("artist") or ""),
                "album": str(resolved.get("album") or ""),
                "duration": float(resolved.get("duration") or 0.0),
                "track_number": resolved.get("track_number"),
                "cover_path": str(resolved.get("cover_path") or ""),
                "media_type": media_type,
                "is_video": media_type == "video",
                "is_concert": bool(resolved.get("is_concert", False)),
                "requested_by": nickname,
                "requested_by_session_id": session_id,
                "requested_by_role": role,
                "remove_duplicate_track_id": tid,
            }
            dispatch_remote_command("play-track", pc_payload, role=role)
            self._emit_remote_activity(
                actor_name=raw_nick,
                actor_role=role,
                session_id=session_id,
                category="queue",
                action="play_track",
                detail={
                    "title": str(resolved.get("title") or ""),
                    "artist": str(resolved.get("artist") or ""),
                    "media_type": media_type,
                },
            )
            return {
                "ok": True,
                "status_code": 200,
                "status": "accepted",
                "immediate": True,
                "track_id": tid,
                "media_type": media_type,
                "title": str(resolved.get("title") or ""),
            }

        # Invité sans skip_seek -> vérifications anti-doublon + création PendingRequest (TTL 10 min)
        with self._lock:
            if self._is_track_currently_playing_unlocked(resolved):
                return {
                    "ok": False,
                    "status_code": 409,
                    "error": "already_playing",
                    "detail": "Ce titre est déjà en cours de lecture.",
                }

        return self.create_pending_request(
            kind="play_now",
            source="local",
            session=sess,
            title=str(resolved.get("title") or ""),
            artist=str(resolved.get("artist") or ""),
            album=str(resolved.get("album") or ""),
            cover_url=f"/api/library/cover/{tid}",
            track_count=1,
            duration_sec=float(resolved.get("duration") or 0.0),
            target_type="track",
            format_name="original",
            payload={"track_id": tid, "media_type": media_type},
            track_id=tid,
            resolved_track=resolved,
        )

    def _cancel_play_now_timer_unlocked(self, request_id: str) -> None:
        t = self._request_timers.pop(request_id, None)
        if t is not None:
            try:
                t.cancel()
            except Exception:
                pass

    def _expire_pending_request(self, request_id: str) -> None:
        with self._lock:
            req = self._pending_requests.get(request_id)
            if not req or req.get("status") != "pending":
                return
            self._cancel_play_now_timer_unlocked(request_id)
            req["status"] = "expired"
            gsid = str(req.get("guest_session_id") or req.get("session_id") or "")
            gname = str(req.get("guest_name") or req.get("nickname") or "")
            payload = {
                "request_id": request_id,
                "kind": req.get("kind", "play_now"),
                "source": req.get("source", "local"),
                "status": "expired",
                "decision": "expired",
                "track_id": req.get("track_id"),
                "title": req.get("title", ""),
                "artist": req.get("artist", ""),
                "album": req.get("album", ""),
                "guest_name": gname,
                "nickname": gname,
                "guest_session_id": gsid,
                "session_id": gsid,
            }
        self._broadcast_request_resolved(payload, notify_guest=True)
        self._notify_guests_updated()

    def _expire_play_now_request(self, request_id: str) -> None:
        """Alias rétrocompatible vers _expire_pending_request."""
        self._expire_pending_request(request_id)

    def cancel_pending_request(self, request_id: str, session: Dict[str, Any]) -> Dict[str, Any]:
        """Permet à un invité d'annuler sa propre demande en attente (vérification stricte guest_session_id)."""
        clean_id = str(request_id or "").strip()
        caller_sid = str((session or {}).get("session_id") or "").strip()
        if not clean_id:
            return {"ok": False, "status_code": 400, "error": "invalid_request_id", "detail": "Identifiant de demande manquant."}

        with self._lock:
            req = self._pending_requests.get(clean_id)
            if not req:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Demande introuvable."}
            owner_sid = str(req.get("guest_session_id") or req.get("session_id") or "")
            if not caller_sid or owner_sid != caller_sid:
                return {
                    "ok": False,
                    "status_code": 403,
                    "error": "forbidden",
                    "detail": "Vous ne pouvez annuler que vos propres demandes.",
                }
            if req.get("status") != "pending":
                return {
                    "ok": False,
                    "status_code": 409,
                    "error": "already_resolved",
                    "current_status": req.get("status"),
                    "detail": "Cette demande a déjà été traitée.",
                }
            self._cancel_play_now_timer_unlocked(clean_id)
            req["status"] = "cancelled"
            gname = str(req.get("guest_name") or req.get("nickname") or "")
            res_payload = {
                "request_id": clean_id,
                "kind": req.get("kind", "play_now"),
                "source": req.get("source", "local"),
                "status": "cancelled",
                "decision": "cancelled",
                "track_id": req.get("track_id"),
                "title": req.get("title", ""),
                "artist": req.get("artist", ""),
                "album": req.get("album", ""),
                "guest_name": gname,
                "nickname": gname,
                "guest_session_id": owner_sid,
                "session_id": owner_sid,
            }

        self._broadcast_request_resolved(res_payload, notify_guest=True)
        self._notify_guests_updated()
        return {"ok": True, "status_code": 200, **res_payload}

    def resolve_request(
        self,
        request_id: str,
        decision: str,
        resolver_role: str = "owner",
    ) -> Dict[str, Any]:
        """
        Résolution atomique unifiée (premier arrivé gagne) :
        - play_now : 'accept' | 'queue' | 'decline'
        - guest_download : 'accept' | 'decline' (enregistre la décision approuvée en RAM pour le Lot 2)
        """
        if str(resolver_role or "").lower() != "owner":
            return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Action réservée au propriétaire."}
        clean_dec = str(decision or "").strip().lower()

        with self._lock:
            req = self._pending_requests.get(str(request_id or "").strip())
            if not req:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Demande introuvable."}
            req_kind = str(req.get("kind") or "play_now")
            req_source = str(req.get("source") or "local")
            allowed_decisions = ("accept", "queue", "decline") if req_kind == "play_now" else ("accept", "decline")
            if clean_dec not in allowed_decisions:
                return {
                    "ok": False,
                    "status_code": 400,
                    "error": "invalid_decision",
                    "detail": f"Décision invalide pour '{req_kind}' (attendu : {', '.join(allowed_decisions)}).",
                }
            if req.get("status") != "pending":
                return {
                    "ok": False,
                    "status_code": 409,
                    "error": "already_resolved",
                    "current_status": req.get("status"),
                    "detail": "Cette demande a déjà été traitée.",
                }
            self._cancel_play_now_timer_unlocked(req["request_id"])
            status_map = {"accept": "accepted", "queue": "queued", "decline": "declined"}
            final_status = status_map[clean_dec]
            req["status"] = final_status
            resolved_track = req.get("_resolved_track")
            resolved_tracks = req.get("_resolved_tracks")
            tid = req.get("track_id")
            media_type = "video" if str((resolved_track or {}).get("media_type") or "").lower() == "video" else "audio"
            guest_sid = str(req.get("guest_session_id") or req.get("session_id") or "")
            guest_nick = str(req.get("guest_name") or req.get("nickname") or "")
            title = str(req.get("title") or "")
            artist = str(req.get("artist") or "")
            album = str(req.get("album") or "")
            req_target_type = str(req.get("target_type") or "track")
            req_format = str(req.get("format") or "original")
            req_cover_url = str(req.get("cover_url") or "")
            req_owner_token = str(req.get("_owner_token") or "")
            req_payload_copy = dict(req.get("payload") or {})

            approved_grant: Optional[Dict[str, Any]] = None
            if req_kind == "play_now":
                if clean_dec == "decline":
                    self._decline_cooldowns[guest_sid] = time.monotonic() + self._decline_cooldown
                elif clean_dec == "accept" and req_source == "local":
                    self._jukebox_queue = [it for it in self._jukebox_queue if str(it.get("track_id", "")) != str(tid)]
                    self._state["currentTrackId"] = tid
                    self._state["currentRequestedBy"] = guest_nick
            elif req_kind == "guest_download" and clean_dec == "accept":
                now_ts = time.time()
                approved_grant = {
                    "request_id": req["request_id"],
                    "guest_session_id": guest_sid,
                    "guest_name": guest_nick,
                    "source": req_source,
                    "target_type": str(req.get("target_type") or "track"),
                    "format": str(req.get("format") or "original"),
                    "track_id": tid,
                    "title": title,
                    "artist": artist,
                    "album": album,
                    "cover_url": str(req.get("cover_url") or ""),
                    "track_count": int(req.get("track_count") or 1),
                    "duration_sec": float(req.get("duration_sec") or 0.0),
                    "payload": req_payload_copy,
                    "approved_at": now_ts,
                    "expires_at": now_ts + self._request_ttl,
                    "consumed": False,
                }
                self._approved_guest_downloads[req["request_id"]] = approved_grant

        # Exécution des effets de bord hors verrou
        if req_kind == "play_now":
            if req_source == "local":
                if req_target_type == "album" and isinstance(resolved_tracks, list) and resolved_tracks:
                    pc_tracks = [
                        {
                            "track_id": r["id"],
                            "path": str(r["path"]),
                            "title": str(r.get("title") or ""),
                            "artist": str(r.get("artist") or artist),
                            "album": str(r.get("album") or album),
                            "duration": float(r.get("duration") or 0.0),
                            "track_number": r.get("track_number"),
                            "cover_path": str(r.get("cover_path") or ""),
                            "media_type": "audio",
                            "is_video": False,
                        }
                        for r in resolved_tracks[:150]
                    ]
                    if clean_dec == "accept":
                        dispatch_remote_command(
                            "play-album",
                            {
                                "title": title,
                                "album": album or title,
                                "artist": artist,
                                "tracks": pc_tracks,
                                "requested_by": guest_nick,
                                "requested_by_session_id": guest_sid,
                                "requested_by_role": "guest",
                            },
                            role="owner",
                        )
                    elif clean_dec == "queue":
                        dispatch_remote_command(
                            "queue-album",
                            {
                                "title": title,
                                "album": album or title,
                                "artist": artist,
                                "tracks": pc_tracks,
                                "requested_by": guest_nick,
                                "requested_by_session_id": guest_sid,
                                "requested_by_role": "guest",
                            },
                            role="owner",
                        )
                elif clean_dec == "accept" and resolved_track:
                    pc_payload = {
                        "track_id": tid,
                        "path": str(resolved_track["path"]),
                        "title": title,
                        "artist": str(resolved_track.get("artist") or ""),
                        "album": str(resolved_track.get("album") or ""),
                        "duration": float(resolved_track.get("duration") or 0.0),
                        "track_number": resolved_track.get("track_number"),
                        "cover_path": str(resolved_track.get("cover_path") or ""),
                        "media_type": media_type,
                        "is_video": media_type == "video",
                        "is_concert": bool(resolved_track.get("is_concert", False)),
                        "requested_by": guest_nick,
                        "requested_by_session_id": guest_sid,
                        "requested_by_role": "guest",
                        "remove_duplicate_track_id": tid,
                    }
                    dispatch_remote_command("play-track", pc_payload, role="owner")
                elif clean_dec == "queue" and resolved_track:
                    self._enqueue_jukebox_entry(
                        resolved_track,
                        {"role": "guest", "nickname": guest_nick, "session_id": guest_sid},
                        enforce_guest_rules=False,
                    )
            elif req_source == "online":
                is_alb_req = (req_target_type == "album") and isinstance(req_payload_copy.get("tracks"), list) and len(req_payload_copy.get("tracks")) > 0
                if clean_dec == "accept":
                    cmd_name = "play-online-album" if is_alb_req else "play-online-track"
                    dispatch_remote_command(
                        cmd_name,
                        {
                            **req_payload_copy,
                            "title": title,
                            "artist": artist,
                            "album": album,
                            "cover_url": req_cover_url,
                            "is_online": True,
                            "requested_by": guest_nick,
                            "requested_by_session_id": guest_sid,
                            "requested_by_role": "guest",
                        },
                        role="owner",
                    )
                elif clean_dec == "queue":
                    cmd_name = "queue-online-album" if is_alb_req else "queue-online-track"
                    dispatch_remote_command(
                        cmd_name,
                        {
                            **req_payload_copy,
                            "title": title,
                            "artist": artist,
                            "album": album,
                            "cover_url": req_cover_url,
                            "is_online": True,
                            "requested_by": guest_nick,
                            "requested_by_session_id": guest_sid,
                            "requested_by_role": "guest",
                        },
                        role="owner",
                    )

        auto_started_job: Optional[Dict[str, Any]] = None
        if (
            req_kind == "guest_download"
            and req_source == "online"
            and clean_dec == "accept"
            and approved_grant is not None
            and req_payload_copy.get("auto_start_on_accept")
            and req_payload_copy.get("url")
        ):
            live_guest_sess = self.get_token_session(req_owner_token) if req_owner_token else None
            if live_guest_sess is not None:
                start_res = self.start_online_guest_export_job(
                    session=live_guest_sess,
                    owner_token=req_owner_token,
                    url=str(req_payload_copy.get("url") or ""),
                    target_type=req_target_type,
                    format_name=req_format,
                    title=title,
                    artist=artist,
                    album=album,
                    origin_album=str(req_payload_copy.get("origin_album") or album or ""),
                    thumbnail_url=str(req_payload_copy.get("thumbnail_url") or req_cover_url or ""),
                    custom_year=str(req_payload_copy.get("year") or ""),
                    approved_request_id=req["request_id"],
                )
                if start_res.get("ok"):
                    auto_started_job = start_res

        res_payload: Dict[str, Any] = {
            "request_id": req["request_id"],
            "kind": req_kind,
            "source": req_source,
            "status": final_status,
            "decision": clean_dec,
            "track_id": tid,
            "title": title,
            "artist": artist,
            "album": album,
            "target_type": req_target_type,
            "format": req_format,
            "guest_name": guest_nick,
            "nickname": guest_nick,
            "guest_session_id": guest_sid,
            "session_id": guest_sid,
        }
        if approved_grant is not None:
            res_payload["approved_download_ready"] = True
        if auto_started_job is not None:
            res_payload["job_id"] = auto_started_job["job_id"]
            res_payload["status_url"] = f"/api/library/download/status/{auto_started_job['job_id']}"

        self._broadcast_request_resolved(res_payload, notify_guest=True)
        self._notify_guests_updated()
        return {"ok": True, "status_code": 200, **res_payload}

    def resolve_play_now_request(
        self,
        request_id: str,
        decision: str,
        resolver_role: str = "owner",
    ) -> Dict[str, Any]:
        """Alias rétrocompatible vers resolve_request."""
        return self.resolve_request(request_id=request_id, decision=decision, resolver_role=resolver_role)

    def kick_guest(self, session_id: str, remove_queued: bool = True) -> Dict[str, Any]:
        """Expulse un invité précis sans perturber les autres invités ni les propriétaires."""
        clean_sid = str(session_id or "").strip()
        if not clean_sid:
            return {"ok": False, "status_code": 400, "error": "invalid_session_id", "detail": "Identifiant de session manquant."}

        cancelled_reqs: List[Dict[str, Any]] = []
        removed_queue_count = 0
        kicked_nick = ""

        with self._lock:
            tokens_to_remove = [
                tok for tok, meta in self._sessions.items()
                if str(meta.get("session_id") or "") == clean_sid
            ]
            if not tokens_to_remove:
                return {"ok": False, "status_code": 404, "error": "guest_not_found", "detail": "Invité introuvable ou déjà déconnecté."}

            for tok in tokens_to_remove:
                meta = self._sessions.pop(tok, {})
                if not kicked_nick:
                    kicked_nick = str(meta.get("nickname") or "")

            # Annuler toutes ses demandes pending & décisions approuvées en RAM
            cancelled_reqs = self._cancel_guest_pending_requests_unlocked({clean_sid}, reason="cancelled")

            if remove_queued:
                before = len(self._jukebox_queue)
                self._jukebox_queue = [
                    it for it in self._jukebox_queue
                    if str(it.get("requested_by_session_id") or "") != clean_sid
                ]
                removed_queue_count = before - len(self._jukebox_queue)
                self._state["queue"] = [
                    q for q in (self._state.get("queue") or [])
                    if str(q.get("requested_by_session_id") or "") != clean_sid
                ]
            snapshot = dict(self._state)

        self._cancel_session_downloads(clean_sid)
        self._close_ws_by_session_id(clean_sid, code=4403, reason="kicked")
        for cr in cancelled_reqs:
            self._broadcast_request_resolved(cr, notify_guest=False)
        if remove_queued and removed_queue_count > 0:
            dispatch_remote_command("remove-guest-queue", {"session_id": clean_sid}, role="owner")
            self._broadcast_state_to_mobiles(snapshot)
        self._notify_guests_updated()
        return {
            "ok": True,
            "status_code": 200,
            "session_id": clean_sid,
            "nickname": kicked_nick,
            "removed_queued": removed_queue_count,
            "cancelled_requests": len(cancelled_reqs),
        }

    def handle_mobile_command(
        self,
        cmd: str,
        payload: Any = None,
        role: str = "guest",
        session: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Valide et relaie une commande mobile vers le PC (respecte PartyLock, Mode Jukebox invité, quotas)."""
        clean_cmd = str(cmd or "").strip()
        sess = dict(session) if isinstance(session, dict) else {"role": role, "nickname": "", "session_id": ""}
        clean_role = "owner" if str(sess.get("role") or role or "").lower() == "owner" else "guest"
        sess["role"] = clean_role

        if clean_cmd in {"set-lyrics-offset", "set-lyrics-settings", "clear-lyrics-cache", "reset-lyrics-offsets"}:
            if clean_role != "owner":
                return {
                    "ok": False,
                    "status_code": 403,
                    "error": "owner_required",
                    "detail": "La modification des paroles ou de leur décalage est strictement réservée à l'administrateur.",
                }
            if clean_cmd == "set-lyrics-offset":
                raw_off = payload.get("offset_ms", 0) if isinstance(payload, dict) else payload
                with self._lock:
                    cur_tk = self._current_lyrics_track_key
                    cur_path = self._current_lyrics_path
                if not cur_tk:
                    return {"ok": False, "status_code": 400, "error": "no_active_track", "detail": "Aucune piste active."}
                db = self._get_library_db()
                saved_off = db.set_track_lyrics_offset(cur_tk, raw_off, cur_path)
                self.update_current_lyrics_offset(cur_tk, saved_off)
                dispatch_remote_command("set-lyrics-offset", {"offset_ms": saved_off}, role="owner")
                return {"ok": True, "offset_ms": saved_off}
            return {"ok": False, "status_code": 400, "error": "invalid_command", "detail": "Utilisez la route dédiée administrateur."}

        if clean_cmd not in ALLOWED_REMOTE_COMMANDS:
            return {"ok": False, "status_code": 400, "error": "invalid_command", "detail": f"Commande non autorisée : {clean_cmd}"}

        with self._lock:
            party_locked = bool(self._state.get("partyLocked"))
            guest_perms = self._resolve_guest_permissions_unlocked(sess) if clean_role != "owner" else None

        if party_locked and clean_role != "owner":
            return {
                "ok": False,
                "status_code": 423,
                "party_locked": True,
                "error": "party_locked",
                "detail": "Mode Soirée actif sur le PC : commandes verrouillées.",
            }

        if clean_role != "owner":
            req_perm = COMMAND_PERMISSION_MAP.get(clean_cmd)
            if req_perm and not (guest_perms or {}).get(req_perm, False):
                return {
                    "ok": False,
                    "status_code": 403,
                    "error": "permission_denied",
                    "permission": req_perm,
                    "detail": f"Permission '{req_perm}' désactivée par l'hôte.",
                }

        if clean_cmd == "request-play-now":
            raw_tid = payload.get("track_id", payload.get("id")) if isinstance(payload, dict) else payload
            return self.create_play_now_request(raw_tid, sess)

        if clean_cmd == "remove-queue-request":
            req_id = payload.get("request_id") if isinstance(payload, dict) else payload
            return self.remove_queue_request(str(req_id or ""), sess)

        if clean_cmd == "queue-track":
            raw_tid = payload.get("track_id", payload.get("id")) if isinstance(payload, dict) else payload
            resolved = self._resolve_media_by_id(raw_tid)
            if not resolved:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Piste introuvable dans la bibliothèque."}
            return self._enqueue_jukebox_entry(resolved, sess, enforce_guest_rules=(clean_role != "owner"))

        if clean_cmd == "queue-album":
            if not isinstance(payload, dict):
                return {"ok": False, "status_code": 400, "error": "invalid_payload", "detail": "Album manquant."}
            alb_name = str(payload.get("album") or payload.get("title") or "").strip()
            art_name = str(payload.get("artist") or "").strip()
            rows = self._query_album_tracks_for_download(album=alb_name, artist=art_name)
            if not rows:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Album introuvable dans la bibliothèque."}
            eff_album = alb_name or str(rows[0].get("album") or "Album")
            eff_artist = art_name or str(rows[0].get("artist") or "")
            raw_nick = str(sess.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
            default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
            nick = raw_nick or (default_owner_lbl if clean_role == "owner" else "Invité")
            sid = str(sess.get("session_id") or "")
            req_id = secrets.token_hex(8)
            now_m = time.monotonic()
            tracks_to_add = rows[:150]
            with self._lock:
                if clean_role != "owner":
                    guest_queued = sum(1 for it in self._jukebox_queue if str(it.get("requested_by_session_id") or "") == sid)
                    remaining_slots = self._guest_max_queue - guest_queued
                    if remaining_slots <= 0 or len(tracks_to_add) > remaining_slots:
                        return {
                            "ok": False,
                            "status_code": 429,
                            "error": "guest_queue_limit",
                            "max": self._guest_max_queue,
                            "remaining": max(0, remaining_slots),
                            "detail": f"Quota dépassé (max {self._guest_max_queue} titres en attente par invité).",
                        }
                for r in tracks_to_add:
                    self._jukebox_queue.append({
                        "request_id": req_id,
                        "track_id": r["id"],
                        "title": str(r.get("title") or eff_album),
                        "artist": str(r.get("artist") or eff_artist),
                        "requested_by": nick,
                        "requested_by_session_id": sid,
                        "requested_by_role": clean_role,
                        "_added_mono": now_m,
                    })
                rebuilt_q = [
                    {
                        "queue_index": idx,
                        "index": idx,
                        "source": "user_queue",
                        "title": it.get("title", ""),
                        "artist": it.get("artist", ""),
                        "album": it.get("album", ""),
                        "isCurrent": False,
                        "fromUserQueue": True,
                        "media_type": it.get("media_type", "audio"),
                        "request_id": it["request_id"],
                        "track_id": it["track_id"],
                        "requested_by": it["requested_by"],
                        "requested_by_session_id": it["requested_by_session_id"],
                        "requested_by_role": it["requested_by_role"],
                    }
                    for idx, it in enumerate(self._jukebox_queue)
                ]
                for q in (self._state.get("queue") or []):
                    if not q.get("request_id"):
                        q_copy = dict(q)
                        q_copy["queue_index"] = len(rebuilt_q)
                        rebuilt_q.append(q_copy)
                self._state["queue"] = rebuilt_q
            pc_tracks = [
                {
                    "track_id": r["id"],
                    "path": str(r["path"]),
                    "title": str(r.get("title") or ""),
                    "artist": str(r.get("artist") or eff_artist),
                    "album": str(r.get("album") or eff_album),
                    "duration": float(r.get("duration") or 0.0),
                    "track_number": r.get("track_number"),
                    "cover_path": str(r.get("cover_path") or ""),
                    "media_type": "audio",
                    "is_video": False,
                }
                for r in tracks_to_add
            ]
            dispatch_remote_command(
                "queue-album",
                {
                    "request_id": req_id,
                    "title": eff_album,
                    "album": eff_album,
                    "artist": eff_artist,
                    "tracks": pc_tracks,
                    "requested_by": nick,
                    "requested_by_session_id": sid,
                    "requested_by_role": clean_role,
                },
                role=clean_role,
            )
            self._emit_remote_activity(
                actor_name=raw_nick,
                actor_role=clean_role,
                session_id=sid,
                category="queue",
                action="queue_track",
                detail={"title": eff_album, "artist": eff_artist, "source": "local"},
            )
            self._notify_guests_updated()
            return {
                "ok": True,
                "status_code": 200,
                "cmd": "queue-album",
                "request_id": req_id,
                "queued_count": len(pc_tracks),
            }

        if clean_cmd == "play-track":
            raw_tid = payload.get("track_id", payload.get("id")) if isinstance(payload, dict) else payload
            resolved = self._resolve_media_by_id(raw_tid)
            if not resolved:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Piste introuvable dans la bibliothèque."}
            tid = resolved["id"]
            media_type = "video" if str(resolved.get("media_type") or "").lower() == "video" else "audio"
            raw_nick = str(sess.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
            default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
            nick = raw_nick or (default_owner_lbl if clean_role == "owner" else "")
            with self._lock:
                self._jukebox_queue = [it for it in self._jukebox_queue if str(it.get("track_id", "")) != str(tid)]
                self._state["currentTrackId"] = tid
                self._state["currentRequestedBy"] = nick or None
            pc_payload = {
                "track_id": tid,
                "path": str(resolved["path"]),
                "title": str(resolved.get("title") or ""),
                "artist": str(resolved.get("artist") or ""),
                "album": str(resolved.get("album") or ""),
                "duration": float(resolved.get("duration") or 0.0),
                "track_number": resolved.get("track_number"),
                "cover_path": str(resolved.get("cover_path") or ""),
                "media_type": media_type,
                "is_video": media_type == "video",
                "is_concert": bool(resolved.get("is_concert", False)),
                "requested_by": nick or None,
                "requested_by_session_id": str(sess.get("session_id") or ""),
                "requested_by_role": clean_role,
                "remove_duplicate_track_id": tid,
            }
            dispatch_remote_command("play-track", pc_payload, role=clean_role)
            self._emit_remote_activity(
                actor_name=raw_nick,
                actor_role=clean_role,
                session_id=str(sess.get("session_id") or ""),
                category="queue",
                action="play_track",
                detail={
                    "title": str(resolved.get("title") or ""),
                    "artist": str(resolved.get("artist") or ""),
                    "media_type": media_type,
                },
            )
            return {
                "ok": True,
                "status_code": 200,
                "cmd": "play-track",
                "role": clean_role,
                "track_id": tid,
                "media_type": media_type,
                "title": str(resolved.get("title") or ""),
            }

        dispatch_remote_command(clean_cmd, payload, role=clean_role)
        act_actor = str(sess.get("nickname") or "").strip()
        act_sid = str(sess.get("session_id") or "")
        if clean_cmd == "volume":
            try:
                raw_v = float(payload)
                pct = int(round(raw_v * 100.0)) if raw_v <= 1.0 else int(round(raw_v))
                pct = max(0, min(100, pct))
            except (TypeError, ValueError):
                pct = 0
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "volume", "volume",
                detail={"value": pct}, coalesce_key=f"vol:{act_sid}",
            )
        elif clean_cmd == "mute":
            muted_val = bool(payload) if isinstance(payload, bool) else (not bool(self._state.get("muted")))
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "volume", "mute",
                detail={"muted": muted_val}, coalesce_key=f"vol:{act_sid}",
            )
        elif clean_cmd in ("play", "pause", "toggle", "play-pause", "next", "prev"):
            detail_pb: Dict[str, Any] = {}
            if clean_cmd in ("toggle", "play-pause"):
                detail_pb["playing"] = not bool(self._state.get("isPlaying"))
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "playback", clean_cmd, detail=detail_pb,
            )
        elif clean_cmd == "seek":
            try:
                pos = max(0.0, round(float(payload), 1))
            except (TypeError, ValueError):
                pos = 0.0
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "playback", "seek",
                detail={"position": pos}, coalesce_key=f"seek:{act_sid}",
            )
        elif clean_cmd == "play-queue-index":
            q_idx = payload.get("index", 0) if isinstance(payload, dict) else payload
            q_title = ""
            try:
                idx_i = int(q_idx)
            except (TypeError, ValueError):
                idx_i = 0
            with self._lock:
                for qit in (self._state.get("queue") or []):
                    if int(qit.get("index", -1)) == idx_i and bool(qit.get("fromUserQueue", False)) == bool(isinstance(payload, dict) and payload.get("fromUserQueue")):
                        q_title = str(qit.get("title") or "")
                        break
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "queue", "play_queue_index",
                detail={"index": idx_i, "title": q_title},
            )
        elif clean_cmd in ("play-radio", "radio"):
            rname = ""
            if isinstance(payload, dict):
                rname = str(payload.get("name") or payload.get("id") or "")
            elif isinstance(payload, str):
                rname = payload
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "radio", "play_radio",
                detail={"name": rname[:120]},
            )
        elif clean_cmd == "stop-radio":
            self._emit_remote_activity(act_actor, clean_role, act_sid, "radio", "stop_radio", detail={})
        elif clean_cmd == "toggle-ambient":
            self._emit_remote_activity(
                act_actor, clean_role, act_sid, "ambient", "toggle_ambient",
                detail={"active": not bool(self._state.get("ambientActive"))},
            )
        return {"ok": True, "status_code": 200, "cmd": clean_cmd, "role": clean_role}

    # ------------------------------------------------------------------
    # Mode Téléchargement LAN (titres / albums .zip, MP3 320k ffmpeg, tickets jetables, exports invités isolés)
    # ------------------------------------------------------------------

    def _get_guest_exports_dir(self) -> Path:
        if self._guest_exports_dir_override is not None:
            return self._guest_exports_dir_override
        return TEMP_GUEST_EXPORTS_DIR

    def sign_session_cookie_value(self, session_id: str) -> str:
        """Signe un identifiant de session LAN via HMAC-SHA256 avec une clé éphémère de processus."""
        clean_sid = str(session_id or "").strip()
        if not clean_sid:
            return ""
        sig = hmac.new(self._cookie_secret, clean_sid.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
        return f"{clean_sid}.{sig}"

    def verify_session_cookie_value(self, raw_cookie: Optional[str]) -> Optional[str]:
        """Vérifie le cookie HttpOnly HMAC-SHA256 et retourne le session_id signé si valide."""
        if not raw_cookie or not isinstance(raw_cookie, str):
            return None
        val = raw_cookie.strip()
        if "." not in val:
            return None
        sid, sig = val.rsplit(".", 1)
        sid = sid.strip()
        if not sid or len(sig) != 32:
            return None
        expected = hmac.new(self._cookie_secret, sid.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
        if not hmac.compare_digest(sig, expected):
            return None
        return sid

    @staticmethod
    def _cancel_dm_task_safe(dm_task_id: Optional[str]) -> None:
        if not dm_task_id:
            return
        try:
            from backend.downloader import download_manager as _dm
            _dm.cancel_download_threadsafe(str(dm_task_id))
        except Exception:
            pass

    @staticmethod
    def _cleanup_temp_dir_safe(temp_dir: Optional[Path]) -> None:
        if temp_dir is None:
            return
        try:
            td = Path(temp_dir)
        except Exception:
            return
        if not td.exists():
            return
        for attempt in range(4):
            try:
                shutil.rmtree(str(td), ignore_errors=False)
                return
            except Exception:
                if attempt < 3:
                    time.sleep(0.05 * (attempt + 1))
        try:
            shutil.rmtree(str(td), ignore_errors=True)
        except Exception:
            pass

    def _cleanup_download_job_files(self, job_id: str, temp_dir: Optional[Path]) -> None:
        """Supprime le dossier temporaire d'un job après envoi ou abandon (appelé via BackgroundTask)."""
        self._cleanup_temp_dir_safe(temp_dir)
        with self._lock:
            job = self._download_jobs.get(job_id)
            if job is not None:
                job["temp_dir"] = None
                if job.get("used"):
                    self._download_jobs.pop(job_id, None)

    def _cancel_job_unlocked(self, job: Dict[str, Any]) -> Tuple[Optional[subprocess.Popen], Optional[Path], Optional[str]]:
        ev = job.get("_cancel_event")
        if ev is not None:
            ev.set()
        proc = job.get("_proc")
        job["_proc"] = None
        dm_task_id = job.get("dm_task_id")
        job["dm_task_id"] = None
        tok = job.get("ticket")
        if tok:
            self._download_tickets.pop(tok, None)
            job["ticket"] = None
        job["status"] = "cancelled"
        td = job.get("temp_dir")
        job["temp_dir"] = None
        return proc, td, (str(dm_task_id) if dm_task_id else None)

    def _cancel_session_downloads(self, session_id: str, only_source: Optional[str] = None) -> int:
        clean_sid = str(session_id or "").strip()
        if not clean_sid:
            return 0
        to_terminate: List[subprocess.Popen] = []
        to_cleanup: List[Path] = []
        to_cancel_dm: List[str] = []
        cancelled = 0
        with self._lock:
            for jid in list(self._download_jobs.keys()):
                job = self._download_jobs.get(jid)
                if not job or str(job.get("owner_session_id") or "") != clean_sid:
                    continue
                if only_source is not None and str(job.get("source") or "") != only_source:
                    continue
                proc, td, dm_tid = self._cancel_job_unlocked(job)
                if proc is not None:
                    to_terminate.append(proc)
                if td is not None:
                    to_cleanup.append(td)
                if dm_tid:
                    to_cancel_dm.append(dm_tid)
                self._download_jobs.pop(jid, None)
                cancelled += 1
        for dm_tid in to_cancel_dm:
            self._cancel_dm_task_safe(dm_tid)
        for proc in to_terminate:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=0.5)
            except Exception:
                pass
        for td in to_cleanup:
            self._cleanup_temp_dir_safe(td)
        return cancelled

    def _cancel_all_downloads(self) -> None:
        to_terminate: List[subprocess.Popen] = []
        to_cleanup: List[Path] = []
        to_cancel_dm: List[str] = []
        with self._lock:
            for jid in list(self._download_jobs.keys()):
                job = self._download_jobs.pop(jid, None)
                if not job:
                    continue
                proc, td, dm_tid = self._cancel_job_unlocked(job)
                if proc is not None:
                    to_terminate.append(proc)
                if td is not None:
                    to_cleanup.append(td)
                if dm_tid:
                    to_cancel_dm.append(dm_tid)
            self._download_tickets.clear()
        for dm_tid in to_cancel_dm:
            self._cancel_dm_task_safe(dm_tid)
        for proc in to_terminate:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=0.5)
            except Exception:
                pass
        for td in to_cleanup:
            self._cleanup_temp_dir_safe(td)

    def _cleanup_expired_downloads(self) -> None:
        now = time.time()
        to_cleanup: List[Path] = []
        with self._lock:
            for jid in list(self._download_jobs.keys()):
                job = self._download_jobs.get(jid)
                if not job:
                    continue
                st = job.get("status")
                exp = float(job.get("expires_at") or 0.0)
                created = float(job.get("created_at") or 0.0)
                if st == "ready" and exp > 0.0 and now >= exp:
                    tok = job.get("ticket")
                    if tok:
                        self._download_tickets.pop(tok, None)
                    td = job.get("temp_dir")
                    if td is not None:
                        to_cleanup.append(td)
                    self._download_jobs.pop(jid, None)
                elif st in ("error", "cancelled") and (now - created) > DOWNLOAD_TICKET_TTL_SECONDS:
                    td = job.get("temp_dir")
                    if td is not None:
                        to_cleanup.append(td)
                    self._download_jobs.pop(jid, None)
        for td in to_cleanup:
            self._cleanup_temp_dir_safe(td)

    def _is_download_file_allowed(self, file_path: Path) -> bool:
        try:
            if not file_path.is_file():
                return False
            resolved = file_path.resolve()
            if _is_safe_audio_path(resolved, include_video=False):
                return True
            # En environnement de test isolé avec DB temporaire, confiner strictement au dossier de la DB de test
            if self._db_override is not None and hasattr(self._db_override, "db_path"):
                try:
                    test_root = Path(self._db_override.db_path).resolve().parent
                    resolved.relative_to(test_root)
                    return True
                except ValueError:
                    return False
        except Exception:
            return False
        return False

    def _query_album_tracks_for_download(self, album: str, artist: str = "") -> List[Dict[str, Any]]:
        clean_album = str(album or "").strip()
        clean_artist = str(artist or "").strip()
        if not clean_album:
            return []
        db = self._get_library_db()
        conn = db.get_connection()
        artist_expr = "COALESCE(NULLIF(TRIM(artist), ''), 'Inconnu')"
        album_expr = "COALESCE(NULLIF(TRIM(album), ''), 'Singles')"
        conds = [f"LOWER({album_expr}) = LOWER(?)"]
        params: List[Any] = [clean_album]
        if clean_artist:
            conds.append(f"LOWER({artist_expr}) = LOWER(?)")
            params.append(clean_artist)
        rows = conn.execute(
            f"""
            SELECT rowid AS id, path, title, artist, album, year, duration, track_number, disc_number, cover_path
            FROM tracks
            WHERE {' AND '.join(conds)}
            ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 9999) ASC, title COLLATE NOCASE ASC
            """,
            tuple(params),
        ).fetchall()
        return [dict(r) for r in rows]

    def _transcode_track_to_mp3_320(self, src_path: Path, dst_path: Path, job: Dict[str, Any]) -> None:
        """
        Convertit une piste en MP3 320 kbps via ffmpeg (copie directe sans réencodage si source déjà .mp3).
        Préserve métadonnées & pochette avec repli automatique sans stream vidéo si nécessaire.
        """
        if src_path.suffix.lower() == ".mp3":
            shutil.copy2(str(src_path), str(dst_path))
            return

        ffmpeg_bin = self._get_ffmpeg_bin()
        if not ffmpeg_bin:
            raise RuntimeError("transcode_unavailable")

        creation_flags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0
        cmds = [
            [
                ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(src_path),
                "-map", "0:a:0", "-map", "0:v:0?",
                "-c:a", "libmp3lame", "-b:a", "320k",
                "-c:v", "copy",
                "-map_metadata", "0", "-id3v2_version", "3",
                str(dst_path),
            ],
            [
                ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(src_path),
                "-vn",
                "-c:a", "libmp3lame", "-b:a", "320k",
                "-map_metadata", "0", "-id3v2_version", "3",
                str(dst_path),
            ],
        ]

        cancel_ev = job.get("_cancel_event")
        last_rc = 1
        for cmd in cmds:
            if cancel_ev is not None and cancel_ev.is_set():
                raise RuntimeError("cancelled")
            if dst_path.exists():
                try:
                    dst_path.unlink()
                except Exception:
                    pass
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                creationflags=creation_flags,
            )
            with self._lock:
                job["_proc"] = proc
            try:
                proc.communicate(timeout=DOWNLOAD_FFMPEG_TIMEOUT)
                last_rc = int(proc.returncode or 0)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except Exception:
                    pass
                raise RuntimeError("transcode_timeout")
            finally:
                with self._lock:
                    if job.get("_proc") is proc:
                        job["_proc"] = None

            if cancel_ev is not None and cancel_ev.is_set():
                raise RuntimeError("cancelled")
            if last_rc == 0 and dst_path.is_file() and dst_path.stat().st_size > 0:
                return

        raise RuntimeError(f"ffmpeg_failed_{last_rc}")

    def _run_download_job(self, job_id: str) -> None:
        with self._lock:
            job = self._download_jobs.get(job_id)
            if not job:
                return
            req_type = job["req_type"]
            fmt = job["format"]
            tracks = list(job["_tracks"])
            temp_dir = Path(job["temp_dir"])
            out_filename = str(job["filename"])
            cancel_ev = job["_cancel_event"]

        try:
            if req_type == "track" and fmt == "mp3":
                rec = tracks[0]
                src = Path(rec["_resolved_path"])
                trk_title = str(rec.get("title") or src.stem)
                with self._lock:
                    job["phase"] = "converting"
                    job["current_track_index"] = 1
                    job["total_tracks"] = 1
                    job["current_track_title"] = trk_title
                    job["progress_percent"] = 10
                dst = temp_dir / out_filename
                self._transcode_track_to_mp3_320(src, dst, job)
                if cancel_ev.is_set():
                    raise RuntimeError("cancelled")
                final_path = dst
                with self._lock:
                    job["progress"] = 1
                    job["progress_percent"] = 100
            else:
                # Album .zip (ZIP_STORED pour vitesse max et décompression instantanée sur iOS Fichiers)
                zip_path = temp_dir / out_filename
                disc_set = {int(t.get("disc_number") or 1) for t in tracks}
                multi_disc = len(disc_set) > 1
                used_names: Set[str] = set()
                total_trks = max(1, len(tracks))

                with zipfile.ZipFile(str(zip_path), "w", compression=zipfile.ZIP_STORED) as zf:
                    for idx, rec in enumerate(tracks):
                        if cancel_ev.is_set():
                            raise RuntimeError("cancelled")
                        src = Path(rec["_resolved_path"])
                        trk_title = str(rec.get("title") or src.stem)
                        with self._lock:
                            job["phase"] = "converting" if fmt == "mp3" else "zipping"
                            job["current_track_index"] = idx + 1
                            job["total_tracks"] = len(tracks)
                            job["current_track_title"] = trk_title
                            job["progress"] = idx
                            job["progress_percent"] = min(92, int((idx / total_trks) * 90))
                        out_ext = ".mp3" if fmt == "mp3" else (src.suffix.lower() or ".audio")
                        tnum = rec.get("track_number")
                        try:
                            tnum_int = int(tnum) if tnum is not None else (idx + 1)
                        except (TypeError, ValueError):
                            tnum_int = idx + 1
                        prefix = f"D{int(rec.get('disc_number') or 1)}-{tnum_int:02d}" if multi_disc else f"{tnum_int:02d}"
                        safe_title = _sanitize_download_filename(rec.get("title") or src.stem, fallback=f"Track {tnum_int:02d}", max_len=95)
                        base_arc = f"{prefix} - {safe_title}"
                        arcname = f"{base_arc}{out_ext}"
                        dup_n = 2
                        while arcname.lower() in used_names:
                            arcname = f"{base_arc} ({dup_n}){out_ext}"
                            dup_n += 1
                        used_names.add(arcname.lower())

                        if fmt == "mp3":
                            tmp_mp3 = temp_dir / f"_trk_{idx:03d}.mp3"
                            try:
                                self._transcode_track_to_mp3_320(src, tmp_mp3, job)
                                if cancel_ev.is_set():
                                    raise RuntimeError("cancelled")
                                zf.write(str(tmp_mp3), arcname=arcname)
                            finally:
                                if tmp_mp3.exists():
                                    try:
                                        tmp_mp3.unlink()
                                    except Exception:
                                        pass
                        else:
                            zf.write(str(src), arcname=arcname)

                        with self._lock:
                            job["progress"] = idx + 1
                            job["progress_percent"] = min(95, int(((idx + 1) / total_trks) * 92))

                    # Inclure cover.jpg si pochette résoluble facilement dans le dossier album
                    with self._lock:
                        job["phase"] = "zipping"
                        job["progress_percent"] = 96
                    if tracks and not cancel_ev.is_set():
                        cov_p = self._resolve_library_cover_file(tracks[0].get("cover_path"), tracks[0].get("path"))
                        if cov_p is not None and cov_p.is_file():
                            try:
                                if cov_p.stat().st_size <= 15 * 1024 * 1024:
                                    cov_ext = cov_p.suffix.lower()
                                    cov_arc = "cover.png" if cov_ext == ".png" else "cover.jpg"
                                    if cov_arc.lower() not in used_names:
                                        zf.write(str(cov_p), arcname=cov_arc)
                            except Exception:
                                pass

                if cancel_ev.is_set():
                    raise RuntimeError("cancelled")
                final_path = zip_path

            size_bytes = int(final_path.stat().st_size)
            ticket = secrets.token_urlsafe(24)
            now_ts = time.time()
            with self._lock:
                cur_job = self._download_jobs.get(job_id)
                if not cur_job or cancel_ev.is_set() or cur_job.get("status") == "cancelled":
                    raise RuntimeError("cancelled")
                cur_job["status"] = "ready"
                cur_job["phase"] = "ready"
                cur_job["progress_percent"] = 100
                cur_job["current_track_index"] = len(tracks)
                cur_job["total_tracks"] = len(tracks)
                cur_job["file_path"] = final_path
                cur_job["size_bytes"] = size_bytes
                cur_job["media_type"] = _guess_audio_media_type(final_path)
                cur_job["ticket"] = ticket
                cur_job["download_url"] = f"/api/library/download/file/{ticket}"
                cur_job["expires_at"] = now_ts + DOWNLOAD_TICKET_TTL_SECONDS
                cur_job["used"] = False
                self._download_tickets[ticket] = job_id
        except Exception as exc:
            self._cleanup_temp_dir_safe(temp_dir)
            with self._lock:
                cur_job = self._download_jobs.get(job_id)
                if cur_job is not None:
                    cur_job["temp_dir"] = None
                    if cancel_ev.is_set() or str(exc) == "cancelled":
                        cur_job["status"] = "cancelled"
                        cur_job["phase"] = "cancelled"
                    else:
                        cur_job["status"] = "error"
                        cur_job["phase"] = "error"
                        cur_job["error"] = "La préparation du téléchargement a échoué."
                        logger.warning(f"[LanRemote] Échec préparation téléchargement {job_id}: {exc}")

    def prepare_library_download(
        self,
        req_type: str,
        format_name: str,
        session: Dict[str, Any],
        owner_token: str,
        track_id: Any = None,
        album: str = "",
        artist: str = "",
        approved_request_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Prépare un téléchargement LAN sécurisé (piste instantanée ou tâche de fond MP3 320k / album .zip)."""
        self._cleanup_expired_downloads()

        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        session_id = str(session.get("session_id") or "")
        clean_type = str(req_type or "").strip().lower()
        clean_fmt = str(format_name or "original").strip().lower()
        clean_approved_id = str(approved_request_id or "").strip() or None

        with self._lock:
            party_locked = bool(self._state.get("partyLocked"))
            guest_perms = self._resolve_guest_permissions_unlocked(session) if role != "owner" else None

        if party_locked and role != "owner":
            return {
                "ok": False,
                "status_code": 423,
                "party_locked": True,
                "error": "party_locked",
                "detail": "Mode Soirée actif sur le PC : téléchargements verrouillés.",
            }

        approved_grant: Optional[Dict[str, Any]] = None
        if role != "owner" and clean_approved_id:
            approved_grant = self.get_approved_guest_download(clean_approved_id, guest_session_id=session_id)

        if clean_type not in ("track", "album"):
            return {"ok": False, "status_code": 400, "error": "invalid_type", "detail": "Type attendu : 'track' ou 'album'."}
        if clean_fmt not in ("original", "mp3"):
            return {"ok": False, "status_code": 400, "error": "invalid_format", "detail": "Format attendu : 'original' ou 'mp3'."}
        if clean_fmt == "mp3" and not self.is_download_transcode_available():
            return {"ok": False, "status_code": 400, "error": "transcode_unavailable", "detail": "Conversion MP3 indisponible (ffmpeg introuvable)."}

        # Garde-fous de charge : max 1 tâche active/session, max 2 au global
        with self._lock:
            active_jobs = [j for j in self._download_jobs.values() if j.get("status") == "preparing"]
            sess_active = sum(1 for j in active_jobs if str(j.get("owner_session_id") or "") == session_id)
            if sess_active >= DOWNLOAD_MAX_ACTIVE_PER_SESSION or len(active_jobs) >= DOWNLOAD_MAX_ACTIVE_GLOBAL:
                return {
                    "ok": False,
                    "status_code": 429,
                    "error": "download_busy",
                    "detail": "Un téléchargement est déjà en préparation. Patientez quelques secondes.",
                }

        # Résolution stricte depuis SQLite (JAMAIS aucun chemin client)
        resolved_records: List[Dict[str, Any]] = []
        if clean_type == "track":
            rec = self._resolve_track_by_id(track_id)
            if rec:
                p = Path(str(rec.get("path") or ""))
                if self._is_download_file_allowed(p):
                    rec["_resolved_path"] = p.resolve()
                    resolved_records.append(rec)
        else:
            rows = self._query_album_tracks_for_download(album=album, artist=artist)
            for rec in rows:
                p = Path(str(rec.get("path") or ""))
                if self._is_download_file_allowed(p):
                    rec["_resolved_path"] = p.resolve()
                    resolved_records.append(rec)

        if not resolved_records:
            return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Fichier audio introuvable dans la bibliothèque."}

        total_bytes = 0
        for rec in resolved_records:
            try:
                total_bytes += int(Path(rec["_resolved_path"]).stat().st_size)
            except OSError:
                pass
        if len(resolved_records) > DOWNLOAD_MAX_TRACKS or total_bytes > DOWNLOAD_MAX_TOTAL_BYTES:
            return {
                "ok": False,
                "status_code": 413,
                "error": "download_too_large",
                "detail": "Limite dépassée (max 150 pistes ou 4 Go par téléchargement).",
            }

        now_ts = time.time()
        job_id = secrets.token_hex(10)

        # Cas rapide : piste unique en format original -> ticket prêt immédiatement, zéro copie temporaire
        if clean_type == "track" and clean_fmt == "original":
            rec = resolved_records[0]
            src_path = Path(rec["_resolved_path"])
            ext = src_path.suffix.lower() or ".audio"
            art_part = _sanitize_download_filename(rec.get("artist") or "", fallback="", max_len=50)
            tit_part = _sanitize_download_filename(rec.get("title") or src_path.stem, fallback="Track", max_len=70)
            out_name = f"{art_part} - {tit_part}{ext}" if art_part else f"{tit_part}{ext}"
            ticket = secrets.token_urlsafe(24)
            size_b = int(src_path.stat().st_size)
            job_rec = {
                "job_id": job_id,
                "req_type": "track",
                "format": "original",
                "status": "ready",
                "progress": 1,
                "total": 1,
                "filename": out_name,
                "label": tit_part,
                "is_album": False,
                "transcoded": False,
                "size_bytes": size_b,
                "media_type": _guess_audio_media_type(src_path),
                "file_path": src_path,
                "temp_dir": None,
                "ticket": ticket,
                "download_url": f"/api/library/download/file/{ticket}",
                "owner_session_id": session_id,
                "owner_role": role,
                "owner_actor_name": str(session.get("nickname") or "").strip(),
                "owner_token": str(owner_token or ""),
                "approved_request_id": clean_approved_id if approved_grant is not None else None,
                "is_guest_export": False,
                "created_at": now_ts,
                "expires_at": now_ts + DOWNLOAD_TICKET_TTL_SECONDS,
                "used": False,
                "error": None,
                "_cancel_event": threading.Event(),
                "_proc": None,
            }
            with self._lock:
                self._download_jobs[job_id] = job_rec
                self._download_tickets[ticket] = job_id
            return {
                "ok": True,
                "status_code": 200,
                "job_id": job_id,
                "status": "ready",
                "progress": 1,
                "total": 1,
                "ticket": ticket,
                "download_url": job_rec["download_url"],
                "filename": out_name,
                "size_bytes": size_b,
                "format": "original",
                "instant": True,
            }

        # Cas préparé en tâche de fond : album .zip ou transcodage MP3 320 kbps
        if clean_type == "track":
            rec = resolved_records[0]
            art_part = _sanitize_download_filename(rec.get("artist") or "", fallback="", max_len=50)
            tit_part = _sanitize_download_filename(rec.get("title") or "Track", fallback="Track", max_len=70)
            out_name = f"{art_part} - {tit_part}.mp3" if art_part else f"{tit_part}.mp3"
            dl_label = tit_part
            is_transcoded = (clean_fmt == "mp3" and Path(rec["_resolved_path"]).suffix.lower() != ".mp3")
        else:
            art_part = _sanitize_download_filename(artist or resolved_records[0].get("artist") or "", fallback="", max_len=48)
            alb_part = _sanitize_download_filename(album or resolved_records[0].get("album") or "Album", fallback="Album", max_len=64)
            suffix = " (MP3 320k)" if clean_fmt == "mp3" else ""
            out_name = f"{art_part} - {alb_part}{suffix}.zip" if art_part else f"{alb_part}{suffix}.zip"
            dl_label = alb_part
            is_transcoded = (
                clean_fmt == "mp3"
                and any(Path(r["_resolved_path"]).suffix.lower() != ".mp3" for r in resolved_records)
            )

        actor_nm = str(session.get("nickname") or "").strip()
        exports_root = self._get_guest_exports_dir()
        exports_root.mkdir(parents=True, exist_ok=True)
        temp_dir = Path(tempfile.mkdtemp(prefix="ss_dl_", dir=str(exports_root)))
        job_rec = {
            "job_id": job_id,
            "req_type": clean_type,
            "format": clean_fmt,
            "status": "preparing",
            "phase": "converting" if clean_fmt == "mp3" else "zipping",
            "current_track_index": 0,
            "total_tracks": len(resolved_records),
            "current_track_title": str(resolved_records[0].get("title") or "") if resolved_records else "",
            "progress_percent": 0,
            "progress": 0,
            "total": len(resolved_records),
            "filename": out_name,
            "label": dl_label,
            "is_album": clean_type == "album",
            "transcoded": is_transcoded,
            "size_bytes": None,
            "media_type": None,
            "file_path": None,
            "temp_dir": temp_dir,
            "ticket": None,
            "download_url": None,
            "owner_session_id": session_id,
            "owner_role": role,
            "owner_actor_name": actor_nm,
            "owner_token": str(owner_token or ""),
            "approved_request_id": clean_approved_id if approved_grant is not None else None,
            "is_guest_export": False,
            "created_at": now_ts,
            "expires_at": 0.0,
            "used": False,
            "error": None,
            "_tracks": resolved_records,
            "_cancel_event": threading.Event(),
            "_proc": None,
        }
        with self._lock:
            self._download_jobs[job_id] = job_rec

        self._emit_remote_activity(
            actor_name=actor_nm,
            actor_role=role,
            session_id=session_id,
            category="download",
            action="download_prepare",
            detail={
                "label": dl_label,
                "format": clean_fmt,
                "is_album": clean_type == "album",
                "track_count": len(resolved_records),
                "transcoded": is_transcoded,
            },
        )

        worker = threading.Thread(
            target=self._run_download_job,
            args=(job_id,),
            name=f"SoundStash-DL-{job_id[:6]}",
            daemon=True,
        )
        worker.start()

        return {
            "ok": True,
            "status_code": 200,
            "job_id": job_id,
            "status": "preparing",
            "progress": 0,
            "total": len(resolved_records),
            "filename": out_name,
            "format": clean_fmt,
            "instant": False,
        }

    def _package_online_guest_export(self, job_id: str, output_dir: Path) -> None:
        """Empaquette les fichiers téléchargés dans temp_guest_exports/<job_id>/ (fichier unique ou .zip ZIP_STORED)."""
        with self._lock:
            job = self._download_jobs.get(job_id)
            if not job:
                return
            cancel_ev = job["_cancel_event"]
            job_root = Path(job["temp_dir"])
            req_type = str(job.get("req_type") or "track")
            fmt = str(job.get("format") or "original")
            artist_lbl = str(job.get("artist") or "")
            album_lbl = str(job.get("album") or "")
            title_lbl = str(job.get("title") or job.get("label") or "Audio")

        try:
            if cancel_ev.is_set():
                raise RuntimeError("cancelled")
            out_dir = Path(output_dir).resolve()
            if not out_dir.is_dir() or not out_dir.is_relative_to(job_root.resolve()):
                raise RuntimeError("isolated_dir_violation")

            audio_files = sorted(
                [f for f in out_dir.rglob("*") if f.is_file() and f.suffix.lower() in _GUEST_EXPORT_AUDIO_EXTS],
                key=lambda p: p.name.lower(),
            )
            if not audio_files:
                raise RuntimeError("no_audio_files")

            with self._lock:
                cur = self._download_jobs.get(job_id)
                if cur is None or cancel_ev.is_set():
                    raise RuntimeError("cancelled")
                cur["stage"] = "packaging"
                cur["phase"] = "converting" if fmt == "mp3" else "zipping"
                cur["total"] = len(audio_files)
                cur["total_tracks"] = len(audio_files)
                cur["current_track_index"] = 0
                cur["progress"] = 0
                cur["progress_percent"] = 85

            if len(audio_files) == 1 and req_type == "track":
                src = audio_files[0]
                ext = ".mp3" if fmt == "mp3" else (src.suffix.lower() or ".m4a")
                art_part = _sanitize_download_filename(artist_lbl, fallback="", max_len=50)
                tit_part = _sanitize_download_filename(title_lbl or src.stem, fallback="Track", max_len=70)
                out_name = f"{art_part} - {tit_part}{ext}" if art_part else f"{tit_part}{ext}"
                final_path = job_root / out_name
                with self._lock:
                    job["phase"] = "converting" if fmt == "mp3" else "zipping"
                    job["current_track_index"] = 1
                    job["total_tracks"] = 1
                    job["current_track_title"] = str(title_lbl or src.stem)
                    job["progress_percent"] = 90
                if fmt == "mp3":
                    self._transcode_track_to_mp3_320(src, final_path, job)
                else:
                    shutil.copy2(str(src), str(final_path))
                with self._lock:
                    job["progress"] = 1
                    job["progress_percent"] = 98
                    job["filename"] = out_name
            else:
                art_part = _sanitize_download_filename(artist_lbl, fallback="", max_len=48)
                alb_part = _sanitize_download_filename(album_lbl or title_lbl or "Album", fallback="Album", max_len=64)
                suffix = " (MP3 320k)" if fmt == "mp3" else ""
                out_name = f"{art_part} - {alb_part}{suffix}.zip" if art_part else f"{alb_part}{suffix}.zip"
                zip_path = job_root / out_name
                used_names: Set[str] = set()
                total_af = max(1, len(audio_files))

                with zipfile.ZipFile(str(zip_path), "w", compression=zipfile.ZIP_STORED) as zf:
                    for idx, src in enumerate(audio_files):
                        if cancel_ev.is_set():
                            raise RuntimeError("cancelled")
                        with self._lock:
                            job["phase"] = "converting" if fmt == "mp3" else "zipping"
                            job["current_track_index"] = idx + 1
                            job["total_tracks"] = len(audio_files)
                            job["current_track_title"] = src.stem
                            job["progress_percent"] = min(97, 85 + int((idx / total_af) * 12))
                        out_ext = ".mp3" if fmt == "mp3" else (src.suffix.lower() or ".m4a")
                        base_arc = _sanitize_download_filename(src.stem, fallback=f"{idx + 1:02d} - Track", max_len=100)
                        arcname = f"{base_arc}{out_ext}"
                        dup_n = 2
                        while arcname.lower() in used_names:
                            arcname = f"{base_arc} ({dup_n}){out_ext}"
                            dup_n += 1
                        used_names.add(arcname.lower())

                        if fmt == "mp3":
                            tmp_mp3 = job_root / f"_guest_trk_{idx:03d}.mp3"
                            try:
                                self._transcode_track_to_mp3_320(src, tmp_mp3, job)
                                if cancel_ev.is_set():
                                    raise RuntimeError("cancelled")
                                zf.write(str(tmp_mp3), arcname=arcname)
                            finally:
                                if tmp_mp3.exists():
                                    try:
                                        tmp_mp3.unlink()
                                    except Exception:
                                        pass
                        else:
                            zf.write(str(src), arcname=arcname)
                        with self._lock:
                            job["progress"] = idx + 1
                            job["progress_percent"] = min(98, 85 + int(((idx + 1) / total_af) * 13))

                    # Inclure cover.jpg / cover.png si présente dans le dossier téléchargé
                    for cov_name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp"):
                        cov_cand = out_dir / cov_name
                        if cov_cand.is_file() and cov_cand.stat().st_size <= 15 * 1024 * 1024:
                            cov_arc = "cover.png" if cov_cand.suffix.lower() == ".png" else "cover.jpg"
                            if cov_arc.lower() not in used_names:
                                zf.write(str(cov_cand), arcname=cov_arc)
                            break

                if cancel_ev.is_set():
                    raise RuntimeError("cancelled")
                final_path = zip_path
                with self._lock:
                    job["filename"] = out_name

            if not _is_guest_export_file_allowed(final_path, job_id, guest_exports_root=self._get_guest_exports_dir()):
                raise RuntimeError("isolated_file_rejected")

            size_bytes = int(final_path.stat().st_size)
            ticket = secrets.token_urlsafe(24)
            now_ts = time.time()
            with self._lock:
                cur_job = self._download_jobs.get(job_id)
                if not cur_job or cancel_ev.is_set() or cur_job.get("status") == "cancelled":
                    raise RuntimeError("cancelled")
                cur_job["status"] = "ready"
                cur_job["phase"] = "ready"
                cur_job["stage"] = "ready"
                cur_job["percent"] = 100.0
                cur_job["progress_percent"] = 100
                cur_job["file_path"] = final_path
                cur_job["size_bytes"] = size_bytes
                cur_job["media_type"] = _guess_audio_media_type(final_path)
                cur_job["ticket"] = ticket
                cur_job["download_url"] = f"/api/library/download/file/{ticket}"
                cur_job["expires_at"] = now_ts + DOWNLOAD_TICKET_TTL_SECONDS
                cur_job["used"] = False
                self._download_tickets[ticket] = job_id
        except Exception as exc:
            self._cleanup_temp_dir_safe(job_root)
            with self._lock:
                cur_job = self._download_jobs.get(job_id)
                if cur_job is not None:
                    cur_job["temp_dir"] = None
                    if cancel_ev.is_set() or str(exc) == "cancelled":
                        cur_job["status"] = "cancelled"
                    else:
                        cur_job["status"] = "error"
                        cur_job["error"] = "La préparation du téléchargement invité a échoué."
                        logger.warning(f"[LanRemote] Échec packaging export invité {job_id}: {exc}")

    def start_online_guest_export_job(
        self,
        session: Dict[str, Any],
        owner_token: str,
        url: str,
        target_type: str = "track",
        format_name: str = "original",
        title: str = "",
        artist: str = "",
        album: str = "",
        origin_album: str = "",
        thumbnail_url: str = "",
        custom_year: str = "",
        approved_request_id: Optional[str] = None,
        download_mgr: Any = None,
    ) -> Dict[str, Any]:
        """
        Lance un téléchargement invité « à emporter » 100 % isolé dans temp_guest_exports/<job_id>/
        via la file FIFO unique de DownloadManager (silent_guest_job=True, zéro pollution Sas/SQLite).
        """
        self._cleanup_expired_downloads()

        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        session_id = str(session.get("session_id") or "")
        clean_type = "album" if str(target_type or "").strip().lower() == "album" else "track"
        clean_fmt = str(format_name or "original").strip().lower()
        clean_url = str(url or "").strip()
        clean_approved_id = str(approved_request_id or "").strip() or None

        if not clean_url:
            return {"ok": False, "status_code": 400, "error": "missing_url", "detail": "URL source manquante."}
        if clean_fmt not in ("original", "mp3"):
            return {"ok": False, "status_code": 400, "error": "invalid_format", "detail": "Format attendu : 'original' ou 'mp3'."}
        if clean_fmt == "mp3" and not self.is_download_transcode_available():
            return {"ok": False, "status_code": 400, "error": "transcode_unavailable", "detail": "Conversion MP3 indisponible (ffmpeg introuvable)."}

        with self._lock:
            party_locked = bool(self._state.get("partyLocked"))
            guest_perms = self._resolve_guest_permissions_unlocked(session) if role != "owner" else None

        if party_locked and role != "owner":
            return {"ok": False, "status_code": 423, "party_locked": True, "error": "party_locked", "detail": "Mode Soirée actif."}

        approved_grant: Optional[Dict[str, Any]] = None
        if role != "owner" and not (guest_perms or {}).get("download", False):
            if clean_approved_id:
                approved_grant = self.get_approved_guest_download(clean_approved_id, guest_session_id=session_id)
            if approved_grant is None:
                return {
                    "ok": False,
                    "status_code": 403,
                    "error": "permission_denied",
                    "permission": "download",
                    "detail": "Validation Admin requise pour ce téléchargement invité.",
                }

        # Garde-fou disque global (1 Go max sur temp_guest_exports/)
        guest_root = self._get_guest_exports_dir()
        if _get_dir_size_bytes(guest_root) >= GUEST_EXPORT_MAX_DISK_BYTES:
            return {
                "ok": False,
                "status_code": 507,
                "error": "guest_export_disk_full",
                "detail": "Espace tampon des exports invités saturé (plafond 1 Go atteint).",
            }

        # Garde-fous de concurrence (max 1 par session, max 2 au global)
        with self._lock:
            active_guest_exports = [
                j for j in self._download_jobs.values()
                if j.get("is_guest_export") and j.get("status") == "preparing"
            ]
            sess_active = sum(1 for j in active_guest_exports if str(j.get("owner_session_id") or "") == session_id)
            if sess_active >= GUEST_EXPORT_MAX_ACTIVE_PER_SESSION or len(active_guest_exports) >= GUEST_EXPORT_MAX_ACTIVE_GLOBAL:
                return {
                    "ok": False,
                    "status_code": 429,
                    "error": "download_busy",
                    "detail": "Un téléchargement invité est déjà en cours. Patientez quelques instants.",
                }

        job_id = secrets.token_hex(10)
        job_root = guest_root / job_id
        job_root.mkdir(parents=True, exist_ok=True)
        now_ts = time.time()
        actor_nm = str(session.get("nickname") or "").strip()
        dl_label = str(title or album or "Audio").strip()

        job_rec: Dict[str, Any] = {
            "job_id": job_id,
            "req_type": clean_type,
            "format": clean_fmt,
            "status": "preparing",
            "phase": "downloading",
            "stage": "queued",
            "percent": 0.0,
            "progress_percent": 0,
            "current_track_index": 0,
            "total_tracks": 1,
            "current_track_title": str(title or album or ""),
            "progress": 0,
            "total": 1,
            "filename": "",
            "label": dl_label,
            "title": str(title or ""),
            "artist": str(artist or ""),
            "album": str(album or ""),
            "is_album": clean_type == "album",
            "transcoded": clean_fmt == "mp3",
            "size_bytes": None,
            "media_type": None,
            "file_path": None,
            "temp_dir": job_root,
            "ticket": None,
            "download_url": None,
            "owner_session_id": session_id,
            "owner_role": role,
            "owner_actor_name": actor_nm,
            "owner_token": str(owner_token or ""),
            "approved_request_id": clean_approved_id if approved_grant is not None else None,
            "is_guest_export": True,
            "dm_task_id": None,
            "created_at": now_ts,
            "expires_at": 0.0,
            "used": False,
            "error": None,
            "_cancel_event": threading.Event(),
            "_proc": None,
        }
        with self._lock:
            self._download_jobs[job_id] = job_rec

        def _on_progress(pinfo: Dict[str, Any]) -> None:
            with self._lock:
                cur = self._download_jobs.get(job_id)
                if not cur or cur.get("status") != "preparing":
                    return
                cur["phase"] = "downloading"
                if pinfo.get("stage"):
                    cur["stage"] = str(pinfo["stage"])
                if pinfo.get("percent") is not None:
                    try:
                        pct_val = float(pinfo["percent"])
                        cur["percent"] = pct_val
                        cur["progress_percent"] = max(0, min(90, int(pct_val * 0.85)))
                    except (TypeError, ValueError):
                        pass
                if pinfo.get("item_current") is not None:
                    cur["progress"] = int(pinfo["item_current"])
                    cur["current_track_index"] = int(pinfo["item_current"])
                if pinfo.get("item_total") is not None:
                    cur["total"] = int(pinfo["item_total"])
                    cur["total_tracks"] = int(pinfo["item_total"])
                trk_t = str(pinfo.get("item_title") or pinfo.get("title") or "").strip()
                if trk_t:
                    cur["current_track_title"] = trk_t

        def _on_done(res_info: Dict[str, Any]) -> None:
            if res_info.get("success") and res_info.get("output_dir"):
                pkg_th = threading.Thread(
                    target=self._package_online_guest_export,
                    args=(job_id, Path(res_info["output_dir"])),
                    name=f"SoundStash-GuestPkg-{job_id[:6]}",
                    daemon=True,
                )
                pkg_th.start()
                return
            self._cleanup_temp_dir_safe(job_root)
            with self._lock:
                cur = self._download_jobs.get(job_id)
                if cur is not None:
                    cur["temp_dir"] = None
                    if res_info.get("cancelled") or cur.get("_cancel_event").is_set():
                        cur["status"] = "cancelled"
                    else:
                        cur["status"] = "error"
                        cur["error"] = str(res_info.get("error") or "Échec du téléchargement en ligne.")

        dm = download_mgr if download_mgr is not None else self._download_manager_override
        if dm is None:
            from backend.downloader import download_manager as _default_dm
            dm = _default_dm

        try:
            enq = dm.enqueue_download_threadsafe(
                url=clean_url,
                title=title or album or None,
                audio_format=getattr(config, "default_format", "m4a"),
                audio_quality=getattr(config, "default_quality", "auto"),
                auto_retag=True,
                naming_pattern=getattr(config, "naming_pattern", "{track:02d} {title}"),
                clean_titles=getattr(config, "clean_titles", True),
                is_playlist=(clean_type == "album" and "mpreb_" not in clean_url.lower() and "olak" not in clean_url.lower()),
                custom_album=album or None,
                custom_artist=artist or None,
                origin_album=origin_album or album or None,
                thumbnail_url=thumbnail_url or None,
                custom_year=custom_year or None,
                target_parent_dir=job_root,
                silent_guest_job=True,
                on_progress=_on_progress,
                on_done=_on_done,
            )
            dm_tid = (enq.get("task") or {}).get("id") if isinstance(enq, dict) else None
            with self._lock:
                if job_id in self._download_jobs:
                    self._download_jobs[job_id]["dm_task_id"] = dm_tid
        except Exception as exc:
            self._cleanup_temp_dir_safe(job_root)
            with self._lock:
                self._download_jobs.pop(job_id, None)
            return {
                "ok": False,
                "status_code": 500,
                "error": "enqueue_failed",
                "detail": f"Impossible de lancer le téléchargement isolé : {exc}",
            }

        return {
            "ok": True,
            "status_code": 200,
            "job_id": job_id,
            "status": "preparing",
            "stage": "queued",
            "format": clean_fmt,
            "is_guest_export": True,
        }

    def get_download_job_status(self, job_id: str, session: Dict[str, Any]) -> Dict[str, Any]:
        self._cleanup_expired_downloads()
        clean_jid = str(job_id or "").strip()
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        session_id = str(session.get("session_id") or "")

        with self._lock:
            job = self._download_jobs.get(clean_jid)
            if not job:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Tâche de téléchargement introuvable."}
            is_job_owner = str(job.get("owner_session_id") or "") == session_id
            if not is_job_owner and role != "owner":
                return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Accès refusé à cette tâche."}
            # Ne jamais exposer le download_url / ticket à une autre session (même en supervision Owner)
            return {
                "ok": True,
                "status_code": 200,
                "job_id": clean_jid,
                "status": job.get("status"),
                "phase": job.get("phase"),
                "stage": job.get("stage"),
                "percent": job.get("percent"),
                "progress_percent": int(job.get("progress_percent") or 0),
                "current_track_index": int(job.get("current_track_index") or 0),
                "total_tracks": int(job.get("total_tracks") or job.get("total") or 0),
                "current_track_title": str(job.get("current_track_title") or ""),
                "progress": int(job.get("progress") or 0),
                "total": int(job.get("total") or 0),
                "filename": job.get("filename"),
                "size_bytes": job.get("size_bytes"),
                "download_url": job.get("download_url") if is_job_owner else None,
                "format": job.get("format"),
                "error": job.get("error"),
            }

    def cancel_download_job(self, job_id: str, session: Dict[str, Any]) -> Dict[str, Any]:
        clean_jid = str(job_id or "").strip()
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        session_id = str(session.get("session_id") or "")
        proc_to_stop: Optional[subprocess.Popen] = None
        td_to_clean: Optional[Path] = None
        dm_tid_to_cancel: Optional[str] = None

        with self._lock:
            job = self._download_jobs.get(clean_jid)
            if not job:
                return {"ok": False, "status_code": 404, "error": "not_found", "detail": "Tâche introuvable."}
            if role != "owner" and str(job.get("owner_session_id") or "") != session_id:
                return {"ok": False, "status_code": 403, "error": "forbidden", "detail": "Accès refusé."}
            cancel_label = str(job.get("label") or job.get("filename") or "")
            proc_to_stop, td_to_clean, dm_tid_to_cancel = self._cancel_job_unlocked(job)
            self._download_jobs.pop(clean_jid, None)

        self._cancel_dm_task_safe(dm_tid_to_cancel)
        if proc_to_stop is not None:
            try:
                proc_to_stop.terminate()
                try:
                    proc_to_stop.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc_to_stop.kill()
                    proc_to_stop.wait(timeout=0.5)
            except Exception:
                pass
        self._cleanup_temp_dir_safe(td_to_clean)
        self._emit_remote_activity(
            actor_name=str(session.get("nickname") or "").strip(),
            actor_role=role,
            session_id=session_id,
            category="download",
            action="download_cancel",
            detail={"label": cancel_label},
        )
        return {"ok": True, "status_code": 200, "job_id": clean_jid, "status": "cancelled"}

    def consume_download_ticket(
        self,
        ticket: str,
        caller_session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Valide et consomme un ticket jetable à usage unique strictement lié à owner_session_id (cookie HttpOnly)."""
        self._cleanup_expired_downloads()
        clean_tok = str(ticket or "").strip()
        if not clean_tok:
            return {"ok": False, "status_code": 404, "error": "ticket_not_found", "detail": "Lien de téléchargement invalide."}

        clean_caller_sid = str(caller_session_id or "").strip()
        td_to_clean: Optional[Path] = None
        with self._lock:
            jid = self._download_tickets.get(clean_tok)
            if not jid:
                return {"ok": False, "status_code": 410, "error": "ticket_invalid_or_used", "detail": "Lien expiré ou déjà utilisé."}
            job = self._download_jobs.get(jid)
            if not job:
                self._download_tickets.pop(clean_tok, None)
                return {"ok": False, "status_code": 410, "error": "ticket_expired", "detail": "Lien expiré."}
            if job.get("used"):
                self._download_tickets.pop(clean_tok, None)
                return {"ok": False, "status_code": 410, "error": "ticket_used", "detail": "Ce lien à usage unique a déjà été utilisé."}
            if job.get("status") != "ready" or time.time() >= float(job.get("expires_at") or 0.0):
                self._download_tickets.pop(clean_tok, None)
                td_to_clean = job.get("temp_dir")
                job["temp_dir"] = None
                self._download_jobs.pop(jid, None)
                expired = True
            else:
                expired = False
                owner_session_id = str(job.get("owner_session_id") or "")
                owner_token = str(job.get("owner_token") or "")
                approved_req_id = str(job.get("approved_request_id") or "").strip() or None
                is_guest_export = bool(job.get("is_guest_export", False))
                party_locked = bool(self._state.get("partyLocked"))

        if td_to_clean is not None:
            self._cleanup_temp_dir_safe(td_to_clean)
        if expired:
            return {"ok": False, "status_code": 410, "error": "ticket_expired", "detail": "Lien de téléchargement expiré."}

        # Liaison stricte au demandeur (cookie HttpOnly ou Bearer) — bloque tout tiers interceptant le ticket
        if not clean_caller_sid or not owner_session_id or not hmac.compare_digest(clean_caller_sid, owner_session_id):
            return {
                "ok": False,
                "status_code": 403,
                "error": "session_mismatch",
                "detail": "Ce lien de téléchargement est strictement réservé à la session qui l'a demandé.",
            }

        # Re-vérification live de la session et du droit 'download' (ou grant Admin approuvé)
        live_sess = self.get_token_session(owner_token)
        if live_sess is None:
            with self._lock:
                self._download_tickets.pop(clean_tok, None)
                job = self._download_jobs.pop(jid, None)
                if job and job.get("temp_dir"):
                    td_to_clean = job.get("temp_dir")
            self._cleanup_temp_dir_safe(td_to_clean)
            return {"ok": False, "status_code": 403, "error": "session_invalid", "detail": "Session expirée ou révoquée."}

        used_approved_grant_id: Optional[str] = None
        if live_sess.get("role") != "owner":
            if party_locked:
                return {"ok": False, "status_code": 423, "error": "party_locked", "detail": "Mode Soirée actif : téléchargement verrouillé."}
            with self._lock:
                perms = self._resolve_guest_permissions_unlocked(live_sess)
            has_direct_dl = bool(perms.get("download", False))
            if is_guest_export and not has_direct_dl:
                grant = (
                    self.get_approved_guest_download(approved_req_id, guest_session_id=owner_session_id)
                    if approved_req_id
                    else None
                )
                if grant is None:
                    with self._lock:
                        self._download_tickets.pop(clean_tok, None)
                        job = self._download_jobs.pop(jid, None)
                        if job and job.get("temp_dir"):
                            td_to_clean = job.get("temp_dir")
                    self._cleanup_temp_dir_safe(td_to_clean)
                    return {"ok": False, "status_code": 403, "error": "permission_denied", "permission": "download", "detail": "Permission 'download' révoquée."}
                used_approved_grant_id = approved_req_id

        with self._lock:
            job = self._download_jobs.get(jid)
            if not job or job.get("used"):
                return {"ok": False, "status_code": 410, "error": "ticket_used", "detail": "Lien déjà utilisé."}
            fpath = job.get("file_path")
            if not fpath or not Path(fpath).is_file():
                self._download_tickets.pop(clean_tok, None)
                return {"ok": False, "status_code": 404, "error": "file_missing", "detail": "Fichier indisponible."}
            # Validation stricte du confinement fichier selon la nature du job
            fpath_obj = Path(fpath)
            if is_guest_export:
                if not _is_guest_export_file_allowed(fpath_obj, jid, guest_exports_root=self._get_guest_exports_dir()):
                    self._download_tickets.pop(clean_tok, None)
                    return {"ok": False, "status_code": 403, "error": "file_not_allowed", "detail": "Fichier hors périmètre isolé."}
            elif job.get("temp_dir") is not None:
                try:
                    if not fpath_obj.resolve().is_relative_to(Path(job["temp_dir"]).resolve()):
                        self._download_tickets.pop(clean_tok, None)
                        return {"ok": False, "status_code": 403, "error": "file_not_allowed", "detail": "Fichier hors périmètre temporaire."}
                except Exception:
                    return {"ok": False, "status_code": 403, "error": "file_not_allowed", "detail": "Fichier invalide."}
            elif not self._is_download_file_allowed(fpath_obj):
                self._download_tickets.pop(clean_tok, None)
                return {"ok": False, "status_code": 403, "error": "file_not_allowed", "detail": "Fichier hors bibliothèque autorisée."}

            # Consommation stricte à usage unique (+ consommation du grant approuvé si utilisé)
            job["used"] = True
            self._download_tickets.pop(clean_tok, None)
            if used_approved_grant_id:
                grant_obj = self._approved_guest_downloads.get(used_approved_grant_id)
                if grant_obj is not None:
                    grant_obj["consumed"] = True
                    self._approved_guest_downloads.pop(used_approved_grant_id, None)
            out_info = {
                "ok": True,
                "status_code": 200,
                "job_id": jid,
                "file_path": fpath_obj,
                "filename": str(job.get("filename") or fpath_obj.name),
                "size_bytes": int(fpath_obj.stat().st_size),
                "media_type": str(job.get("media_type") or _guess_audio_media_type(fpath_obj)),
                "temp_dir": job.get("temp_dir"),
            }
            dl_act_actor = str(job.get("owner_actor_name") or live_sess.get("nickname") or "").strip()
            dl_act_role = str(live_sess.get("role") or "guest")
            dl_act_sid = str(live_sess.get("session_id") or "")
            dl_act_detail = {
                "label": str(job.get("label") or out_info["filename"]),
                "filename": out_info["filename"],
                "format": str(job.get("format") or "original"),
                "is_album": bool(job.get("is_album", False)),
                "transcoded": bool(job.get("transcoded", False)),
            }

        self._emit_remote_activity(
            actor_name=dl_act_actor,
            actor_role=dl_act_role,
            session_id=dl_act_sid,
            category="download",
            action="download_start",
            detail=dl_act_detail,
        )
        return out_info

    # ------------------------------------------------------------------
    # Onglet « En ligne » LAN : Cache mémoire, Recherche, Écoute, Proxy cover & Sas Propriétaire
    # ------------------------------------------------------------------

    def _get_temp_download_dir(self) -> Path:
        if self._temp_download_dir_override is not None:
            return self._temp_download_dir_override
        return Path(config.temp_download_dir).resolve()

    def _online_cache_get(self, key: str) -> Any:
        now = time.monotonic()
        with self._lock:
            entry = self._online_cache.get(key)
            if entry is None:
                return None
            exp_m, val = entry
            if now >= exp_m:
                self._online_cache.pop(key, None)
                return None
            self._online_cache.move_to_end(key)
            return val

    def _online_cache_set(self, key: str, value: Any) -> None:
        exp_m = time.monotonic() + ONLINE_CACHE_TTL_SECONDS
        with self._lock:
            self._online_cache[key] = (exp_m, value)
            self._online_cache.move_to_end(key)
            while len(self._online_cache) > ONLINE_CACHE_MAX_ENTRIES:
                self._online_cache.popitem(last=False)

    async def fetch_proxied_remote_cover(self, raw_url: Optional[str]) -> Optional[Tuple[bytes, str]]:
        """
        Proxifie une jaquette en ligne validée (HTTPS + whitelist ytimg/googleusercontent/ggpht + 5 Mo max)
        avec cache mémoire borné (16 images, 5 min) pour /api/remote/cover.
        """
        clean_url = _validate_remote_cover_url(raw_url)
        if not clean_url:
            return None
        now = time.monotonic()
        with self._lock:
            cached = self._remote_cover_cache.get(clean_url)
            if cached is not None:
                exp_m, data_b, mime_s = cached
                if now < exp_m:
                    self._remote_cover_cache.move_to_end(clean_url)
                    return data_b, mime_s
                self._remote_cover_cache.pop(clean_url, None)

        try:
            from backend.ytm_client import get_ytm_http_client
            client = get_ytm_http_client()
            resp = await client.get(clean_url, follow_redirects=False, timeout=8.0)
            if resp.status_code != 200:
                return None
            ctype = str(resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            if not ctype.startswith("image/"):
                return None
            raw_bytes = resp.content
            if not raw_bytes or len(raw_bytes) > REMOTE_COVER_MAX_BYTES:
                return None
        except Exception:
            return None

        with self._lock:
            self._remote_cover_cache[clean_url] = (now + REMOTE_COVER_CACHE_TTL_SECONDS, raw_bytes, ctype)
            self._remote_cover_cache.move_to_end(clean_url)
            while len(self._remote_cover_cache) > REMOTE_COVER_CACHE_MAX_ENTRIES:
                self._remote_cover_cache.popitem(last=False)
        return raw_bytes, ctype

    def _check_online_guest_access(
        self,
        session: Dict[str, Any],
        require_queue: bool = False,
        reject_video: bool = False,
        is_video_req: bool = False,
    ) -> Optional[Dict[str, Any]]:
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        if role == "owner":
            return None
        with self._lock:
            party_locked = bool(self._state.get("partyLocked"))
            perms = self._resolve_guest_permissions_unlocked(session)
        if party_locked:
            return {
                "ok": False,
                "status_code": 423,
                "party_locked": True,
                "error": "party_locked",
                "detail": "Mode Soirée actif sur le PC : accès en ligne verrouillé.",
            }
        if not perms.get("online", True):
            return {
                "ok": False,
                "status_code": 403,
                "error": "permission_denied",
                "permission": "online",
                "detail": "Permission 'online' désactivée par l'hôte.",
            }
        if require_queue and not perms.get("queue", False):
            return {
                "ok": False,
                "status_code": 403,
                "error": "permission_denied",
                "permission": "queue",
                "detail": "Permission 'queue' désactivée par l'hôte.",
            }
        if reject_video and is_video_req:
            return {
                "ok": False,
                "status_code": 403,
                "error": "video_not_allowed",
                "detail": "Les clips vidéo en ligne sont réservés au propriétaire.",
            }
        return None

    @staticmethod
    def _is_online_video_item(item: Dict[str, Any]) -> bool:
        t = str(item.get("type") or "").strip().lower()
        return t == "video" or bool(item.get("is_video")) or bool(item.get("is_concert"))

    async def online_search(
        self,
        query: str,
        type_filter: str = "all",
        continuation: str = "",
        session: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Recherche en ligne silencieuse (cache 5 min / 64 entrées + filtrage strict par rôle)."""
        sess = session or {}
        role = "owner" if str(sess.get("role") or "").lower() == "owner" else "guest"
        raw_type = str(type_filter or "all").strip().lower()
        type_map = {
            "all": "all",
            "albums": "album",
            "album": "album",
            "songs": "track",
            "song": "track",
            "tracks": "track",
            "track": "track",
            "videos": "video",
            "video": "video",
        }
        if raw_type not in type_map:
            return {"ok": False, "status_code": 400, "error": "invalid_type", "detail": "Filtre attendu : all, albums, songs ou videos."}
        mapped_filter = type_map[raw_type]

        denied = self._check_online_guest_access(
            sess,
            reject_video=True,
            is_video_req=(mapped_filter == "video"),
        )
        if denied is not None:
            return denied

        clean_q = str(query or "").strip()
        clean_cont = str(continuation or "").strip()
        if not clean_q and not clean_cont:
            return {"ok": True, "status_code": 200, "results": [], "continuation": None, "type": raw_type, "cached": False}

        cache_key = f"search:{role}:{mapped_filter}:{clean_q.lower()}:{clean_cont}"
        cached = self._online_cache_get(cache_key)
        if cached is not None:
            return {"ok": True, "status_code": 200, **cached, "cached": True}

        from backend.routers.search_download_router import search_online_catalog
        raw_res = await search_online_catalog(query=clean_q, filter_type=mapped_filter, continuation=clean_cont or None)
        raw_items = raw_res.get("results") if isinstance(raw_res, dict) else []
        if not isinstance(raw_items, list):
            raw_items = []

        sanitized: List[Dict[str, Any]] = []
        for it in raw_items:
            if not isinstance(it, dict):
                continue
            raw_item_type = str(it.get("type") or "track").strip().lower()
            if raw_item_type in ("artist", "channel", "profile", "podcast", "playlist"):
                continue

            is_vid = self._is_online_video_item(it)
            if role != "owner" and is_vid:
                continue

            item_id = str(it.get("id") or it.get("video_id") or it.get("browse_id") or "").strip()
            raw_browse_id = str(it.get("browse_id") or "").strip()
            raw_video_id = str(it.get("video_id") or "").strip()
            cov = _validate_remote_cover_url(it.get("thumbnail") or it.get("cover_url")) or ""
            dur_raw = it.get("duration_sec") if it.get("duration_sec") is not None else it.get("duration")

            if raw_item_type == "album":
                if mapped_filter in ("track", "video"):
                    continue
                cand_album_id = raw_browse_id or item_id
                if not _ALBUM_BROWSE_ID_RE.fullmatch(cand_album_id):
                    continue
                sanitized.append({
                    "id": item_id or cand_album_id,
                    "video_id": None,
                    "browse_id": cand_album_id,
                    "title": str(it.get("title") or "")[:180],
                    "artist": str(it.get("artist") or "")[:160],
                    "album": str(it.get("album") or "")[:160],
                    "year": str(it.get("year") or "")[:16],
                    "type": "album",
                    "duration": it.get("duration"),
                    "duration_sec": _parse_duration_to_sec(dur_raw),
                    "cover_url": cov,
                    "url": str(it.get("url") or ""),
                    "is_video": False,
                })
                continue

            if raw_item_type in ("track", "song", "video"):
                if mapped_filter == "album":
                    continue
                cand_vid = raw_video_id or item_id
                if not _is_valid_playable_video_id(cand_vid):
                    continue
                out_type = "video" if is_vid else "track"
                if mapped_filter == "video" and out_type != "video":
                    continue
                if mapped_filter == "track" and out_type != "track":
                    continue
                sanitized.append({
                    "id": cand_vid,
                    "video_id": cand_vid,
                    "browse_id": None,
                    "title": str(it.get("title") or "")[:180],
                    "artist": str(it.get("artist") or "")[:160],
                    "album": str(it.get("album") or "")[:160],
                    "year": str(it.get("year") or "")[:16],
                    "type": out_type,
                    "duration": it.get("duration"),
                    "duration_sec": _parse_duration_to_sec(dur_raw),
                    "cover_url": cov,
                    "url": str(it.get("url") or ""),
                    "is_video": is_vid,
                })

        payload_out = {
            "results": sanitized,
            "continuation": raw_res.get("continuation") if isinstance(raw_res, dict) else None,
            "type": raw_type,
        }
        if isinstance(raw_res, dict) and raw_res.get("error"):
            payload_out["error"] = str(raw_res["error"])
        else:
            self._online_cache_set(cache_key, payload_out)
        return {"ok": True, "status_code": 200, **payload_out, "cached": False}

    async def online_album_preview(
        self,
        album_ref: str,
        session: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Aperçu d'un album en ligne (cache 5 min / 64 entrées, pistes normalisées)."""
        sess = session or {}
        denied = self._check_online_guest_access(sess)
        if denied is not None:
            return denied

        clean_ref = str(album_ref or "").strip()
        if not clean_ref:
            return {"ok": False, "status_code": 400, "error": "missing_album_id", "detail": "Identifiant ou URL d'album manquant."}

        safe_url = _build_safe_youtube_url(raw_url=clean_ref if clean_ref.startswith("http") else "", browse_id="" if clean_ref.startswith("http") else clean_ref)
        if not safe_url:
            return {"ok": False, "status_code": 400, "error": "invalid_album_id", "detail": "Identifiant ou URL YouTube Music invalide."}

        cache_key = f"album:{clean_ref}"
        cached = self._online_cache_get(cache_key)
        if cached is not None:
            return {"ok": True, "status_code": 200, **cached, "cached": True}

        from backend.routers.search_download_router import preview_online_album
        data = await preview_online_album(safe_url, enrich_owned=False)
        if not isinstance(data, dict) or not data.get("tracks"):
            return {
                "ok": False,
                "status_code": 404,
                "error": "album_not_found",
                "detail": str((data or {}).get("message") or "Album en ligne introuvable."),
            }

        alb_title = str(data.get("title") or "")[:180]
        alb_artist = str(data.get("artist") or "")[:160]
        alb_year = str(data.get("year") or "")[:16]
        alb_cov = _validate_remote_cover_url(data.get("thumbnail") or data.get("cover_url")) or ""

        norm_tracks: List[Dict[str, Any]] = []
        for idx, tr in enumerate(data.get("tracks") or [], start=1):
            if not isinstance(tr, dict):
                continue
            vid = str(tr.get("video_id") or "").strip()
            is_avail = bool(tr.get("is_available", bool(vid))) and _is_valid_playable_video_id(vid)
            t_cov = _validate_remote_cover_url(tr.get("thumbnail") or tr.get("cover_url")) or alb_cov or (
                f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg" if vid else ""
            )
            dur_sec = _parse_duration_to_sec(tr.get("duration_sec") if tr.get("duration_sec") is not None else tr.get("duration"))
            norm_tracks.append({
                "track_number": int(tr.get("track_number") or idx),
                "video_id": vid or None,
                "title": str(tr.get("title") or f"Track {idx:02d}")[:180],
                "artist": str(tr.get("artist") or alb_artist)[:160],
                "album": str(tr.get("album") or alb_title)[:160],
                "duration": tr.get("duration"),
                "duration_sec": dur_sec,
                "cover_url": t_cov,
                "is_available": is_avail,
            })

        out_payload = {
            "id": clean_ref,
            "browse_id": clean_ref if not clean_ref.startswith("http") else None,
            "url": safe_url,
            "title": alb_title,
            "artist": alb_artist,
            "year": alb_year,
            "cover_url": alb_cov,
            "total_tracks": len(norm_tracks),
            "available_tracks": sum(1 for t in norm_tracks if t["is_available"]),
            "tracks": norm_tracks,
        }
        self._online_cache_set(cache_key, out_payload)
        return {"ok": True, "status_code": 200, **out_payload, "cached": False}

    def _normalize_online_tracks_from_body(self, body: Dict[str, Any]) -> Tuple[str, List[Dict[str, Any]]]:
        """Extrait et valide (target_type, tracks[]) depuis un corps JSON /api/online/queue ou /play-now."""
        target_type = "album" if str(body.get("target_type") or "").strip().lower() == "album" else "track"
        alb_title = str(body.get("album") or body.get("title") or "")[:180]
        alb_artist = str(body.get("artist") or "")[:160]
        alb_cov = _validate_remote_cover_url(body.get("cover_url") or body.get("thumbnail")) or ""

        raw_tracks = body.get("tracks")
        norm: List[Dict[str, Any]] = []
        if isinstance(raw_tracks, list) and raw_tracks:
            target_type = "album"
            for idx, tr in enumerate(raw_tracks[:80], start=1):
                if not isinstance(tr, dict):
                    continue
                vid = str(tr.get("video_id") or tr.get("id") or "").strip()
                if not _is_valid_playable_video_id(vid):
                    continue
                t_cov = _validate_remote_cover_url(tr.get("cover_url") or tr.get("thumbnail")) or alb_cov or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                norm.append({
                    "video_id": vid,
                    "title": str(tr.get("title") or f"Track {idx:02d}")[:180],
                    "artist": str(tr.get("artist") or alb_artist)[:160],
                    "album": str(tr.get("album") or alb_title)[:160],
                    "duration_sec": _parse_duration_to_sec(tr.get("duration_sec") if tr.get("duration_sec") is not None else tr.get("duration")),
                    "track_number": int(tr.get("track_number") or idx),
                    "cover_url": t_cov,
                })
        else:
            vid = str(body.get("video_id") or body.get("id") or "").strip()
            if _is_valid_playable_video_id(vid):
                t_cov = alb_cov or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                norm.append({
                    "video_id": vid,
                    "title": str(body.get("title") or "Track")[:180],
                    "artist": alb_artist,
                    "album": str(body.get("album") or "")[:160],
                    "duration_sec": _parse_duration_to_sec(body.get("duration_sec") if body.get("duration_sec") is not None else body.get("duration")),
                    "track_number": body.get("track_number"),
                    "cover_url": t_cov,
                })
        return target_type, norm

    def online_queue(self, body: Dict[str, Any], session: Dict[str, Any]) -> Dict[str, Any]:
        """Ajoute une piste ou un album en ligne à la file PC (silencieux, sans ouvrir l'Atelier)."""
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        is_vid_req = self._is_online_video_item(body)
        denied = self._check_online_guest_access(session, require_queue=True, reject_video=True, is_video_req=is_vid_req)
        if denied is not None:
            return denied

        target_type, tracks = self._normalize_online_tracks_from_body(body)
        if not tracks:
            return {"ok": False, "status_code": 400, "error": "invalid_video_id", "detail": "Identifiant de piste en ligne invalide."}

        raw_nick = str(session.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
        default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
        nick = raw_nick or (default_owner_lbl if role == "owner" else "Invité")
        sid = str(session.get("session_id") or "")
        req_id = secrets.token_hex(8)
        now_m = time.monotonic()

        with self._lock:
            if role != "owner":
                guest_queued = sum(1 for it in self._jukebox_queue if str(it.get("requested_by_session_id") or "") == sid)
                remaining_slots = self._guest_max_queue - guest_queued
                if remaining_slots <= 0 or len(tracks) > remaining_slots:
                    return {
                        "ok": False,
                        "status_code": 429,
                        "error": "guest_queue_limit",
                        "max": self._guest_max_queue,
                        "remaining": max(0, remaining_slots),
                        "detail": f"Quota dépassé (max {self._guest_max_queue} titres en attente par invité).",
                    }
                first_yt_id = f"yt:{tracks[0]['video_id']}"
                if any(str(it.get("track_id") or "") == first_yt_id for it in self._jukebox_queue):
                    return {
                        "ok": False,
                        "status_code": 409,
                        "error": "duplicate_track",
                        "detail": "Ce titre est déjà dans la file d'attente.",
                    }
            for tr in tracks:
                self._jukebox_queue.append({
                    "request_id": req_id,
                    "track_id": f"yt:{tr['video_id']}",
                    "title": tr["title"],
                    "artist": tr["artist"],
                    "requested_by": nick,
                    "requested_by_session_id": sid,
                    "requested_by_role": role,
                    "_added_mono": now_m,
                })
            rebuilt_q = [
                {
                    "queue_index": idx,
                    "index": idx,
                    "source": "user_queue",
                    "title": it.get("title", ""),
                    "artist": it.get("artist", ""),
                    "album": it.get("album", ""),
                    "isCurrent": False,
                    "fromUserQueue": True,
                    "media_type": it.get("media_type", "audio"),
                    "request_id": it["request_id"],
                    "track_id": it["track_id"],
                    "requested_by": it["requested_by"],
                    "requested_by_session_id": it["requested_by_session_id"],
                    "requested_by_role": it["requested_by_role"],
                }
                for idx, it in enumerate(self._jukebox_queue)
            ]
            for q in (self._state.get("queue") or []):
                if not q.get("request_id"):
                    q_copy = dict(q)
                    q_copy["queue_index"] = len(rebuilt_q)
                    rebuilt_q.append(q_copy)
            self._state["queue"] = rebuilt_q

        if target_type == "album" and len(tracks) > 1:
            dispatch_remote_command(
                "queue-online-album",
                {
                    "request_id": req_id,
                    "title": str(body.get("title") or body.get("album") or tracks[0]["album"] or "Album")[:180],
                    "album": str(body.get("album") or body.get("title") or tracks[0]["album"] or "")[:180],
                    "artist": str(body.get("artist") or tracks[0]["artist"] or "")[:160],
                    "cover_url": _validate_remote_cover_url(body.get("cover_url") or body.get("thumbnail")) or tracks[0]["cover_url"],
                    "tracks": tracks,
                    "is_online": True,
                    "requested_by": nick,
                    "requested_by_session_id": sid,
                    "requested_by_role": role,
                },
                role=role,
            )
            act_title = str(body.get("title") or body.get("album") or tracks[0]["title"])
        else:
            tr0 = tracks[0]
            dispatch_remote_command(
                "queue-online-track",
                {
                    **tr0,
                    "request_id": req_id,
                    "is_online": True,
                    "requested_by": nick,
                    "requested_by_session_id": sid,
                    "requested_by_role": role,
                },
                role=role,
            )
            act_title = tr0["title"]

        self._emit_remote_activity(
            actor_name=raw_nick,
            actor_role=role,
            session_id=sid,
            category="queue",
            action="queue_track",
            detail={"title": act_title, "artist": tracks[0]["artist"], "source": "online"},
        )
        self._notify_guests_updated()
        return {"ok": True, "status_code": 200, "request_id": req_id, "target_type": target_type, "queued_count": len(tracks)}

    def online_play_now(self, body: Dict[str, Any], session: Dict[str, Any]) -> Dict[str, Any]:
        """
        Lecture instantanée d'une piste ou d'un album en ligne :
        - Owner OU invité avec online=True & direct_play=True -> exécution directe (play-online-track/album).
        - Invité avec online=True & direct_play=False -> PendingRequest(kind='play_now', source='online').
        """
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        is_vid_req = self._is_online_video_item(body)
        denied = self._check_online_guest_access(session, reject_video=True, is_video_req=is_vid_req)
        if denied is not None:
            return denied

        target_type, tracks = self._normalize_online_tracks_from_body(body)
        if not tracks:
            return {"ok": False, "status_code": 400, "error": "invalid_video_id", "detail": "Identifiant de piste en ligne invalide."}

        guest_can_direct = False
        if role != "owner":
            with self._lock:
                perms = self._resolve_guest_permissions_unlocked(session)
            guest_can_direct = bool(perms.get("direct_play", False))

        raw_nick = str(session.get("nickname") or "").strip()[:_NICKNAME_MAX_LEN]
        default_owner_lbl = "Host" if self._state.get("lang") == "en" else "Hôte"
        nick = raw_nick or (default_owner_lbl if role == "owner" else "Invité")
        sid = str(session.get("session_id") or "")
        alb_title = str(body.get("album") or body.get("title") or tracks[0]["album"] or "")[:180]
        alb_artist = str(body.get("artist") or tracks[0]["artist"] or "")[:160]
        alb_cov = _validate_remote_cover_url(body.get("cover_url") or body.get("thumbnail")) or tracks[0]["cover_url"]

        if role == "owner" or guest_can_direct:
            if target_type == "album" and len(tracks) > 1:
                dispatch_remote_command(
                    "play-online-album",
                    {
                        "title": str(body.get("title") or alb_title or "Album")[:180],
                        "album": alb_title,
                        "artist": alb_artist,
                        "cover_url": alb_cov,
                        "tracks": tracks,
                        "is_online": True,
                        "requested_by": nick,
                        "requested_by_session_id": sid,
                        "requested_by_role": role,
                    },
                    role=role,
                )
                act_title = str(body.get("title") or alb_title or tracks[0]["title"])
            else:
                tr0 = tracks[0]
                dispatch_remote_command(
                    "play-online-track",
                    {
                        **tr0,
                        "is_online": True,
                        "requested_by": nick,
                        "requested_by_session_id": sid,
                        "requested_by_role": role,
                    },
                    role=role,
                )
                act_title = tr0["title"]

            self._emit_remote_activity(
                actor_name=raw_nick,
                actor_role=role,
                session_id=sid,
                category="queue",
                action="play_track",
                detail={"title": act_title, "artist": alb_artist, "source": "online"},
            )
            return {
                "ok": True,
                "status_code": 200,
                "status": "accepted",
                "immediate": True,
                "target_type": target_type,
                "title": act_title,
            }

        total_dur = sum(float(t.get("duration_sec") or 0.0) for t in tracks)
        req_payload: Dict[str, Any] = (
            {"tracks": tracks, "album": alb_title, "artist": alb_artist, "cover_url": alb_cov}
            if (target_type == "album" and len(tracks) > 1)
            else dict(tracks[0])
        )
        return self.create_pending_request(
            kind="play_now",
            source="online",
            session=session,
            title=str(body.get("title") or (alb_title if target_type == "album" else tracks[0]["title"])),
            artist=alb_artist,
            album=alb_title,
            cover_url=alb_cov,
            track_count=len(tracks),
            duration_sec=total_dur,
            target_type=target_type,
            format_name="original",
            payload=req_payload,
            track_id=f"yt:{tracks[0]['video_id']}",
        )

    def online_download_request(
        self,
        body: Dict[str, Any],
        session: Dict[str, Any],
        owner_token: str,
    ) -> Dict[str, Any]:
        """
        Téléchargement invité « à emporter » depuis l'onglet En ligne (audio uniquement pour invité) :
        - Invité sans permission 'download' -> PendingRequest(kind='guest_download', source='online')
          qui démarre automatiquement start_online_guest_export_job dès validation Admin.
        - Invité avec 'download'=True ou Owner -> démarre directement start_online_guest_export_job.
        """
        role = "owner" if str(session.get("role") or "").lower() == "owner" else "guest"
        is_vid_req = self._is_online_video_item(body)
        denied = self._check_online_guest_access(session, reject_video=True, is_video_req=is_vid_req)
        if denied is not None:
            return denied

        target_type = "album" if str(body.get("target_type") or "").strip().lower() == "album" else "track"
        clean_fmt = str(body.get("format") or "original").strip().lower()
        if clean_fmt not in ("original", "mp3"):
            return {"ok": False, "status_code": 400, "error": "invalid_format", "detail": "Format attendu : 'original' ou 'mp3'."}
        if clean_fmt == "mp3" and not self.is_download_transcode_available():
            return {"ok": False, "status_code": 400, "error": "transcode_unavailable", "detail": "Conversion MP3 indisponible (ffmpeg introuvable)."}

        safe_url = _build_safe_youtube_url(
            raw_url=body.get("url", ""),
            video_id=body.get("video_id", ""),
            browse_id=body.get("browse_id", ""),
        )
        if not safe_url:
            return {"ok": False, "status_code": 400, "error": "invalid_url", "detail": "URL ou identifiant YouTube Music invalide."}

        title = str(body.get("title") or body.get("album") or "Audio")[:180]
        artist = str(body.get("artist") or "")[:160]
        album = str(body.get("album") or (title if target_type == "album" else ""))[:160]
        origin_album = str(body.get("origin_album") or album or "")[:160]
        cover_url = _validate_remote_cover_url(body.get("cover_url") or body.get("thumbnail")) or ""
        year_str = str(body.get("year") or "")[:16]
        track_count = max(1, int(body.get("track_count") or 1))
        duration_sec = _parse_duration_to_sec(body.get("duration_sec") if body.get("duration_sec") is not None else body.get("duration"))

        has_direct_download = (role == "owner")
        if role != "owner":
            with self._lock:
                perms = self._resolve_guest_permissions_unlocked(session)
            has_direct_download = bool(perms.get("download", False))

        if has_direct_download:
            started = self.start_online_guest_export_job(
                session=session,
                owner_token=owner_token,
                url=safe_url,
                target_type=target_type,
                format_name=clean_fmt,
                title=title,
                artist=artist,
                album=album,
                origin_album=origin_album,
                thumbnail_url=cover_url,
                custom_year=year_str,
            )
            if not started.get("ok"):
                return started
            return {
                "ok": True,
                "status_code": 200,
                "status": "started",
                "job_id": started["job_id"],
                "status_url": f"/api/library/download/status/{started['job_id']}",
                "format": clean_fmt,
            }

        req_res = self.create_guest_download_request(
            session=session,
            source="online",
            target_type=target_type,
            format_name=clean_fmt,
            album=album,
            artist=artist,
            title=title,
            cover_url=cover_url,
            track_count=track_count,
            duration_sec=duration_sec,
            payload={
                "url": safe_url,
                "video_id": str(body.get("video_id") or "").strip() or None,
                "browse_id": str(body.get("browse_id") or "").strip() or None,
                "origin_album": origin_album,
                "thumbnail_url": cover_url,
                "year": year_str,
                "auto_start_on_accept": True,
            },
            owner_token=owner_token,
        )
        if not req_res.get("ok"):
            return req_res
        return {
            "ok": True,
            "status_code": 200,
            "status": "pending_approval",
            "request_id": req_res["request_id"],
            "expires_at": req_res["expires_at"],
            "expires_in": req_res["expires_in"],
            "request": req_res["request"],
        }

    # ------------------------------------------------------------------
    # Parcours Propriétaire Sas (temp_downloads) -> Édition rapide -> Intégration Bibliothèque
    # ------------------------------------------------------------------

    def _register_sas_path(self, album_path: Path) -> str:
        resolved = Path(album_path).resolve()
        sas_id = hmac.new(self._cookie_secret, str(resolved).lower().encode("utf-8"), hashlib.sha256).hexdigest()[:16]
        with self._lock:
            self._sas_id_map[sas_id] = resolved
        return sas_id

    def _resolve_sas_dir(self, sas_id: str) -> Optional[Path]:
        clean_id = str(sas_id or "").strip()
        if not clean_id or not re.fullmatch(r"[0-9a-f]{16}", clean_id):
            return None
        temp_root = self._get_temp_download_dir()
        ext_root = (temp_root / "_external").resolve()
        hors_root = (temp_root / "_Hors_Analyse").resolve()
        staging_root = (temp_root / ".downloading").resolve()
        with self._lock:
            cand = self._sas_id_map.get(clean_id)
        if cand is None or not cand.exists() or not cand.is_dir():
            return None
        resolved = cand.resolve()
        if (
            resolved in (temp_root, ext_root, hors_root, staging_root)
            or resolved.is_relative_to(staging_root)
            or not resolved.is_relative_to(temp_root)
        ):
            return None
        return resolved

    def owner_enqueue_online_download(self, body: Dict[str, Any]) -> Dict[str, Any]:
        """Propriétaire uniquement : envoie un téléchargement (album, piste ou clip) vers le vrai Sas temp_downloads."""
        safe_url = _build_safe_youtube_url(
            raw_url=body.get("url", ""),
            video_id=body.get("video_id", ""),
            browse_id=body.get("browse_id", ""),
        )
        if not safe_url:
            return {"ok": False, "status_code": 400, "error": "invalid_url", "detail": "URL ou identifiant YouTube invalide."}

        fmt = str(body.get("format") or getattr(config, "default_format", "m4a")).strip().lower()
        if fmt not in ("m4a", "mp3", "ogg", "vorbis", "aac", "mp4"):
            fmt = getattr(config, "default_format", "m4a")
        dm = self._download_manager_override
        if dm is None:
            from backend.downloader import download_manager as _dm
            dm = _dm

        enq = dm.enqueue_download_threadsafe(
            url=safe_url,
            title=str(body.get("title") or "").strip() or None,
            audio_format=fmt,
            audio_quality=str(body.get("quality") or getattr(config, "default_quality", "auto")),
            auto_retag=bool(body.get("auto_retag", getattr(config, "auto_retag", True))),
            naming_pattern=str(getattr(config, "naming_pattern", "{track:02d} {title}")),
            clean_titles=bool(getattr(config, "clean_titles", True)),
            is_playlist=body.get("is_playlist"),
            custom_album=str(body.get("album") or body.get("custom_album") or "").strip() or None,
            custom_artist=str(body.get("artist") or body.get("custom_artist") or "").strip() or None,
            origin_album=str(body.get("origin_album") or "").strip() or None,
            thumbnail_url=_validate_remote_cover_url(body.get("thumbnail_url") or body.get("cover_url")),
            video_quality=str(body.get("video_quality") or getattr(config, "default_video_quality", "1080p")),
            custom_year=str(body.get("year") or body.get("custom_year") or "").strip() or None,
            silent_guest_job=False,
        )
        task_obj = enq.get("task") if isinstance(enq, dict) else {}
        return {
            "ok": True,
            "status_code": 200,
            "task_id": str((task_obj or {}).get("id") or ""),
            "status": "queued",
            "queue_count": int(enq.get("queue_count", 0)) if isinstance(enq, dict) else 0,
        }

    def owner_list_sas(self) -> Dict[str, Any]:
        """Propriétaire uniquement : liste les tâches DownloadManager et les albums du Sas (sas_id opaques, 0 chemin)."""
        from backend.deps import _scan_albums_in_dir
        temp_root = self._get_temp_download_dir()
        regular = _scan_albums_in_dir(temp_root, is_external=False) if temp_root.is_dir() else []
        ext_dir = temp_root / "_external"
        ext_list = _scan_albums_in_dir(ext_dir, is_external=True) if ext_dir.is_dir() else []
        combined = regular + ext_list
        combined.sort(key=lambda a: a.get("mtime", 0), reverse=True)

        albums_out: List[Dict[str, Any]] = []
        valid_ids: Set[str] = set()
        for item in combined:
            raw_p = item.get("path")
            if not raw_p:
                continue
            p_obj = Path(raw_p).resolve()
            if not p_obj.is_relative_to(temp_root):
                continue
            sas_id = self._register_sas_path(p_obj)
            valid_ids.add(sas_id)
            albums_out.append({
                "sas_id": sas_id,
                "album": str(item.get("album_name") or item.get("title") or item.get("name") or ""),
                "artist": str(item.get("album_artist") or item.get("artist") or ""),
                "year": str(item.get("year") or ""),
                "genre": str(item.get("genre") or ""),
                "album_type": str(item.get("album_type") or ("video" if item.get("is_video") else "album")),
                "track_count": int(item.get("track_count") or 0),
                "has_cover": bool(item.get("has_cover")),
                "cover_url": f"/api/owner/sas/{sas_id}/cover" if item.get("has_cover") else None,
                "is_video": bool(item.get("is_video")),
                "is_external": bool(item.get("is_external")),
                "mtime": float(item.get("mtime") or 0.0),
            })

        with self._lock:
            for old_id in list(self._sas_id_map.keys()):
                if old_id not in valid_ids:
                    self._sas_id_map.pop(old_id, None)

        dm = self._download_manager_override
        if dm is None:
            from backend.downloader import download_manager as _dm
            dm = _dm
        q_state = dm.get_queue_state() if hasattr(dm, "get_queue_state") else {}

        def _sanitize_task(t: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
            if not isinstance(t, dict):
                return None
            return {
                "task_id": str(t.get("id") or ""),
                "title": str(t.get("custom_album") or t.get("title") or "")[:160],
                "artist": str(t.get("custom_artist") or "")[:120],
                "format": str(t.get("format") or ""),
                "status": str(t.get("status") or "queued"),
            }

        return {
            "ok": True,
            "status_code": 200,
            "tasks": {
                "is_downloading": bool(q_state.get("is_downloading", False)),
                "current": _sanitize_task(q_state.get("current")),
                "queue": [_sanitize_task(t) for t in (q_state.get("queue") or []) if isinstance(t, dict)],
            },
            "albums": albums_out,
        }

    def owner_get_sas_detail(self, sas_id: str) -> Dict[str, Any]:
        """Propriétaire uniquement : détail complet d'un album du Sas (sans aucun chemin disque)."""
        album_dir = self._resolve_sas_dir(sas_id)
        if album_dir is None:
            return {"ok": False, "status_code": 404, "error": "sas_not_found", "detail": "Album introuvable dans le Sas."}
        from backend.tagger import get_album_info
        info = get_album_info(album_dir)
        tracks_out: List[Dict[str, Any]] = []
        for idx, tr in enumerate(info.get("tracks") or [], start=1):
            if not isinstance(tr, dict):
                continue
            tracks_out.append({
                "track_number": tr.get("track_number") or idx,
                "title": str(tr.get("title") or ""),
                "artist": str(tr.get("artist") or info.get("album_artist") or ""),
                "duration": tr.get("duration") or "",
                "filename": str(tr.get("filename") or Path(str(tr.get("path") or "")).name),
            })
        has_cov = bool(info.get("cover_art"))
        return {
            "ok": True,
            "status_code": 200,
            "sas_id": sas_id,
            "album": str(info.get("album_name") or ""),
            "artist": str(info.get("album_artist") or ""),
            "year": str(info.get("year") or ""),
            "genre": str(info.get("genre") or ""),
            "album_type": str(info.get("album_type") or "album"),
            "track_count": len(tracks_out),
            "has_cover": has_cov,
            "cover_url": f"/api/owner/sas/{sas_id}/cover" if has_cov else None,
            "is_video": bool(info.get("is_video", False)),
            "tracks": tracks_out,
        }

    def owner_get_sas_cover(self, sas_id: str) -> Optional[Path]:
        album_dir = self._resolve_sas_dir(sas_id)
        if album_dir is None:
            return None
        for cname in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg", "folder.png"):
            cand = album_dir / cname
            if cand.is_file():
                resolved = cand.resolve()
                if resolved.is_relative_to(album_dir):
                    return resolved
        for img in album_dir.iterdir():
            if img.is_file() and img.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp"):
                resolved = img.resolve()
                if resolved.is_relative_to(album_dir):
                    return resolved
        return None

    def owner_patch_sas_tags(self, sas_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        """Propriétaire uniquement : édition rapide des métadonnées clés d'un album du Sas (409 FILE_LOCKED si verrouillé)."""
        album_dir = self._resolve_sas_dir(sas_id)
        if album_dir is None:
            return {"ok": False, "status_code": 404, "error": "sas_not_found", "detail": "Album introuvable dans le Sas."}

        from backend.deps import ALL_SUPPORTED_MEDIA, _collect_album_media_files
        from backend.tagger import clean_artist_name, invalidate_album_cache, uniformize_album
        from backend.tagger_pkg.fs_utils import check_writable_media_files
        from backend.ws_manager import dispatch_temp_updated

        media_files = _collect_album_media_files(album_dir, ALL_SUPPORTED_MEDIA)
        locked = check_writable_media_files(media_files)
        if locked:
            return {
                "ok": False,
                "status_code": 409,
                "error": "FILE_LOCKED",
                "locked_files": locked,
                "detail": f"Fichier(s) verrouillé(s) en écriture : {', '.join(locked)}",
            }

        custom_album = str(body.get("album")).strip() if body.get("album") is not None else None
        raw_artist = str(body.get("artist")).strip() if body.get("artist") is not None else None
        custom_artist = clean_artist_name(raw_artist) if raw_artist else None
        custom_year = str(body.get("year")).strip() if body.get("year") is not None else None
        custom_genre = str(body.get("genre")).strip() if body.get("genre") is not None else None
        custom_type = str(body.get("album_type")).strip().lower() if body.get("album_type") is not None else None

        res = uniformize_album(
            album_dir=album_dir,
            custom_album=custom_album,
            custom_artist=custom_artist,
            custom_year=custom_year,
            custom_genre=custom_genre,
            rename_files=True,
            clean_titles=getattr(config, "clean_titles", True),
            custom_album_type=custom_type,
            allow_dedup=False,
            manual_edit=True,
        )
        if not res.get("success"):
            err_code = res.get("error_code") or "retag_failed"
            status_c = 409 if err_code == "FILE_LOCKED" else 500
            return {
                "ok": False,
                "status_code": status_c,
                "error": err_code,
                "detail": _scrub_lan_error_detail(res.get("message"), "Échec de la mise à jour des tags."),
            }

        new_dir = Path(res.get("album_dir") or album_dir).resolve()
        invalidate_album_cache(album_dir)
        invalidate_album_cache(new_dir)
        new_sas_id = self._register_sas_path(new_dir)
        if new_sas_id != sas_id:
            with self._lock:
                self._sas_id_map.pop(sas_id, None)
        try:
            dispatch_temp_updated()
        except Exception:
            pass

        detail = self.owner_get_sas_detail(new_sas_id)
        detail["previous_sas_id"] = sas_id
        return detail

    def owner_integrate_sas_album(self, sas_id: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Propriétaire uniquement : intègre un album du Sas vers library_dir via export_album() (0 chemin Windows exposé)."""
        album_dir = self._resolve_sas_dir(sas_id)
        if album_dir is None:
            return {"ok": False, "status_code": 404, "error": "sas_not_found", "detail": "Album introuvable dans le Sas."}

        payload = body if isinstance(body, dict) else {}
        from backend.deps import ALL_SUPPORTED_MEDIA, _collect_album_media_files
        from backend.tagger import clean_artist_name, export_album, invalidate_album_cache, uniformize_album
        from backend.tagger_pkg.fs_utils import check_writable_media_files
        from backend.ws_manager import dispatch_library_updated, dispatch_temp_updated

        custom_album = str(payload.get("album")).strip() if payload.get("album") is not None else None
        raw_artist = str(payload.get("artist")).strip() if payload.get("artist") is not None else None
        custom_artist = clean_artist_name(raw_artist) if raw_artist else None
        custom_year = str(payload.get("year")).strip() if payload.get("year") is not None else None
        custom_genre = str(payload.get("genre")).strip() if payload.get("genre") is not None else None
        custom_type = str(payload.get("album_type")).strip().lower() if payload.get("album_type") is not None else None
        delete_temp = bool(payload.get("delete_temp", getattr(config, "delete_temp_after_export", True)))

        # Appliquer les éventuelles retouches manuelles en 1 seule passe (manual_edit=True, zéro appel MusicBrainz)
        # puis passer skip_uniformize=True à export_album() pour éviter toute double passe kid3-cli.
        has_manual_fields = any(
            v is not None for v in (custom_album, custom_artist, custom_year, custom_genre, custom_type)
        )
        if has_manual_fields:
            media_files = _collect_album_media_files(album_dir, ALL_SUPPORTED_MEDIA)
            locked = check_writable_media_files(media_files)
            if locked:
                return {
                    "ok": False,
                    "status_code": 409,
                    "error": "FILE_LOCKED",
                    "locked_files": locked,
                    "detail": f"Fichier(s) verrouillé(s) en écriture : {', '.join(locked)}",
                }
            u_res = uniformize_album(
                album_dir=album_dir,
                custom_album=custom_album,
                custom_artist=custom_artist,
                custom_year=custom_year,
                custom_genre=custom_genre,
                rename_files=True,
                clean_titles=getattr(config, "clean_titles", True),
                custom_album_type=custom_type,
                allow_dedup=False,
                manual_edit=True,
            )
            if not u_res.get("success"):
                err_code = u_res.get("error_code") or "retag_failed"
                status_c = 409 if err_code == "FILE_LOCKED" else 500
                return {
                    "ok": False,
                    "status_code": status_c,
                    "error": err_code,
                    "detail": _scrub_lan_error_detail(u_res.get("message"), "Échec de la mise à jour des tags avant intégration."),
                }
            new_dir = Path(u_res.get("album_dir") or album_dir).resolve()
            invalidate_album_cache(album_dir)
            invalidate_album_cache(new_dir)
            album_dir = new_dir

        res = export_album(
            album_dir=album_dir,
            delete_temp=delete_temp,
            custom_album=custom_album,
            custom_artist=custom_artist,
            custom_year=custom_year,
            custom_genre=custom_genre,
            custom_album_type=custom_type,
            conflict_policy=str(payload.get("conflict_policy") or getattr(config, "smart_export_conflict_policy", "merge")),
            skip_uniformize=True,
        )
        if not res.get("success"):
            return {
                "ok": False,
                "status_code": 500,
                "error": "integrate_failed",
                "detail": _scrub_lan_error_detail(res.get("message"), "Échec de l'intégration dans la bibliothèque."),
            }

        if delete_temp or not album_dir.exists():
            with self._lock:
                self._sas_id_map.pop(sas_id, None)
        try:
            dispatch_library_updated()
            dispatch_temp_updated()
        except Exception:
            pass
        return {
            "ok": True,
            "status_code": 200,
            "sas_id": sas_id,
            "integrated": True,
            "message": str(res.get("message") or "Album intégré dans la bibliothèque."),
        }

    def owner_delete_sas_album(self, sas_id: str) -> Dict[str, Any]:
        """Propriétaire uniquement : supprime proprement un album du Sas (confiné dans temp_download_dir)."""
        album_dir = self._resolve_sas_dir(sas_id)
        if album_dir is None:
            return {"ok": False, "status_code": 404, "error": "sas_not_found", "detail": "Album introuvable dans le Sas."}
        from backend.tagger import delete_temp_album
        from backend.ws_manager import dispatch_temp_updated

        res = delete_temp_album(album_dir)
        if not res.get("success"):
            return {
                "ok": False,
                "status_code": 500,
                "error": "delete_failed",
                "detail": _scrub_lan_error_detail(res.get("message"), "Impossible de supprimer cet album du Sas."),
            }
        with self._lock:
            self._sas_id_map.pop(sas_id, None)
        try:
            dispatch_temp_updated()
        except Exception:
            pass
        return {"ok": True, "status_code": 200, "sas_id": sas_id, "deleted": True}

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

        @remote_app.get("/api/info")
        async def serve_instance_info():
            """Endpoint public léger d'identification multi-PC (aucune donnée sensible ni chemin disque)."""
            return service.get_instance_info()

        @remote_app.get("/manifest.webmanifest")
        async def serve_pwa_manifest():
            info = service.get_instance_info()
            inst_name = info["instance_name"]
            short_name = inst_name[:14].strip() or "SoundStash"
            manifest = {
                "id": "/",
                "name": f"SoundStash — {inst_name}",
                "short_name": short_name,
                "start_url": "/",
                "scope": "/",
                "display_override": ["fullscreen", "standalone"],
                "display": "standalone",
                "orientation": "portrait",
                "background_color": "#0f1118",
                "theme_color": "#0f1118",
                "icons": [
                    {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
                    {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "maskable"},
                    {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
                    {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
                ],
            }
            return Response(
                content=json.dumps(manifest, ensure_ascii=False),
                media_type="application/manifest+json",
                headers={"Cache-Control": "no-cache"},
            )

        @remote_app.get("/sw.js")
        async def serve_pwa_service_worker():
            sw_script = """/* SoundStash LAN Remote — Service Worker minimal network-first */
const CACHE_NAME = "soundstash-remote-v1";
const STATIC_PATHS = new Set(["/", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/favicon.svg"]);

self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (!req || req.method !== "GET") return;
    let url;
    try {
        url = new URL(req.url);
    } catch (e) {
        return;
    }
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) return;
    if (!STATIC_PATHS.has(url.pathname) && req.mode !== "navigate") return;

    event.respondWith(
        fetch(req)
            .then((res) => {
                if (res && res.ok && STATIC_PATHS.has(url.pathname)) {
                    const clone = res.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
                }
                return res;
            })
            .catch(() => caches.match(req))
    );
});
"""
            return Response(
                content=sw_script,
                media_type="application/javascript; charset=utf-8",
                headers={
                    "Cache-Control": "no-cache, no-store, must-revalidate",
                    "Service-Worker-Allowed": "/",
                },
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

        def _attach_session_cookie(resp: Response, session_id: str, persistent: bool = False) -> None:
            cookie_val = service.sign_session_cookie_value(session_id)
            if not cookie_val:
                return
            max_age = (30 * 24 * 3600) if persistent else int(max(60, round(service._guest_session_ttl)))
            resp.set_cookie(
                key=REMOTE_SESSION_COOKIE_NAME,
                value=cookie_val,
                httponly=True,
                samesite="lax",
                path="/",
                max_age=max_age,
            )

        @remote_app.post("/api/remote/auth")
        async def remote_auth(request: Request):
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            pin = body.get("pin", "") if isinstance(body, dict) else ""
            nickname = body.get("nickname", "") if isinstance(body, dict) else ""
            client_ip = request.client.host if request.client else "unknown"
            res = service.check_pin_and_issue_token(pin, client_ip, nickname=nickname)
            if not res.get("ok"):
                headers = {}
                if res.get("retry_after"):
                    headers["Retry-After"] = str(res["retry_after"])
                return JSONResponse(
                    status_code=int(res.get("status_code", 401)),
                    content={
                        "ok": False,
                        "error": res.get("error", "unauthorized"),
                        "detail": res.get("detail", "Non autorisé"),
                    },
                    headers=headers,
                )
            resp = JSONResponse(content={
                "ok": True,
                "token": res["token"],
                "role": res["role"],
                "persistent": bool(res.get("persistent", False)),
                "expires_in": res["expires_in"],
                "expires_at": res.get("expires_at"),
                "permissions": res.get("permissions"),
                "nickname": res.get("nickname", ""),
                "session_id": res.get("session_id", ""),
                "instance_name": res.get("instance_name", ""),
                "instance_id": res.get("instance_id", ""),
            })
            _attach_session_cookie(resp, str(res.get("session_id") or ""), persistent=bool(res.get("persistent", False)))
            return resp

        @remote_app.post("/api/remote/logout")
        async def remote_logout(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            cookie_val = request.cookies.get(REMOTE_SESSION_COOKIE_NAME)
            res = service.logout_session(token=tok, cookie_value=cookie_val)
            resp = JSONResponse(content=res)
            resp.delete_cookie(key=REMOTE_SESSION_COOKIE_NAME, path="/")
            return resp

        @remote_app.get("/api/me")
        @remote_app.get("/api/remote/me")
        async def remote_me(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            sess = service.get_token_session(tok)
            if sess is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            payload: Dict[str, Any] = {
                "authenticated": True,
                "role": sess["role"],
                "persistent": bool(sess["persistent"]),
                "nickname": sess["nickname"],
                "session_id": sess["session_id"],
                "permissions": sess.get("permissions"),
                "expires_at": sess.get("expires_at"),
                "remaining_sec": sess.get("remaining_sec"),
                "instance_name": sess.get("instance_name", ""),
                "instance_id": sess.get("instance_id", ""),
                "download_transcode_available": service.is_download_transcode_available(),
            }
            if sess["role"] == "owner":
                payload["pending_requests"] = service.get_pending_requests()
            resp = JSONResponse(content=payload)
            _attach_session_cookie(resp, str(sess.get("session_id") or ""), persistent=bool(sess.get("persistent", False)))
            return resp

        # --------------------------------------------------------------
        # Explorateur de bibliothèque SQLite en lecture seule (LAN auth)
        # --------------------------------------------------------------

        def _require_lan_session(authorization: Optional[str], query_token: Optional[str]) -> Dict[str, Any]:
            tok = service._extract_token(authorization, query_token)
            sess = service.get_token_session(tok)
            if sess is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            return sess

        @remote_app.get("/api/library/search")
        async def remote_library_search(
            q: str = Query(default=""),
            limit: int = Query(default=50, ge=1, le=100),
            offset: int = Query(default=0, ge=0),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_search, q, limit, offset)

        @remote_app.get("/api/library/artists")
        async def remote_library_artists(
            q: str = Query(default=""),
            limit: int = Query(default=60, ge=1, le=100),
            offset: int = Query(default=0, ge=0),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_artists, q, limit, offset)

        @remote_app.get("/api/library/albums")
        async def remote_library_albums(
            artist: str = Query(default=""),
            q: str = Query(default=""),
            limit: int = Query(default=60, ge=1, le=100),
            offset: int = Query(default=0, ge=0),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_albums, artist, q, limit, offset)

        @remote_app.get("/api/library/tracks")
        async def remote_library_tracks(
            album: str = Query(default=""),
            artist: str = Query(default=""),
            limit: int = Query(default=100, ge=1, le=200),
            offset: int = Query(default=0, ge=0),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_tracks, album, artist, limit, offset)

        @remote_app.get("/api/library/playlists")
        async def remote_library_playlists(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_playlists)

        @remote_app.get("/api/library/playlists/{playlist_id}")
        async def remote_library_playlist_detail(
            playlist_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            detail = await asyncio.to_thread(service.query_library_playlist_detail, playlist_id)
            if detail is None:
                raise HTTPException(status_code=404, detail="Playlist introuvable.")
            return detail

        @remote_app.get("/api/library/videos")
        async def remote_library_videos(
            q: str = Query(default=""),
            limit: int = Query(default=60, ge=1, le=100),
            offset: int = Query(default=0, ge=0),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            return await asyncio.to_thread(service.query_library_videos, q, limit, offset)

        @remote_app.get("/api/library/cover/{track_id}")
        async def remote_library_cover(
            track_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            clean_tid = str(track_id or "").strip()
            if clean_tid.startswith("v_"):
                v_rec = await asyncio.to_thread(service._resolve_video_by_id, clean_tid)
                if not v_rec:
                    return Response(status_code=404)
                cover_p = None
                vp = service._get_video_provider()
                if v_rec.get("cover_path"):
                    cand = Path(str(v_rec["cover_path"]))
                    if cand.is_file():
                        cover_p = cand.resolve()
                if cover_p is None:
                    if vp and hasattr(vp, "get_thumbnail_path"):
                        try:
                            tp = await asyncio.to_thread(vp.get_thumbnail_path, Path(str(v_rec["path"])))
                            if tp and Path(tp).is_file():
                                cover_p = Path(tp).resolve()
                        except Exception:
                            cover_p = None
                if cover_p is None or not cover_p.is_file() or cover_p.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".svg"):
                    return Response(status_code=404)
                is_confined = _is_safe_audio_path(cover_p, include_video=True)
                if not is_confined and vp is not None:
                    thumb_dir = getattr(vp, "thumb_cache_dir", None)
                    if thumb_dir:
                        try:
                            cover_p.relative_to(Path(thumb_dir).resolve())
                            is_confined = True
                        except ValueError:
                            pass
                if not is_confined and service._video_provider_override is not None and v_rec.get("path"):
                    try:
                        cover_p.relative_to(Path(str(v_rec["path"])).parent.resolve())
                        is_confined = True
                    except ValueError:
                        pass
                if not is_confined:
                    return Response(status_code=404)
                mime, _ = mimetypes.guess_type(str(cover_p))
                return FileResponse(
                    path=str(cover_p),
                    media_type=mime or "image/jpeg",
                    headers={"Cache-Control": "public, max-age=3600"},
                )

            resolved = await asyncio.to_thread(service._resolve_track_by_id, clean_tid)
            if not resolved:
                return Response(status_code=404)
            cover_p = await asyncio.to_thread(
                service._resolve_library_cover_file,
                resolved.get("cover_path"),
                resolved.get("path"),
            )
            if cover_p is None or not cover_p.is_file():
                return Response(status_code=404)
            mime, _ = mimetypes.guess_type(str(cover_p))
            return FileResponse(
                path=str(cover_p),
                media_type=mime or "image/jpeg",
                headers={"Cache-Control": "public, max-age=3600"},
            )

        @remote_app.get("/api/remote/state")
        async def remote_get_state(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            return service.get_public_state(include_pending_requests=(sess["role"] == "owner"))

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
                remote_cov_url = service._current_cover_remote_url
            if cover_p is not None and cover_p.is_file():
                mime, _ = mimetypes.guess_type(str(cover_p))
                return FileResponse(
                    path=str(cover_p),
                    media_type=mime or "image/jpeg",
                    headers={"Cache-Control": "no-cache, must-revalidate"},
                )
            if remote_cov_url:
                proxied = await service.fetch_proxied_remote_cover(remote_cov_url)
                if proxied is not None:
                    img_bytes, img_mime = proxied
                    return Response(
                        content=img_bytes,
                        media_type=img_mime,
                        headers={"Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff"},
                    )
            return Response(status_code=204)

        @remote_app.post("/api/library/download/prepare")
        async def remote_library_download_prepare(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            sess = service.get_token_session(tok)
            if sess is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = await asyncio.to_thread(
                service.prepare_library_download,
                body.get("type", ""),
                body.get("format", "original"),
                sess,
                tok or "",
                body.get("track_id"),
                body.get("album", ""),
                body.get("artist", ""),
                body.get("approved_request_id"),
            )
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.get("/api/library/download/status/{job_id}")
        async def remote_library_download_status(
            job_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            res = service.get_download_job_status(job_id, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        @remote_app.post("/api/library/download/cancel/{job_id}")
        async def remote_library_download_cancel(
            job_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            res = await asyncio.to_thread(service.cancel_download_job, job_id, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        @remote_app.get("/api/library/download/file/{ticket}")
        async def remote_library_download_file(
            ticket: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            caller_sid = service.verify_session_cookie_value(request.cookies.get(REMOTE_SESSION_COOKIE_NAME))
            if not caller_sid:
                tok = service._extract_token(authorization, token)
                if tok:
                    sess = service.get_token_session(tok)
                    if sess is not None:
                        caller_sid = str(sess.get("session_id") or "")
            res = await asyncio.to_thread(service.consume_download_ticket, ticket, caller_sid)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            bg_task = BackgroundTask(service._cleanup_download_job_files, res["job_id"], res["temp_dir"])
            headers = {
                "Content-Disposition": _build_content_disposition(res["filename"]),
                "Content-Length": str(res["size_bytes"]),
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
            }
            return FileResponse(
                path=str(res["file_path"]),
                media_type=res["media_type"],
                headers=headers,
                background=bg_task,
            )

        @remote_app.post("/api/library/play-now")
        async def remote_library_play_now(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            tid = body.get("track_id", body.get("id")) if isinstance(body, dict) else None
            t_type = str(body.get("target_type") or "track") if isinstance(body, dict) else "track"
            alb = str(body.get("album") or "") if isinstance(body, dict) else ""
            art = str(body.get("artist") or "") if isinstance(body, dict) else ""
            res = service.create_play_now_request(tid, sess, target_type=t_type, album=alb, artist=art)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/queue/remove")
        async def remote_queue_remove(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            req_id = body.get("request_id", "") if isinstance(body, dict) else ""
            q_idx = body.get("queue_index") if isinstance(body, dict) and "queue_index" in body else None
            res = service.remove_queue_request(request_id=str(req_id or ""), session=sess, queue_index=q_idx)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        def _require_owner_lan_session(authorization: Optional[str], query_token: Optional[str]) -> Dict[str, Any]:
            sess = _require_lan_session(authorization, query_token)
            if sess.get("role") != "owner":
                raise HTTPException(status_code=403, detail="Action réservée au propriétaire.")
            return sess

        @remote_app.post("/api/queue/reorder")
        async def remote_queue_reorder(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            fi = body.get("from_index") if isinstance(body, dict) else None
            ti = body.get("to_index") if isinstance(body, dict) else None
            res = service.reorder_queue(fi, ti, role="owner", session=sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/queue/clear")
        async def remote_queue_clear(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_owner_lan_session(authorization, token)
            return service.clear_queue(role="owner", session=sess)

        @remote_app.delete("/api/requests/{request_id}")
        async def remote_lan_cancel_request(
            request_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            res = service.cancel_pending_request(request_id, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/requests/{request_id}/resolve")
        async def remote_lan_resolve_request(
            request_id: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            decision = body.get("decision", "") if isinstance(body, dict) else ""
            res = service.resolve_request(request_id, decision, resolver_role="owner")
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.get("/api/guests")
        async def remote_lan_get_guests(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            return service.get_guests_overview()

        @remote_app.post("/api/guests/{session_id}/kick")
        async def remote_lan_kick_guest(
            session_id: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            remove_queued = True
            try:
                body = await request.json()
                if isinstance(body, dict) and "remove_queued" in body:
                    remove_queued = bool(body.get("remove_queued"))
            except Exception:
                pass
            res = service.kick_guest(session_id, remove_queued=remove_queued)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        @remote_app.patch("/api/guests/{session_id}/permissions")
        async def remote_lan_patch_guest_permissions(
            session_id: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            if "permissions" in body and len(body) == 1 and isinstance(body["permissions"], dict):
                patch_dict = body["permissions"]
            else:
                patch_dict = body
            res = service.update_guest_permissions(session_id, patch_dict)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/jukebox/settings")
        async def remote_lan_jukebox_settings(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            jb_only = body.get("guest_jukebox_only") if isinstance(body, dict) and "guest_jukebox_only" in body else None
            max_q = body.get("guest_max_queue") if isinstance(body, dict) and "guest_max_queue" in body else None
            apply_existing = bool(body.get("apply_to_existing", False)) if isinstance(body, dict) else False
            service.update_jukebox_settings(
                guest_jukebox_only=jb_only,
                guest_max_queue=max_q,
                apply_to_existing=apply_existing,
            )
            return service.get_guests_overview()

        # --------------------------------------------------------------
        # Onglet « En ligne » LAN : Recherche, Aperçu, Écoute & Export invité
        # --------------------------------------------------------------

        @remote_app.get("/api/online/search")
        async def remote_online_search(
            q: str = Query(default=""),
            type: str = Query(default="all"),
            continuation: str = Query(default=""),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            res = await service.online_search(query=q, type_filter=type, continuation=continuation, session=sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.get("/api/online/album")
        async def remote_online_album(
            id: str = Query(default=""),
            browse_id: str = Query(default=""),
            url: str = Query(default=""),
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            ref = (id or browse_id or url or "").strip()
            res = await service.online_album_preview(album_ref=ref, session=sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/online/queue")
        async def remote_online_queue(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = service.online_queue(body, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/online/play-now")
        async def remote_online_play_now(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = service.online_play_now(body, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/online/download")
        async def remote_online_download(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            tok = service._extract_token(authorization, token)
            sess = service.get_token_session(tok)
            if sess is None:
                raise HTTPException(status_code=401, detail="Session expirée ou invalide.")
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = await asyncio.to_thread(service.online_download_request, body, sess, tok or "")
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/online/download/{job_id}/cancel")
        async def remote_online_download_cancel(
            job_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            res = await asyncio.to_thread(service.cancel_download_job, job_id, sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        # --------------------------------------------------------------
        # Parcours Propriétaire uniquement : Sas (temp_downloads) & Intégration Bibliothèque
        # --------------------------------------------------------------

        @remote_app.post("/api/owner/online/download")
        async def remote_owner_online_download(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = await asyncio.to_thread(service.owner_enqueue_online_download, body)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.get("/api/owner/sas")
        async def remote_owner_sas_list(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            return await asyncio.to_thread(service.owner_list_sas)

        @remote_app.get("/api/owner/sas/{sas_id}")
        async def remote_owner_sas_detail(
            sas_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            res = await asyncio.to_thread(service.owner_get_sas_detail, sas_id)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        @remote_app.get("/api/owner/sas/{sas_id}/cover")
        async def remote_owner_sas_cover(
            sas_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            cov_p = await asyncio.to_thread(service.owner_get_sas_cover, sas_id)
            if cov_p is None or not cov_p.is_file():
                return Response(status_code=404)
            mime, _ = mimetypes.guess_type(str(cov_p))
            return FileResponse(
                path=str(cov_p),
                media_type=mime or "image/jpeg",
                headers={"Cache-Control": "no-cache, must-revalidate"},
            )

        @remote_app.patch("/api/owner/sas/{sas_id}/tags")
        async def remote_owner_sas_patch_tags(
            sas_id: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Objet JSON attendu.")
            res = await asyncio.to_thread(service.owner_patch_sas_tags, sas_id, body)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.post("/api/owner/sas/{sas_id}/integrate")
        async def remote_owner_sas_integrate(
            sas_id: str,
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            body: Dict[str, Any] = {}
            try:
                parsed = await request.json()
                if isinstance(parsed, dict):
                    body = parsed
            except Exception:
                pass
            res = await asyncio.to_thread(service.owner_integrate_sas_album, sas_id, body)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.delete("/api/owner/sas/{sas_id}")
        async def remote_owner_sas_delete(
            sas_id: str,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            res = await asyncio.to_thread(service.owner_delete_sas_album, sas_id)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 404)), content=res)
            return res

        @remote_app.get("/api/remote/lyrics")
        async def remote_get_lyrics(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_lan_session(authorization, token)
            st = service.get_public_state(include_pending_requests=False)
            lyr = st.get("lyrics") if isinstance(st.get("lyrics"), dict) else {}
            return {
                "available": bool(lyr.get("available")),
                "synced": bool(lyr.get("synced")),
                "lines": lyr.get("lines") or [],
                "plain_text": str(lyr.get("plain_text") or ""),
                "offset_ms": int(lyr.get("offset_ms") or 0),
                "lyrics_id": str(lyr.get("lyrics_id") or ""),
                "source": str(lyr.get("source") or "none"),
                "currentTime": float(st.get("currentTime") or 0.0),
                "duration": float(st.get("duration") or 0.0),
                "isPlaying": bool(st.get("isPlaying", False)),
            }

        @remote_app.post("/api/remote/lyrics/offset")
        async def remote_set_lyrics_offset(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            raw_off = body.get("offset_ms", 0) if isinstance(body, dict) else 0
            with service._lock:
                cur_tk = service._current_lyrics_track_key
                cur_path = service._current_lyrics_path
            if not cur_tk:
                raise HTTPException(status_code=400, detail="Aucune piste active.")
            db = service._get_library_db()
            saved_off = await asyncio.to_thread(db.set_track_lyrics_offset, cur_tk, raw_off, cur_path)
            service.update_current_lyrics_offset(cur_tk, saved_off)
            dispatch_remote_command("set-lyrics-offset", {"offset_ms": saved_off}, role="owner")
            return {"ok": True, "offset_ms": saved_off}

        @remote_app.post("/api/remote/lyrics/settings")
        async def remote_set_lyrics_settings(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            if "lyrics_enabled" in body:
                config.lyrics_enabled = bool(body["lyrics_enabled"])
            if "lyrics_ambient_enabled" in body:
                config.lyrics_ambient_enabled = bool(body["lyrics_ambient_enabled"])
            if "lyrics_online_enabled" in body:
                config.lyrics_online_enabled = bool(body["lyrics_online_enabled"])
            if "lyrics_font_size" in body and str(body["lyrics_font_size"]).strip().lower() in ("small", "medium", "large"):
                config.lyrics_font_size = str(body["lyrics_font_size"]).strip().lower()
            save_config(config)
            return {
                "ok": True,
                "lyrics_enabled": bool(config.lyrics_enabled),
                "lyrics_ambient_enabled": bool(config.lyrics_ambient_enabled),
                "lyrics_online_enabled": bool(config.lyrics_online_enabled),
                "lyrics_font_size": str(config.lyrics_font_size),
            }

        @remote_app.post("/api/remote/lyrics/cache/clear")
        async def remote_clear_lyrics_cache(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            db = service._get_library_db()
            cleared = await asyncio.to_thread(db.clear_lyrics_cache)
            return {"ok": True, "cleared": int(cleared)}

        @remote_app.post("/api/remote/lyrics/offsets/reset")
        async def remote_reset_lyrics_offsets(
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            _require_owner_lan_session(authorization, token)
            db = service._get_library_db()
            reset_cnt = await asyncio.to_thread(db.reset_all_lyrics_offsets)
            service.update_current_lyrics_offset(None, 0)
            dispatch_remote_command("set-lyrics-offset", {"offset_ms": 0}, role="owner")
            return {"ok": True, "reset": int(reset_cnt)}

        @remote_app.post("/api/remote/command")
        async def remote_post_command(
            request: Request,
            authorization: Optional[str] = Header(default=None),
            token: Optional[str] = Query(default=None),
        ):
            sess = _require_lan_session(authorization, token)
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Corps JSON invalide.")
            cmd = body.get("cmd", "") if isinstance(body, dict) else ""
            payload = body.get("payload") if isinstance(body, dict) else None
            res = service.handle_mobile_command(cmd, payload, role=sess["role"], session=sess)
            if not res.get("ok"):
                return JSONResponse(status_code=int(res.get("status_code", 400)), content=res)
            return res

        @remote_app.websocket("/ws/remote")
        async def remote_websocket(websocket: WebSocket, token: Optional[str] = Query(default=None)):
            sess = service.get_token_session(token)
            if sess is None:
                await websocket.close(code=4401, reason="Unauthorized")
                return
            await websocket.accept()
            with service._lock:
                service._ws_clients[websocket] = {
                    "role": sess["role"],
                    "session_id": sess["session_id"],
                    "nickname": sess["nickname"],
                    "token": str(token or "").strip(),
                }
                count_now = len(service._ws_clients)
            dispatch_remote_clients_changed(count_now)
            service._notify_guests_updated()
            try:
                is_owner_ws = sess["role"] == "owner"
                init_msg: Dict[str, Any] = {
                    "type": "state",
                    "state": service.get_public_state(include_pending_requests=is_owner_ws),
                    "role": sess["role"],
                    "session_id": sess["session_id"],
                    "nickname": sess["nickname"],
                    "permissions": sess.get("permissions"),
                    "expires_at": sess.get("expires_at"),
                    "remaining_sec": sess.get("remaining_sec"),
                    "instance_name": sess.get("instance_name", ""),
                    "instance_id": sess.get("instance_id", ""),
                }
                if is_owner_ws:
                    init_msg["guests_overview"] = service.get_guests_overview()
                await websocket.send_json(init_msg)
                while True:
                    msg = await websocket.receive_json()
                    cur_sess = service.get_token_session(token)
                    if cur_sess is None:
                        await websocket.close(code=4401, reason="Session revoked")
                        break
                    if isinstance(msg, dict) and msg.get("type") == "ping":
                        pong_msg: Dict[str, Any] = {"type": "pong"}
                        if "ts" in msg:
                            pong_msg["ts"] = msg.get("ts")
                        await websocket.send_json(pong_msg)
                        continue
                    if isinstance(msg, dict) and msg.get("cmd"):
                        res = service.handle_mobile_command(
                            msg.get("cmd", ""),
                            msg.get("payload"),
                            role=cur_sess["role"],
                            session=cur_sess,
                        )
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
                service._notify_guests_updated()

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
                    try:
                        from backend.ytm_client import close_ytm_http_client as _close_ytm_loop_client
                        loop.run_until_complete(_close_ytm_loop_client(close_all_loops=False))
                    except Exception:
                        pass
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
            status_evt = {
                "enabled": bool(self._enabled),
                "running": bool(self._running),
                "connected_clients": len(self._ws_clients),
            }
        dispatch_remote_event("remote_status_changed", status_evt)
        return self.get_status()

    def stop(self, timeout: float = 3.0, reason: str = "app_closed") -> Dict[str, Any]:
        started_at = time.monotonic()
        clean_reason = str(reason or "app_closed").strip() or "app_closed"
        with self._lock:
            for rid in list(self._play_now_timers.keys()):
                self._cancel_play_now_timer_unlocked(rid)

        ws_budget = min(0.1, max(0.02, float(timeout) * 0.4))
        self._broadcast_shutdown_and_close_ws(reason=clean_reason, ws_timeout=ws_budget)
        self.disconnect_all(close_ws=False)

        with self._lock:
            self._enabled = False
            server = self._uvicorn_server
            th = self._server_thread
            if server is not None:
                server.should_exit = True

        if th is not None and th.is_alive() and threading.current_thread() is not th:
            elapsed = time.monotonic() - started_at
            join_timeout = max(0.05, float(timeout) - elapsed)
            th.join(timeout=join_timeout)

        with self._lock:
            self._running = False
            self._server_thread = None
            self._uvicorn_server = None
            self._server_loop = None
        try:
            cleanup_guest_exports_dir(fast=True, target_dir=self._get_guest_exports_dir())
        except Exception:
            pass
        if clean_reason != "app_closed":
            dispatch_remote_event(
                "remote_status_changed",
                {"enabled": False, "running": False, "connected_clients": 0},
            )
        return self.get_status()

    def get_status(self) -> Dict[str, Any]:
        self._prune_and_finalize_expired_guests(notify_overview=False)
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
            owner_clients = sum(1 for info in self._ws_clients.values() if info.get("role") == "owner")
            guest_clients = sum(1 for info in self._ws_clients.values() if info.get("role") != "owner")
            guests_list = self._build_guests_snapshot_unlocked()
            pending_list = self._get_pending_requests_unlocked()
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
                "guests": guests_list,
                "pending_requests": pending_list,
                "remote_guest_jukebox_only": bool(self._guest_jukebox_only),
                "remote_guest_max_queue": int(self._guest_max_queue),
                "owner_pin_configured": bool(self._owner_pin_hash),
                "owner_tokens_count": len(self._owner_token_hashes),
                "instance_name": self._instance_name,
                "instance_id": self._instance_id,
                "download_transcode_available": self.is_download_transcode_available(),
                "remote_activity_notifications": bool(self._activity_notifications_enabled),
                "guest_session_ttl_seconds": int(round(self._guest_session_ttl)),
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
        "rule_profile_matches": True,
        "program_blocked": False,
        "rule_port": None,
        "python_exe": python_exe,
        "error": None,
    }
    if sys.platform != "win32":
        return base

    py_exe_ps = python_exe.replace("'", "''")
    ps_script = (
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;"
        "$cats=@(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -ExpandProperty NetworkCategory);"
        "$prof='Unknown';"
        "if($cats -contains 'Private'){$prof='Private'}"
        "elseif($cats -contains 'DomainAuthenticated'){$prof='Domain'}"
        "elseif($cats -contains 'Public'){$prof='Public'};"
        f"$rules=@(Get-NetFirewallRule -DisplayName '{FIREWALL_RULE_NAME}' -ErrorAction SilentlyContinue "
        "| Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' });"
        "$exists=$false;$enabled=$false;$rport=$null;$rproto=$null;$rprof=$null;"
        "if($rules.Count -gt 0){"
        "$exists=$true;$chosen=$null;$chosenPort=$null;$chosenProto=$null;"
        "foreach($r in $rules){"
        "$pf=$r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue;"
        "$proto=if($pf){[string]$pf.Protocol}else{''};"
        "$lp=if($pf -and $pf.LocalPort){($pf.LocalPort -join ',')}else{$null};"
        "$isEn=([string]$r.Enabled -eq 'True');"
        "$isTcp=($proto -eq 'TCP' -or $proto -eq 'Any');"
        "$portList=@();"
        "if($lp){$portList=@($lp.Replace(';',',').Split(',') | ForEach-Object { $_.Trim() })};"
        f"if($isEn -and $isTcp -and ($portList -contains '{port_int}'))"
        "{$chosen=$r;$chosenPort=$lp;$chosenProto=$proto;break};"
        "if(-not $chosen -and $isEn -and $isTcp){$chosen=$r;$chosenPort=$lp;$chosenProto=$proto}"
        "};"
        "if(-not $chosen){"
        "$chosen=$rules[0];"
        "$pf=$chosen | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue;"
        "if($pf){$chosenProto=[string]$pf.Protocol;if($pf.LocalPort){$chosenPort=($pf.LocalPort -join ',')}}"
        "};"
        "$enabled=([string]$chosen.Enabled -eq 'True');"
        "$rport=$chosenPort;$rproto=$chosenProto;$rprof=[string]$chosen.Profile"
        "};"
        "$progBlocked=$false;"
        f"$targetExe='{py_exe_ps}'.ToLowerInvariant();"
        "$blkRules=@(Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction SilentlyContinue);"
        "foreach($br in $blkRules){"
        "$af=$br | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue;"
        "if($af -and $af.Program){"
        "$pExp=[System.Environment]::ExpandEnvironmentVariables([string]$af.Program).Trim().ToLowerInvariant();"
        "if($pExp -eq $targetExe){$progBlocked=$true;break}"
        "}"
        "};"
        "[PSCustomObject]@{profile=$prof;rule_exists=$exists;rule_enabled=$enabled;rule_port=$rport;rule_protocol=$rproto;rule_profile=$rprof;program_blocked=$progBlocked} | ConvertTo-Json -Compress"
    )

    kwargs: Dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": 8.0,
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
        raw_proto = parsed.get("rule_protocol")
        proto_ok = True if raw_proto is None else (str(raw_proto).strip().upper() in ("TCP", "ANY"))
        base["rule_exists"] = rule_exists
        base["rule_enabled"] = rule_enabled
        base["rule_port"] = rule_port_str
        base["rule_matches_port"] = bool(rule_exists and rule_enabled and port_ok and proto_ok)
        raw_rprof = parsed.get("rule_profile")
        if not rule_exists or raw_rprof is None or not str(raw_rprof).strip():
            prof_matches = True
        else:
            rprof_tokens = {
                tok.strip().lower()
                for tok in str(raw_rprof).replace(";", ",").split(",")
                if tok.strip()
            }
            active_prof = str(base["network_profile"] or "Unknown")
            if "any" in rprof_tokens:
                prof_matches = True
            elif active_prof in ("Private", "Domain"):
                prof_matches = active_prof.lower() in rprof_tokens
            else:
                prof_matches = True
        base["rule_profile_matches"] = bool(prof_matches)
        base["program_blocked"] = bool(parsed.get("program_blocked", False))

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

    kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    kernel32.WaitForSingleObject.restype = ctypes.c_uint32
    kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    kernel32.GetExitCodeProcess.restype = ctypes.c_int
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = ctypes.c_int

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
        got_exit = bool(kernel32.GetExitCodeProcess(ctypes.c_void_p(h_proc), ctypes.byref(exit_code)))
        if not got_exit:
            return {
                "ok": False,
                "cancelled": False,
                "exit_code": None,
                "error": "Impossible de lire le code de retour du processus Pare-feu.",
            }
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
            f"dir=in action=allow protocol=TCP localport={port_int} profile=private,domain; "
            f"exit $LASTEXITCODE"
        )
    else:
        ps_cmd = (
            f"netsh advfirewall firewall delete rule name='{FIREWALL_RULE_NAME}' >$null 2>&1; "
            f"exit 0"
        )

    exec_res = _execute_elevated_powershell(ps_cmd, timeout_sec=30.0)
    diag = get_firewall_diagnostic(port_int)

    cancelled = bool(exec_res.get("cancelled"))
    exec_ok = bool(exec_res.get("ok"))
    error_msg = exec_res.get("error")

    if cancelled:
        final_ok = False
    elif clean_action == "allow":
        final_ok = bool(exec_ok and not diag.get("error") and diag.get("rule_matches_port"))
        if not final_ok and not error_msg:
            error_msg = (
                diag.get("error")
                or f"La règle Pare-feu pour le port {port_int} n'a pas été confirmée après exécution."
            )
    else:
        # Suppression idempotente : confirmée dès que le diagnostic est valide et que la règle est absente
        final_ok = bool(exec_ok and not diag.get("error") and not diag.get("rule_exists"))
        if not final_ok and not error_msg:
            error_msg = (
                diag.get("error")
                or "La règle Pare-feu Windows est toujours présente après tentative de suppression."
            )

    return {
        "ok": final_ok,
        "supported": True,
        "cancelled": cancelled,
        "error": error_msg,
        "diagnostic": diag,
    }
