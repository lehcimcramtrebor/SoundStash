import os
import shutil
import json
import time
import uuid
import urllib.parse
from pathlib import Path
from typing import Optional, List, Any, Dict
from pydantic import BaseModel, validator
from backend.logger import get_logger

_cfg_logger = get_logger(__name__)

# Chemins de base du projet
if os.environ.get("SOUNDSTASH_PROJECT_ROOT"):
    PROJECT_ROOT = Path(os.environ["SOUNDSTASH_PROJECT_ROOT"]).resolve()
elif os.environ.get("STASH_PROJECT_ROOT"):
    PROJECT_ROOT = Path(os.environ["STASH_PROJECT_ROOT"]).resolve()
elif os.environ.get("YTM_PROJECT_ROOT"):
    PROJECT_ROOT = Path(os.environ["YTM_PROJECT_ROOT"]).resolve()
else:
    PROJECT_ROOT = Path(__file__).resolve().parent.parent

# Dossier de données utilisateur persistant (APPDATA / userData)
def _resolve_user_data_dir() -> Path:
    if os.environ.get("SOUNDSTASH_CONFIG_DIR"):
        return Path(os.environ["SOUNDSTASH_CONFIG_DIR"]).resolve()
    if os.environ.get("STASH_CONFIG_DIR"):
        return Path(os.environ["STASH_CONFIG_DIR"]).resolve()
    if os.environ.get("YTM_CONFIG_DIR"):
        return Path(os.environ["YTM_CONFIG_DIR"]).resolve()
    if os.environ.get("APPDATA"):
        target = Path(os.environ["APPDATA"]).resolve() / "SoundStash"
        target.mkdir(parents=True, exist_ok=True)
        return target
    target = Path.home() / ".soundstash"
    target.mkdir(parents=True, exist_ok=True)
    return target

# Détection du mode packagé (resources, AppData/Local/Temp, ou variable explicite)
def _is_running_packaged() -> bool:
    import tempfile
    if (
        os.environ.get("SOUNDSTASH_CONFIG_DIR")
        or os.environ.get("STASH_CONFIG_DIR")
        or os.environ.get("YTM_CONFIG_DIR")
    ):
        return True
    if any(part.lower() in {"resources", "app.asar.unpacked"} for part in PROJECT_ROOT.parts):
        return True
    try:
        tmp_root = Path(tempfile.gettempdir()).resolve()
        return PROJECT_ROOT.resolve().is_relative_to(tmp_root)
    except Exception:
        return False


_is_packaged = _is_running_packaged()

if _is_packaged:
    CONFIG_DIR = _resolve_user_data_dir()
else:
    CONFIG_DIR = PROJECT_ROOT

CONFIG_FILE = Path(os.environ["SOUNDSTASH_CONFIG_FILE"]).resolve() if os.environ.get("SOUNDSTASH_CONFIG_FILE") else (
    Path(os.environ["STASH_CONFIG_FILE"]).resolve() if os.environ.get("STASH_CONFIG_FILE") else (
        Path(os.environ["YTM_CONFIG_FILE"]).resolve() if os.environ.get("YTM_CONFIG_FILE") else (CONFIG_DIR / 'config.json')
    )
)

COOKIES_FILE = CONFIG_DIR / "cookies.txt"
COOKIES_STATUS_FILE = CONFIG_DIR / "cookies_status.json"
PLAYLISTS_DIR = CONFIG_DIR / "playlists"
STATS_FILE = CONFIG_DIR / "playback_stats.json"
RADIOS_CONFIG_FILE = CONFIG_DIR / "radios.json"


def atomic_write_json(path: Path | str, data: Any, indent: int = 2) -> None:
    """
    Écrit un objet JSON sur disque de façon atomique (fichier .tmp dans le même dossier
    + flush + os.fsync + os.replace avec court retry Windows / Google Drive).
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=indent)
            f.flush()
            os.fsync(f.fileno())

        delays = (0.05, 0.075, 0.1, 0.125, 0.15)
        last_err: Optional[Exception] = None
        for attempt in range(len(delays) + 1):
            try:
                os.replace(str(tmp_path), str(target))
                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if attempt < len(delays):
                    time.sleep(delays[attempt])
            except OSError as exc:
                if getattr(exc, "winerror", None) in (5, 32) and attempt < len(delays):
                    last_err = exc
                    time.sleep(delays[attempt])
                else:
                    raise
        if last_err is not None:
            raise last_err
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass


def save_cached_cookies_verification(data: dict):
    """Sauvegarde le statut de vérification de session YouTube dans le cache local."""
    try:
        atomic_write_json(COOKIES_STATUS_FILE, data, indent=2)
    except Exception:
        pass

def load_cached_cookies_verification() -> dict:
    """Charge le dernier état de vérification de session YouTube depuis le cache local."""
    if COOKIES_STATUS_FILE.is_file():
        try:
            with open(COOKIES_STATUS_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {"status": None, "valid": None, "message": None, "checked_at": None, "mtime": 0, "size": 0}

BIN_DIR = PROJECT_ROOT / "bin"
KID3_DIR = BIN_DIR / "kid3"
FRONTEND_DIR = PROJECT_ROOT / "frontend"

def get_app_version() -> str:
    """Résout dynamiquement la version de SoundStash depuis package.json ou version.json."""
    for candidate in [
        PROJECT_ROOT / "package.json",
        PROJECT_ROOT / "backend" / "version.json",
        Path(__file__).resolve().parent / "version.json",
        Path(__file__).resolve().parent.parent / "package.json"
    ]:
        try:
            if candidate.is_file():
                with open(candidate, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if "version" in data and data["version"]:
                        return str(data["version"]).strip()
        except Exception:
            pass
    return "8.1.1"

APP_VERSION = get_app_version()

if os.environ.get("SOUNDSTASH_TEMP_DIR"):
    TEMP_DOWNLOAD_DIR = Path(os.environ["SOUNDSTASH_TEMP_DIR"]).resolve()
elif os.environ.get("STASH_TEMP_DIR"):
    TEMP_DOWNLOAD_DIR = Path(os.environ["STASH_TEMP_DIR"]).resolve()
elif os.environ.get("YTM_TEMP_DIR"):
    TEMP_DOWNLOAD_DIR = Path(os.environ["YTM_TEMP_DIR"]).resolve()
else:
    TEMP_DOWNLOAD_DIR = (CONFIG_DIR if _is_packaged else PROJECT_ROOT) / "temp_downloads"

# Dossier tampon 100 % isolé pour les téléchargements invités « à emporter » (frère de temp_downloads,
# jamais enfant de temp_downloads ni de library_dir, jamais ajouté à _get_allowed_media_roots, zéro persistance)
TEMP_GUEST_EXPORTS_DIR = CONFIG_DIR / "temp_guest_exports"


def cleanup_guest_exports_dir(fast: bool = False, target_dir: Optional[Path] = None) -> bool:
    """
    Supprime intégralement le dossier temporaire isolé des exports invités (zéro persistance).
    En mode fast=True (arrêt rapide Electron <= 500 ms), aucun time.sleep n'est effectué.
    """
    root = Path(target_dir) if target_dir is not None else TEMP_GUEST_EXPORTS_DIR
    if not root.exists():
        return True
    if fast:
        shutil.rmtree(str(root), ignore_errors=True)
        return not root.exists()

    for attempt in range(3):
        try:
            shutil.rmtree(str(root), ignore_errors=False)
            return True
        except Exception:
            if attempt < 2:
                time.sleep(0.05 * (attempt + 1))
    shutil.rmtree(str(root), ignore_errors=True)
    return not root.exists()

# Cache persistant pour les extraits et vidéos (ne pollue pas temp_downloads)
if os.environ.get("SOUNDSTASH_CACHE_DIR"):
    PREVIEW_CACHE_DIR = Path(os.environ["SOUNDSTASH_CACHE_DIR"]).resolve() / "previews"
elif os.environ.get("STASH_CACHE_DIR"):
    PREVIEW_CACHE_DIR = Path(os.environ["STASH_CACHE_DIR"]).resolve() / "previews"
elif os.environ.get("YTM_CACHE_DIR"):
    PREVIEW_CACHE_DIR = Path(os.environ["YTM_CACHE_DIR"]).resolve() / "previews"
else:
    PREVIEW_CACHE_DIR = CONFIG_DIR / ".cache" / "previews"

# Dossier d'exportation final par défaut et dossiers système rapides
USER_PROFILE_DIR = Path(os.environ.get("USERPROFILE", str(Path.home())))
DEFAULT_EXPORT_DIR = USER_PROFILE_DIR / "Desktop" / "Musique SoundStash"
DESKTOP_EXPORT_DIR = USER_PROFILE_DIR / "Desktop" / "Musique SoundStash"
DOWNLOADS_EXPORT_DIR = USER_PROFILE_DIR / "Downloads" / "Musique SoundStash"
MUSIC_EXPORT_DIR = USER_PROFILE_DIR / "Music"

# Dossiers d'exportation dédiés pour les vidéos complètes MP4
DEFAULT_VIDEO_EXPORT_DIR = USER_PROFILE_DIR / "Desktop" / "Vidéos SoundStash"
DESKTOP_VIDEO_EXPORT_DIR = USER_PROFILE_DIR / "Desktop" / "Vidéos SoundStash"
DOWNLOADS_VIDEO_EXPORT_DIR = USER_PROFILE_DIR / "Downloads" / "Vidéos SoundStash"
VIDEOS_SYSTEM_EXPORT_DIR = USER_PROFILE_DIR / "Videos" / "Vidéos SoundStash"

# Détection des exécutables : priorité absolue aux binaires intégrés dans le projet (bin/)
def resolve_tool(local_file: Path, fallback_name: str) -> str:
    if local_file.exists():
        return str(local_file.resolve())
    found = shutil.which(fallback_name)
    if found:
        return found
    print(f"WARNING: {fallback_name} introuvable dans bin/ ni dans PATH")
    return fallback_name

YT_DLP_PATH = resolve_tool(BIN_DIR / "yt-dlp.exe", "yt-dlp")
FFMPEG_PATH = resolve_tool(BIN_DIR / "ffmpeg.exe", "ffmpeg")
FFPROBE_PATH = resolve_tool(BIN_DIR / "ffprobe.exe", "ffprobe")
KID3_CLI_PATH = resolve_tool(KID3_DIR / "kid3-cli.exe", "kid3-cli")

def _repair_packaged_path(v, default_val: str) -> str:
    if not v or not isinstance(v, str) or not v.strip():
        return default_val
    is_packaged_root = any(part.lower() in {"resources", "app.asar.unpacked"} for part in PROJECT_ROOT.parts)
    if is_packaged_root:
        p = Path(v)
        if not p.is_absolute():
            return default_val
        try:
            p.resolve().relative_to(PROJECT_ROOT.resolve())
            return default_val
        except (ValueError, OSError):
            pass
    return v


class AppConfig(BaseModel):
    temp_download_dir: str = str(TEMP_DOWNLOAD_DIR)
    export_dir: str = str(DEFAULT_EXPORT_DIR)
    video_export_dir: str = str(DEFAULT_VIDEO_EXPORT_DIR)
    video_library_dir: Optional[str] = None
    library_dir: Optional[str] = None
    default_format: str = "m4a"
    default_quality: str = "auto"
    default_video_quality: str = "1080p"  # "2160p", "1440p", "1080p", "720p", "best"
    auto_retag: bool = True
    clean_titles: bool = True
    naming_pattern: str = "{track:02d} {title}"
    delete_temp_after_export: bool = True
    auto_sync_videos: bool = True
    # Export Intelligent vers la collection maître (si library_dir est configuré)
    smart_export: bool = True
    smart_export_conflict_policy: str = "merge"  # "merge", "distinct", "overwrite"
    # Pauses anti rate-limit YouTube (en secondes)
    cooldown_album: int = 30       # Pause après un album ou une playlist complète
    cooldown_single: int = 10      # Pause après un titre seul / audio rip / vidéo
    # Réduction dans la zone de notification (Systray près de l'horloge)
    minimize_to_tray: bool = False
    minimize_to_tray_on_close: bool = True
    minimize_to_tray_on_minimize: bool = True
    has_seen_tray_notice: bool = False
    # Démarrage en plein écran & Fondu audio progressif
    start_in_fullscreen: bool = True
    audio_fader_enabled: bool = True
    audio_fader_duration: float = 0.5
    # Normalisation ReplayGain / LUFS & Lecture sans blanc (Gapless) v8.0
    audio_lufs_enabled: bool = False
    audio_lufs_target: float = -14.0
    audio_lufs_scan_resume: bool = False
    audio_gapless_enabled: bool = True
    # Télécommande Mobile LAN opt-in v8.0 (strictement désactivée par défaut)
    remote_enabled: bool = False
    remote_port: int = 8766
    # Identification multi-PC sur le réseau local (ID court persistant + nom personnalisable)
    remote_instance_id: str = ""
    remote_instance_name: str = ""
    # Accès Propriétaire permanent Télécommande LAN (PBKDF2-HMAC-SHA256 salé + tokens SHA-256, jamais en clair)
    remote_owner_pin_hash: str = ""
    remote_owner_token_hashes: List[Dict[str, Any]] = []
    # Mode Jukebox invité (droits bridés + quota max par invité)
    remote_guest_jukebox_only: bool = False
    remote_guest_max_queue: int = 3
    # Notifications visuelles PC (y compris par-dessus Mode Ambiance) pour les actions télécommande LAN
    remote_activity_notifications: bool = True
    # Auto-mise à jour en tâche de fond de yt-dlp (cooldown 24h)
    auto_update_yt_dlp: bool = True
    # Auto-vérification des mises à jour de SoundStash (GitHub releases)
    auto_check_app_updates: bool = True
    # Fichier de cookies de session YouTube (contournement anti-bot)
    cookies_file: Optional[str] = None
    # Qualité audio maximale automatique (256 kbps / source) si une session YouTube est active
    max_audio_quality_when_signed: bool = True
    # Langue de l'interface ("auto", "fr", "en")
    language: str = "auto"
    # Guide de découverte interactif au démarrage v8.0 (débrayable par l'utilisateur)
    show_startup_guide: bool = True
    # Codes pays configurables pour les Radios Web (ordre d'affichage des pilules)
    radio_country_codes: List[str] = ["FR", "BE", "CH", "CA", "GB", "US"]
    # Préférences du Mode « Mix local » (auto-queue intelligente 100 % hors-ligne)
    local_mix_default_profile: str = "balanced"  # "faithful" | "balanced" | "rediscovery"
    local_mix_prefetch_threshold: int = 3        # 1..5
    local_mix_same_decade_only: bool = False
    local_mix_allow_same_album: bool = False
    # Paroles synchronisées (Desktop, Mode Ambiance, LRCLIB & taille de police)
    lyrics_enabled: bool = True
    lyrics_ambient_enabled: bool = True
    lyrics_online_enabled: bool = True
    lyrics_font_size: str = "medium"  # "small" | "medium" | "large"

    @validator('temp_download_dir', pre=True, always=True)
    def repair_temp_download_dir(cls, v):
        return _repair_packaged_path(v, str(TEMP_DOWNLOAD_DIR))

    @validator('export_dir', pre=True, always=True)
    def repair_export_dir(cls, v):
        return _repair_packaged_path(v, str(DEFAULT_EXPORT_DIR))

    @validator('video_export_dir', pre=True, always=True)
    def repair_video_export_dir(cls, v):
        return _repair_packaged_path(v, str(DEFAULT_VIDEO_EXPORT_DIR))

    @validator('export_dir', 'video_export_dir', 'video_library_dir', 'library_dir', pre=True)
    def ensure_parent_exists(cls, v):
        if not v:
            return v
        p = Path(v)
        if not p.parent.exists():
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
            except Exception:
                pass  # On tente la création, si ça échoue on laisse le chemin tel quel
        return str(p)

def load_config() -> AppConfig:
    """Charge la config depuis config.json si elle existe, sinon tente le fallback projet ou retourne les valeurs par défaut."""
    # 1. Vérifier le fichier principal (CONFIG_FILE dans CONFIG_DIR / UserData)
    if CONFIG_FILE.exists():
        try:
            with open(CONFIG_FILE, 'r', encoding='utf-8') as f:
                data = json.load(f)
            return AppConfig(**data)
        except Exception as e:
            print(f"WARNING: Erreur lecture {CONFIG_FILE}: {e}")

    # 2. Si non trouvé dans CONFIG_FILE (ex: premier démarrage après packaging),
    # tenter de migrer depuis le template ou la config de secours (PROJECT_ROOT / config.json)
    fallback_file = PROJECT_ROOT / 'config.json'
    if fallback_file != CONFIG_FILE and fallback_file.exists():
        try:
            with open(fallback_file, 'r', encoding='utf-8') as f:
                data = json.load(f)
            cfg = AppConfig(**data)
            save_config(cfg)
            return cfg
        except Exception as e:
            print(f"WARNING: Erreur lecture fallback {fallback_file}: {e}")

    return AppConfig()

def save_config(cfg: AppConfig):
    """Sauvegarde la config dans config.json de façon atomique et sécurisée."""
    try:
        atomic_write_json(CONFIG_FILE, cfg.dict(), indent=2)
    except Exception as e:
        print(f"WARNING: Impossible de sauvegarder config.json dans {CONFIG_FILE}: {e}")

config = load_config()


def get_effective_video_dir(cfg: Optional[AppConfig] = None) -> str:
    """Retourne le dossier vidéo actif (video_library_dir prioritaire sur video_export_dir)."""
    c = cfg if cfg is not None else config
    return str(getattr(c, "video_library_dir", None) or getattr(c, "video_export_dir", "") or "").strip()


def get_portable_storage_dir(cfg: Optional[AppConfig] = None) -> Optional[Path]:
    """
    Retourne Path(cfg.library_dir) / '.soundstash' uniquement si library_dir est renseigné
    et existe sur disque ; sinon None (repli transparent sur CONFIG_DIR).
    """
    c = cfg if cfg is not None else config
    lib_dir = str(getattr(c, "library_dir", None) or "").strip()
    if not lib_dir:
        return None
    try:
        p = Path(lib_dir)
        if p.exists() and p.is_dir():
            return p.resolve() / ".soundstash"
    except Exception:
        pass
    return None


def get_effective_playlists_dir(cfg: Optional[AppConfig] = None) -> Path:
    """Retourne .soundstash/playlists si le stockage portable est actif, sinon CONFIG_DIR/playlists."""
    portable = get_portable_storage_dir(cfg)
    return (portable / "playlists") if portable is not None else PLAYLISTS_DIR


def get_effective_stats_file(cfg: Optional[AppConfig] = None) -> Path:
    """Retourne .soundstash/playback_stats.json si le stockage portable est actif, sinon CONFIG_DIR/playback_stats.json."""
    portable = get_portable_storage_dir(cfg)
    return (portable / "playback_stats.json") if portable is not None else STATS_FILE


def get_effective_radios_file(cfg: Optional[AppConfig] = None) -> Path:
    """Retourne .soundstash/radios.json si le stockage portable est actif, sinon CONFIG_DIR/radios.json."""
    portable = get_portable_storage_dir(cfg)
    return (portable / "radios.json") if portable is not None else RADIOS_CONFIG_FILE


def _norm_fs_prefix_path(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    try:
        s = str(Path(s).resolve())
    except Exception:
        s = os.path.normpath(s)
    return s.replace("\\", "/").rstrip("/")


def to_portable_path(raw_path: str, library_dir: str, video_dir: str = "") -> str:
    """
    Convertit un chemin local absolu situé sous library_dir ou video_dir en jeton portable
    '@library/<relatif/en/slashs>' ou '@video/<relatif/en/slashs>'.
    Retourne raw_path tel quel s'il est hors de ces dossiers ou déjà portable.
    """
    if not raw_path or not isinstance(raw_path, str):
        return raw_path or ""
    stripped = raw_path.strip()
    if not stripped:
        return raw_path
    slash_Check = stripped.replace("\\", "/")
    if slash_Check in ("@library", "@video") or slash_Check.startswith(("@library/", "@video/")):
        return slash_Check
    if stripped.startswith(("http://", "https://", "data:", "/static/", "/api/", "/playlist_covers/")):
        return raw_path

    raw_norm = _norm_fs_prefix_path(stripped)
    if not raw_norm:
        return raw_path
    raw_low = raw_norm.lower()

    for base_dir, token in ((library_dir, "@library"), (video_dir, "@video")):
        if not base_dir or not str(base_dir).strip():
            continue
        base_norm = _norm_fs_prefix_path(str(base_dir))
        if not base_norm:
            continue
        base_low = base_norm.lower()
        if raw_low == base_low:
            return token
        if raw_low.startswith(base_low + "/"):
            rel = raw_norm[len(base_norm) + 1:]
            return f"{token}/{rel}"

    return raw_path


def from_portable_path(stored_path: str, library_dir: str, video_dir: str = "") -> str:
    """
    Reconstruit le chemin local absolu depuis '@library/...' ou '@video/...'.
    Rétrocompatible : retourne tout ancien chemin absolu tel quel.
    """
    if not stored_path or not isinstance(stored_path, str):
        return stored_path or ""
    stripped = stored_path.strip()
    if not stripped:
        return stored_path
    s_slash = stripped.replace("\\", "/")

    if s_slash == "@library" or s_slash.startswith("@library/"):
        if not library_dir or not str(library_dir).strip():
            return stored_path
        rel = s_slash[len("@library"):].lstrip("/")
        base = Path(str(library_dir).strip())
        full = (base / Path(*rel.split("/"))) if rel else base
        return os.path.normpath(str(full))

    if s_slash == "@video" or s_slash.startswith("@video/"):
        if not video_dir or not str(video_dir).strip():
            return stored_path
        rel = s_slash[len("@video"):].lstrip("/")
        base = Path(str(video_dir).strip())
        full = (base / Path(*rel.split("/"))) if rel else base
        return os.path.normpath(str(full))

    return stored_path


def to_portable_media_url(url: Optional[str], library_dir: str, video_dir: str = "") -> Optional[str]:
    """
    Convertit le paramètre ?path=... d'une URL locale de pochette/miniature
    (/api/audio/cover?path=..., /api/videos/thumbnail?path=...) vers @library/... ou @video/...
    sans toucher aux presets (/static/playlist_covers/...) ni aux URLs HTTP(S).
    """
    if not url or not isinstance(url, str):
        return url
    s = url.strip()
    if not s or "?" not in s or s.startswith(("http://", "https://", "data:")):
        return url
    try:
        sp = urllib.parse.urlsplit(s)
        if sp.scheme in ("http", "https", "data") or not sp.query:
            return url
        qsl = urllib.parse.parse_qsl(sp.query, keep_blank_values=True)
        changed = False
        new_qsl = []
        for k, v in qsl:
            if k == "path" and v:
                conv = to_portable_path(v, library_dir, video_dir)
                if conv != v:
                    changed = True
                new_qsl.append((k, conv))
            else:
                new_qsl.append((k, v))
        if not changed:
            return url
        new_query = urllib.parse.urlencode(new_qsl, quote_via=urllib.parse.quote)
        return urllib.parse.urlunsplit((sp.scheme, sp.netloc, sp.path, new_query, sp.fragment))
    except Exception:
        return url


def from_portable_media_url(url: Optional[str], library_dir: str, video_dir: str = "") -> Optional[str]:
    """Restaure le paramètre ?path=... d'une URL locale de pochette/miniature en chemin local absolu."""
    if not url or not isinstance(url, str):
        return url
    s = url.strip()
    if not s or "?" not in s or s.startswith(("http://", "https://", "data:")):
        return url
    try:
        sp = urllib.parse.urlsplit(s)
        if sp.scheme in ("http", "https", "data") or not sp.query:
            return url
        qsl = urllib.parse.parse_qsl(sp.query, keep_blank_values=True)
        changed = False
        new_qsl = []
        for k, v in qsl:
            if k == "path" and v:
                restored = from_portable_path(v, library_dir, video_dir)
                if restored != v:
                    changed = True
                new_qsl.append((k, restored))
            else:
                new_qsl.append((k, v))
        if not changed:
            return url
        new_query = urllib.parse.urlencode(new_qsl, quote_via=urllib.parse.quote)
        return urllib.parse.urlunsplit((sp.scheme, sp.netloc, sp.path, new_query, sp.fragment))
    except Exception:
        return url


def serialize_playlist_for_storage(data: Dict[str, Any], library_dir: str, video_dir: str = "") -> Dict[str, Any]:
    """Retourne une copie sérialisable sur disque d'une playlist avec chemins @library/ et @video/."""
    out = dict(data)
    if out.get("cover_url"):
        out["cover_url"] = to_portable_media_url(out["cover_url"], library_dir, video_dir)
    if out.get("cover_collage"):
        out["cover_collage"] = to_portable_media_url(out["cover_collage"], library_dir, video_dir)

    raw_items = out.get("items")
    if isinstance(raw_items, list):
        ser_items = []
        for it in raw_items:
            if not isinstance(it, dict):
                ser_items.append(it)
                continue
            it_copy = dict(it)
            for p_field in ("path", "filepath", "album_path"):
                if it_copy.get(p_field):
                    it_copy[p_field] = to_portable_path(str(it_copy[p_field]), library_dir, video_dir)
            for u_field in ("cover_url", "thumbnail_url"):
                if it_copy.get(u_field):
                    it_copy[u_field] = to_portable_media_url(str(it_copy[u_field]), library_dir, video_dir)
            ser_items.append(it_copy)
        out["items"] = ser_items
    return out


def hydrate_playlist_from_storage(data: Dict[str, Any], library_dir: str, video_dir: str = "") -> Dict[str, Any]:
    """Hydrate une playlist lue depuis le disque en résolvant @library/ et @video/ vers les chemins locaux."""
    out = dict(data)
    if out.get("cover_url"):
        out["cover_url"] = from_portable_media_url(out["cover_url"], library_dir, video_dir)
    if out.get("cover_collage"):
        out["cover_collage"] = from_portable_media_url(out["cover_collage"], library_dir, video_dir)

    raw_items = out.get("items")
    if isinstance(raw_items, list):
        hyd_items = []
        for it in raw_items:
            if not isinstance(it, dict):
                hyd_items.append(it)
                continue
            it_copy = dict(it)
            for p_field in ("path", "filepath", "album_path"):
                if it_copy.get(p_field):
                    it_copy[p_field] = from_portable_path(str(it_copy[p_field]), library_dir, video_dir)
            for u_field in ("cover_url", "thumbnail_url"):
                if it_copy.get(u_field):
                    it_copy[u_field] = from_portable_media_url(str(it_copy[u_field]), library_dir, video_dir)
            hyd_items.append(it_copy)
        out["items"] = hyd_items
    return out


def serialize_stats_for_storage(cache: Dict[str, Dict[str, Any]], library_dir: str, video_dir: str = "") -> Dict[str, Dict[str, Any]]:
    """Retourne un dictionnaire de stats portable (@library/ et @video/) prêt pour écriture disque."""
    out: Dict[str, Dict[str, Any]] = {}
    for mem_key, entry in (cache or {}).items():
        if not isinstance(entry, dict):
            continue
        raw_p = str(entry.get("path") or "").strip()
        portable_p = to_portable_path(raw_p, library_dir, video_dir) if raw_p else ""
        if portable_p in ("@library", "@video") or portable_p.startswith(("@library/", "@video/")):
            disk_key = portable_p.lower()
        elif portable_p:
            try:
                disk_key = str(Path(portable_p).resolve()).lower()
            except Exception:
                disk_key = os.path.normpath(portable_p).lower()
        else:
            disk_key = str(mem_key).lower()

        entry_copy = dict(entry)
        if raw_p:
            entry_copy["path"] = portable_p
        out[disk_key] = entry_copy
    return out


def hydrate_stats_from_storage(raw_data: Dict[str, Any], library_dir: str, video_dir: str = "") -> Dict[str, Dict[str, Any]]:
    """Hydrate un dictionnaire de stats lu depuis le disque vers des clés et chemins locaux absolus."""
    out: Dict[str, Dict[str, Any]] = {}
    if not isinstance(raw_data, dict):
        return out
    for raw_key, raw_entry in raw_data.items():
        if not isinstance(raw_entry, dict):
            continue
        stored_p = str(raw_entry.get("path") or "").strip()
        if not stored_p and (str(raw_key).startswith(("@library/", "@video/")) or os.path.isabs(str(raw_key))):
            stored_p = str(raw_key).strip()

        resolved_p = from_portable_path(stored_p, library_dir, video_dir) if stored_p else ""
        if resolved_p and not resolved_p.startswith(("@library", "@video")):
            try:
                mem_key = str(Path(resolved_p).resolve()).lower()
            except Exception:
                mem_key = os.path.normpath(resolved_p).lower()
        elif resolved_p:
            mem_key = resolved_p.replace("\\", "/").lower()
        else:
            mem_key = str(raw_key).lower()

        entry_copy = dict(raw_entry)
        if resolved_p:
            entry_copy["path"] = resolved_p

        if mem_key in out:
            prev = out[mem_key]
            entry_copy["play_count"] = max(int(prev.get("play_count", 0)), int(entry_copy.get("play_count", 0)))
            entry_copy["last_played"] = max(int(prev.get("last_played", 0)), int(entry_copy.get("last_played", 0)))
            fp_candidates = [int(x) for x in (prev.get("first_played"), entry_copy.get("first_played")) if x]
            if fp_candidates:
                entry_copy["first_played"] = min(fp_candidates)
        out[mem_key] = entry_copy
    return out


def ensure_portable_storage_migrated(cfg: Optional[AppConfig] = None) -> Dict[str, Any]:
    """
    Initialise de façon idempotente et 100 % non destructive le dossier portable
    '<library_dir>/.soundstash/' en copiant (sans jamais supprimer ni déplacer les sources
    de CONFIG_DIR, et sans jamais écraser un fichier existant dans .soundstash/) :
    - playlists/*.json (converties au format @library/ et @video/)
    - playback_stats.json (clés et chemins convertis au format @library/ et @video/)
    - radios.json
    """
    c = cfg if cfg is not None else config
    portable_dir = get_portable_storage_dir(c)
    summary: Dict[str, Any] = {
        "active": False,
        "portable_dir": "",
        "migrated_playlists": 0,
        "migrated_stats": False,
        "migrated_radios": False,
    }
    if portable_dir is None:
        return summary

    lib_dir = str(getattr(c, "library_dir", None) or "").strip()
    vid_dir = get_effective_video_dir(c)
    target_pl_dir = portable_dir / "playlists"
    target_stats = portable_dir / "playback_stats.json"
    target_radios = portable_dir / "radios.json"

    try:
        portable_dir.mkdir(parents=True, exist_ok=True)
        target_pl_dir.mkdir(parents=True, exist_ok=True)
        summary["active"] = True
        summary["portable_dir"] = str(portable_dir)
    except Exception as exc:
        _cfg_logger.warning(f"[PortableStorage] Impossible de créer {portable_dir} : {exc}")
        return summary

    # 1. Playlists : copie non destructive uniquement si .soundstash/playlists/ ne contient aucun .json
    try:
        has_target_playlists = any(target_pl_dir.glob("*.json"))
        if not has_target_playlists and PLAYLISTS_DIR.is_dir() and PLAYLISTS_DIR.resolve() != target_pl_dir.resolve():
            src_files = sorted(PLAYLISTS_DIR.glob("*.json"))
            copied_count = 0
            for src_file in src_files:
                dest_file = target_pl_dir / src_file.name
                if dest_file.exists():
                    continue
                try:
                    with open(src_file, "r", encoding="utf-8") as f:
                        pl_data = json.load(f)
                    if isinstance(pl_data, dict):
                        portable_pl = serialize_playlist_for_storage(pl_data, lib_dir, vid_dir)
                        atomic_write_json(dest_file, portable_pl, indent=2)
                        copied_count += 1
                except Exception as pl_exc:
                    _cfg_logger.warning(f"[PortableStorage] Échec copie playlist {src_file.name} : {pl_exc}")
            if copied_count > 0:
                summary["migrated_playlists"] = copied_count
                _cfg_logger.info(
                    f"[PortableStorage] {copied_count} playlist(s) copiée(s) non destructivement depuis {PLAYLISTS_DIR} vers {target_pl_dir}."
                )
    except Exception as exc:
        _cfg_logger.warning(f"[PortableStorage] Erreur migration playlists : {exc}")

    # 2. Statistiques d'écoute : copie non destructive uniquement si .soundstash/playback_stats.json est absent
    try:
        if not target_stats.exists() and STATS_FILE.is_file() and STATS_FILE.resolve() != target_stats.resolve():
            with open(STATS_FILE, "r", encoding="utf-8") as f:
                raw_stats = json.load(f)
            if isinstance(raw_stats, dict):
                hydrated = hydrate_stats_from_storage(raw_stats, lib_dir, vid_dir)
                portable_stats = serialize_stats_for_storage(hydrated, lib_dir, vid_dir)
                atomic_write_json(target_stats, portable_stats, indent=2)
                summary["migrated_stats"] = True
                _cfg_logger.info(
                    f"[PortableStorage] Statistiques d'écoute ({len(portable_stats)} entrées) copiées non destructivement vers {target_stats}."
                )
    except Exception as exc:
        _cfg_logger.warning(f"[PortableStorage] Erreur migration playback_stats.json : {exc}")

    # 3. Radios perso / favoris : copie non destructive uniquement si .soundstash/radios.json est absent
    try:
        if not target_radios.exists() and RADIOS_CONFIG_FILE.is_file() and RADIOS_CONFIG_FILE.resolve() != target_radios.resolve():
            with open(RADIOS_CONFIG_FILE, "r", encoding="utf-8") as f:
                raw_radios = json.load(f)
            if isinstance(raw_radios, dict):
                atomic_write_json(target_radios, raw_radios, indent=2)
                summary["migrated_radios"] = True
                _cfg_logger.info(
                    f"[PortableStorage] Configuration radios copiée non destructivement depuis {RADIOS_CONFIG_FILE} vers {target_radios}."
                )
    except Exception as exc:
        _cfg_logger.warning(f"[PortableStorage] Erreur migration radios.json : {exc}")

    return summary


# Migration non destructive initiale dès le chargement de la configuration si library_dir est déjà actif
ensure_portable_storage_migrated(config)

def get_effective_cookies_file() -> Optional[Path]:
    """
    Retourne le chemin du fichier cookies.txt valide s'il existe et est non vide.
    Vérifie d'abord le chemin explicite configuré, puis COOKIES_FILE,
    puis en fallback persistant _resolve_user_data_dir() / 'cookies.txt'.
    """
    try:
        if config and config.cookies_file:
            p = Path(config.cookies_file).resolve()
            if p.is_file() and p.stat().st_size > 0:
                return p
    except Exception:
        pass

    try:
        if COOKIES_FILE.is_file() and COOKIES_FILE.stat().st_size > 0:
            return COOKIES_FILE
    except Exception:
        pass

    try:
        user_cookies = _resolve_user_data_dir() / "cookies.txt"
        if user_cookies.is_file() and user_cookies.stat().st_size > 0:
            return user_cookies
    except Exception:
        pass

    return None
