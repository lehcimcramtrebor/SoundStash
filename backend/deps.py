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
ALL_SUPPORTED_MEDIA = AUDIO_EXTENSIONS | {".mp4", ".mkv", ".webm", ".avi", ".mov"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def _collect_album_media_files(album_dir: Path, extensions: set) -> List[Path]:
    """Collecte les fichiers médias d'un dossier d'album en incluant les sous-dossiers multi-disques."""
    files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in extensions]
    for sub in sorted(album_dir.iterdir(), key=lambda d: d.name.lower()):
        if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
            files.extend(f for f in sub.iterdir() if f.is_file() and f.suffix.lower() in extensions)
    return files


def _build_temp_album_entry(alb_dir: Path, display_name: str, media_files: List[Path], is_external: bool = False) -> dict:
    """Construit une entrée légère (sans sous-processus) pour le ruban Sas & Éditeur."""
    import json
    import re
    from backend.library_indexer import extract_album_tags_priority
    from backend.tagger_pkg.album_info import check_track_gaps
    from backend.tagger_pkg.text_utils import classify_album_type

    media_count = len(media_files)
    name_low = display_name.lower()
    is_video = any(f.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov"} for f in media_files) or any(
        k in name_low for k in ["[vidéo]", "[video]", "[concert]"]
    )
    is_concert = "[concert]" in name_low or (
        is_video and any(w in name_low for w in ["concert", "live", "bercy", "tour", "festival", "show"])
    )

    mtime = alb_dir.stat().st_mtime
    tags_meta = extract_album_tags_priority(alb_dir, media_files)
    artist = (tags_meta.get("artist") or "").strip()
    title = (tags_meta.get("album") or "").strip()
    year = (tags_meta.get("year") or "").strip()
    genre = (tags_meta.get("genre") or "").strip()

    meta_expected_total = 0
    conflict_strategy = "merge"
    replace_target = None
    meta_path = alb_dir / ".album_meta.json"
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(meta, dict):
                meta_tracks = meta.get("tracks")
                raw_exp = meta.get("total_tracks") or (len(meta_tracks) if isinstance(meta_tracks, list) else 0)
                if raw_exp:
                    meta_expected_total = max(0, int(raw_exp))
                raw_cs = str(meta.get("conflict_strategy") or "merge").strip().lower()
                if raw_cs in ("merge", "replace_disc", "replace_album"):
                    conflict_strategy = raw_cs
                if isinstance(meta.get("replace_target"), dict):
                    replace_target = meta.get("replace_target")
        except Exception:
            meta_expected_total = 0

    if not artist or not title:
        leaf = alb_dir.name
        if " - " in leaf:
            parts = leaf.split(" - ", 1)
            if not artist:
                artist = parts[0].strip()
            if not title:
                title = parts[1].strip()
        elif " / " in display_name:
            parts = display_name.split(" / ", 1)
            if not artist:
                artist = parts[0].strip()
            if not title:
                title = parts[1].strip()
        else:
            if not title:
                title = leaf

    is_playlist = (alb_dir / ".playlist_meta.json").is_file() or "[playlist]" in alb_dir.name.lower()
    album_type = classify_album_type(
        title=title or display_name,
        path=str(alb_dir),
        track_count=media_count,
        is_concert=is_concert,
        is_playlist=is_playlist,
        is_video=is_video,
    )
    if album_type == "concert":
        is_concert = True

    # Détection rapide de pistes manquantes (sans kid3-cli)
    missing_count = 0
    if not is_video and not is_playlist and media_count > 0:
        light_tracks = []
        for mf in media_files:
            m_num = re.match(r"^(\d{1,3})[\s.\-_]", mf.name)
            light_tracks.append({
                "filename": mf.name,
                "track_number": m_num.group(1) if m_num else ""
            })
        try:
            missing_list, _ = check_track_gaps(light_tracks, expected_total=meta_expected_total)
            missing_count = len(missing_list)
        except Exception:
            missing_count = 0

    has_cover = any((alb_dir / cn).is_file() for cn in ("cover.jpg", "cover.png", "cover.webp", "folder.jpg", "folder.png"))
    is_under_external = any(part.lower() == "_external" for part in alb_dir.parts)
    is_external_resolved = bool(is_external or is_under_external)
    is_ready, missing_tags = _is_tag_valid(artist, title) if is_external_resolved else (True, [])

    is_cd_rip = False
    cd_rip_report = None
    report_candidates = [alb_dir / ".cd_rip_report.json", alb_dir / "CD 1" / ".cd_rip_report.json"]
    for rep_path in report_candidates:
        if rep_path.is_file():
            try:
                with open(rep_path, "r", encoding="utf-8") as rf:
                    rep_raw = json.load(rf)
                if isinstance(rep_raw, dict):
                    is_cd_rip = True
                    rep_tracks = rep_raw.get("tracks")
                    cd_rip_report = {
                        "status": str(rep_raw.get("status") or "perfect"),
                        "sectors_clean": int(rep_raw.get("sectors_clean") or 0),
                        "sectors_corrected": int(rep_raw.get("sectors_corrected") or 0),
                        "sectors_unreadable": int(rep_raw.get("sectors_unreadable") or 0),
                        "audio_format": str(rep_raw.get("audio_format") or ""),
                        "rip_mode": str(rep_raw.get("rip_mode") or ""),
                        "tracks_count": len(rep_tracks) if isinstance(rep_tracks, list) else int(rep_raw.get("tracks_count") or 0),
                    }
                    break
            except Exception:
                pass

    audio_only_files = [f for f in media_files if f.suffix.lower() not in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}]
    is_flac = bool(audio_only_files) and all(f.suffix.lower() == ".flac" for f in audio_only_files)
    if is_cd_rip:
        sas_source = "cd"
    elif is_external_resolved:
        sas_source = "local"
    else:
        sas_source = "web"

    return {
        "name": display_name,
        "title": title or display_name,
        "artist": artist or "Artiste inconnu",
        "year": year,
        "genre": genre,
        "album_type": album_type,
        "path": str(alb_dir.resolve()),
        "track_count": media_count,
        "is_video": is_video,
        "is_concert": is_concert,
        "has_cover": has_cover,
        "cover_url": _build_cover_url(alb_dir, mtime=mtime),
        "has_missing_tracks": missing_count > 0,
        "missing_tracks_count": missing_count,
        "source": sas_source,
        "is_external": is_external_resolved,
        "is_ready_for_library": is_ready,
        "missing_tags": missing_tags,
        "is_cd_rip": is_cd_rip,
        "cd_rip_report": cd_rip_report,
        "conflict_strategy": conflict_strategy,
        "replace_target": replace_target,
        "is_flac": is_flac,
        "mtime": mtime
    }


def _scan_albums_in_dir(base_dir: Path, is_external: bool = False) -> list:
    if not base_dir.exists():
        return []
    albums = []
    for item in base_dir.iterdir():
        if item.is_dir():
            if item.name.lower() in RESERVED_TEMP_SCAN_EXCLUDES or item.name.startswith("."):
                continue
            media_files = _collect_album_media_files(item, ALL_SUPPORTED_MEDIA)
            if len(media_files) > 0:
                albums.append(_build_temp_album_entry(item, item.name, media_files, is_external=is_external))
            else:
                for sub in item.iterdir():
                    if sub.is_dir() and not sub.name.startswith("."):
                        sub_media = _collect_album_media_files(sub, ALL_SUPPORTED_MEDIA)
                        if len(sub_media) > 0:
                            albums.append(
                                _build_temp_album_entry(sub, f"{item.name} / {sub.name}", sub_media, is_external=is_external)
                            )
    albums.sort(key=lambda a: a["mtime"], reverse=True)
    return albums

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
