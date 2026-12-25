import ipaddress
import socket
import urllib.parse
import urllib.request
from pathlib import Path
from typing import List, Optional, Union

from fastapi import Request
from fastapi.responses import FileResponse
from starlette.responses import Response

from backend.config import (
    DEFAULT_EXPORT_DIR,
    DEFAULT_VIDEO_EXPORT_DIR,
    PREVIEW_CACHE_DIR,
    TEMP_DOWNLOAD_DIR,
    config,
)
from backend.library_indexer import COVER_NAMES, DISC_SUBFOLDER_RE
from backend.tagger import (
    AUDIO_EXTENSIONS,
    get_album_info,
    parse_track_filename,
)
from backend.video_indexer import VIDEO_EXTENSIONS, video_indexer

AUDIO_MIME_TYPES = {
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".opus": "audio/opus",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".aac": "audio/aac",
    ".wma": "audio/x-ms-wma"
}

def _get_allowed_media_roots(include_video: bool = True) -> List[Path]:
    """Retourne les dossiers racines autorisés pour l'accès aux médias locaux."""
    candidates = [
        config.library_dir,
        config.temp_download_dir,
        config.export_dir,
        TEMP_DOWNLOAD_DIR,
        PREVIEW_CACHE_DIR,
    ]
    if include_video:
        candidates.extend([
            getattr(config, "video_library_dir", None),
            getattr(config, "video_export_dir", None),
        ])
        try:
            candidates.append(video_indexer.get_video_dir())
        except Exception:
            pass
    roots: List[Path] = []
    seen = set()
    for raw in candidates:
        if not raw:
            continue
        try:
            p = Path(raw).resolve()
            if p.exists() and str(p) not in seen:
                seen.add(str(p))
                roots.append(p)
        except Exception:
            continue
    return roots


def _is_safe_audio_path(file_path: Path, include_video: bool = True) -> bool:
    """Vérifie strictement par confinement Path.is_relative_to qu'un chemin reste dans les dossiers autorisés."""
    try:
        resolved = file_path.resolve()
        return any(resolved.is_relative_to(root) for root in _get_allowed_media_roots(include_video=include_video))
    except Exception:
        return False


def _validate_public_http_url(raw_url: str) -> str:
    """Valide une URL HTTP/HTTPS publique (refuse hôtes privés, loopback et link-local)."""
    clean_url = (raw_url or "").strip()
    parsed = urllib.parse.urlparse(clean_url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("URL HTTP/HTTPS invalide.")
    if parsed.username or parsed.password:
        raise ValueError("Identifiants non autorisés dans l'URL.")
    host = parsed.hostname.strip().lower()
    if host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"} or host.endswith(".local"):
        raise ValueError("Hôte local non autorisé.")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError(f"Impossible de résoudre l'hôte '{host}': {exc}") from exc
    if not infos:
        raise ValueError(f"Hôte introuvable: {host}")
    for _, _, _, _, sockaddr in infos:
        ip_str = sockaddr[0].split("%", 1)[0]
        ip_obj = ipaddress.ip_address(ip_str)
        if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_reserved or ip_obj.is_unspecified:
            raise ValueError("Adresse IP réseau privé ou réservée non autorisée.")
    return clean_url


class _SafePublicRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Bloque les redirections HTTP vers des hôtes ou adresses réseau privées."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _validate_public_http_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)

def _serve_cover_file(req: Request, file_path: Path, media_type: str) -> Response:
    """Sert une image de pochette avec gestion rigoureuse du cache HTTP (ETag, no-cache, revalidation 304)."""
    try:
        st = file_path.stat()
        etag = f'"{int(st.st_mtime)}-{st.st_size}"'
        cache_headers = {
            "Cache-Control": "no-cache, must-revalidate",
            "Pragma": "no-cache",
            "ETag": etag,
        }
        if_none_match = req.headers.get("if-none-match")
        if if_none_match and if_none_match.strip() == etag:
            return Response(status_code=304, headers=cache_headers)
        return FileResponse(path=str(file_path), media_type=media_type, headers=cache_headers)
    except Exception:
        return FileResponse(path=str(file_path), media_type=media_type, headers={"Cache-Control": "no-cache, must-revalidate", "Pragma": "no-cache"})


def _build_cover_url(path_or_str: Union[Path, str], cover_file: Optional[str] = None, mtime: Optional[float] = None) -> str:
    """Construit une URL de pochette versionnée avec horodatage pour neutraliser le cache résiduel."""
    try:
        p = Path(path_or_str)
        p_str = str(p.resolve() if p.is_dir() else p)
    except Exception:
        p_str = str(path_or_str)
        p = Path(p_str)
    encoded = urllib.parse.quote(p_str)
    v = int(mtime) if mtime else 0
    if not v:
        try:
            if cover_file and Path(cover_file).is_file():
                v = int(Path(cover_file).stat().st_mtime)
            elif (p / "cover.jpg").is_file():
                v = int((p / "cover.jpg").stat().st_mtime)
            elif p.is_dir():
                v = int(p.stat().st_mtime)
        except Exception:
            pass
    return f"/api/audio/cover?path={encoded}&v={v}" if v else f"/api/audio/cover?path={encoded}"

RESERVED_TEMP_SCAN_EXCLUDES = {"previews", ".cache", "cache", "_cache", "_external", "_hors_analyse", "updates", ".downloading"}


def _collect_album_media_files(album_dir: Path, extensions: set) -> List[Path]:
    """Collecte les fichiers médias d'un dossier d'album en incluant les sous-dossiers multi-disques."""
    files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in extensions]
    for sub in sorted(album_dir.iterdir(), key=lambda d: d.name.lower()):
        if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
            files.extend(f for f in sub.iterdir() if f.is_file() and f.suffix.lower() in extensions)
    return files


def _scan_albums_in_dir(base_dir: Path) -> list:
    if not base_dir.exists():
        return []
    albums = []
    for item in base_dir.iterdir():
        if item.is_dir():
            if item.name.lower() in RESERVED_TEMP_SCAN_EXCLUDES or item.name.startswith("."):
                continue
            media_files = _collect_album_media_files(item, AUDIO_EXTENSIONS)
            media_count = len(media_files)
            if media_count > 0:
                is_video = any(f.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov"} for f in media_files) or any(k in item.name.lower() for k in ["[vidéo]", "[video]", "[concert]"])
                is_concert = "[concert]" in item.name.lower() or (is_video and any(w in item.name.lower() for w in ["concert", "live", "bercy", "tour", "festival", "show"]))
                albums.append({
                    "name": item.name,
                    "path": str(item.resolve()),
                    "track_count": media_count,
                    "is_video": is_video,
                    "is_concert": is_concert,
                    "mtime": item.stat().st_mtime
                })
            else:
                for sub in item.iterdir():
                    if sub.is_dir() and not sub.name.startswith("."):
                        sub_media = _collect_album_media_files(sub, AUDIO_EXTENSIONS)
                        sub_count = len(sub_media)
                        if sub_count > 0:
                            sub_is_video = any(f.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov"} for f in sub_media) or any(k in sub.name.lower() for k in ["[vidéo]", "[video]", "[concert]"])
                            sub_is_concert = "[concert]" in sub.name.lower() or (sub_is_video and any(w in sub.name.lower() for w in ["concert", "live", "bercy", "tour", "festival", "show"]))
                            albums.append({
                                "name": f"{item.name} / {sub.name}",
                                "path": str(sub.resolve()),
                                "track_count": sub_count,
                                "is_video": sub_is_video,
                                "is_concert": sub_is_concert,
                                "mtime": sub.stat().st_mtime
                            })
    albums.sort(key=lambda a: a["mtime"], reverse=True)
    return albums

ALL_SUPPORTED_MEDIA = AUDIO_EXTENSIONS | {".mp4", ".mkv", ".webm", ".avi", ".mov"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

INVALID_ARTISTS = {"", "artiste inconnu", "unknown artist", "unknown", "na", "extrait video"}
INVALID_ALBUMS = {"", "album inconnu", "extrait video", "unknown album", "unknown", "na"}

def _is_tag_valid(art: Optional[str], alb: Optional[str]):
    a = (art or "").strip().lower()
    b = (alb or "").strip().lower()
    art_ok = bool(a and a not in INVALID_ARTISTS)
    alb_ok = bool(b and b not in INVALID_ALBUMS)
    missing = []
    if not art_ok:
        missing.append("Artiste")
    if not alb_ok:
        missing.append("Titre")
    return (art_ok and alb_ok), missing


def sync_portable_storage_managers(cfg=None) -> dict:
    """
    Exécute la migration non destructive vers <library_dir>/.soundstash/ si applicable,
    puis recharge à chaud les 3 managers (playlists, statistiques d'écoute et radios).
    """
    from backend.config import config as active_cfg, ensure_portable_storage_migrated
    from backend.playback_stats import playback_stats
    from backend.playlist_manager import playlist_manager
    from backend.radio_manager import radio_manager

    target_cfg = cfg if cfg is not None else active_cfg
    summary = ensure_portable_storage_migrated(target_cfg)
    playback_stats.reload_storage(target_cfg)
    playlist_manager.reload_storage(target_cfg)
    radio_manager.reload_storage(target_cfg)
    return summary
