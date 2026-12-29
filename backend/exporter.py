import asyncio
import concurrent.futures
import ctypes
import errno
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from backend.config import FFMPEG_PATH, atomic_write_json, config
from backend.library_indexer import DISC_SUBFOLDER_RE, _infer_disc_from_dir_name, extract_audio_tags_fast, library_indexer, sanitize_folder_name
from backend.logger import get_logger
from backend.video_indexer import video_indexer

logger = get_logger(__name__)

# Extensions audio et vidéo reconnues
AUDIO_EXTENSIONS = {".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".wma"}
VIDEO_EXTENSIONS = {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}

USB_MANIFEST_FILENAME = ".soundstash_usb_manifest.json"
VALID_PLAYLIST_EXPORT_MODES = ("artist_album", "playlist_folder")


def normalize_playlist_export_modes(raw_modes: Any) -> Dict[str, str]:
    """Normalise une map {playlist_id: 'artist_album' | 'playlist_folder'} (rétrocompatible)."""
    if not isinstance(raw_modes, dict):
        return {}
    out: Dict[str, str] = {}
    for k, v in raw_modes.items():
        pl_id = str(k or "").strip()
        if pl_id.startswith("playlist:"):
            pl_id = pl_id[len("playlist:"):].strip()
        mode = str(v or "").strip().lower()
        if pl_id and mode in VALID_PLAYLIST_EXPORT_MODES:
            out[pl_id] = mode
    return out


def _clean_export_segment(text: str, car_safe: bool, max_len: int = 75, fallback: str = "Track", is_folder: bool = False) -> str:
    if car_safe:
        return sanitize_car_filename(text, max_len=max_len, fallback=fallback)
    return sanitize_folder_name(text) if is_folder else sanitize_filename(text, max_len=max_len * 2)


def compute_video_copy_target_path(
    dest_root: Path,
    item: Dict[str, Any],
    idx: int,
    folder_structure: str,
    car_safe: bool,
    target_ext: str,
) -> Tuple[Path, str]:
    """Calcule (target_folder, base_stem) pour une vidéo copiée sans extraction audio."""
    artist = item.get("artist") or "Artiste Inconnu"
    title = item.get("title") or Path(item.get("source_path", "")).stem or "Video"
    clean_art = _clean_export_segment(artist, car_safe=car_safe, max_len=50, fallback="Artist", is_folder=False)
    clean_title = _clean_export_segment(title, car_safe=car_safe, max_len=65, fallback="Video", is_folder=False)
    pl_mode = item.get("playlist_export_mode")
    if pl_mode == "playlist_folder":
        pl_name = item.get("playlist_name") or "Playlist"
        clean_pl_dir = _clean_export_segment(pl_name, car_safe=car_safe, max_len=64, fallback="Playlist", is_folder=True)
        pl_total = int(item.get("playlist_total") or 0)
        pl_digits = 3 if pl_total >= 100 else 2
        pl_seq = int(item.get("playlist_seq") or idx)
        pl_seq_prefix = f"{pl_seq:0{pl_digits}d}"
        target_folder = dest_root / "Playlists" / clean_pl_dir
        base_stem = f"{pl_seq_prefix} - {clean_art} - {clean_title}"
    else:
        target_folder = dest_root if folder_structure == "flat" else (dest_root / "Video")
        base_stem = f"{clean_art} - {clean_title}"
    if car_safe and len(base_stem) > 80:
        base_stem = base_stem[:80].rstrip(" .-")
    return target_folder, base_stem


def compute_audio_target_path(
    dest_root: Path,
    item: Dict[str, Any],
    idx: int,
    seq_digits: int,
    folder_structure: str,
    car_safe: bool,
) -> Tuple[Path, str]:
    """
    Calcule (target_folder, base_stem) partagé à l'identique entre `ExportManager`
    et `usb_profiles._plan_expected_entries` :
    - `playlist_export_mode == "playlist_folder"` -> `Playlists/<Nom>/<NN> - <Artiste> - <Titre>` (3 chiffres si >= 100 titres)
    - `playlist_export_mode == "artist_album"`    -> `<Artiste>/<Album>/<NN_orig> - <Titre>` (vrai numéro de piste conservé)
    - sinon                                       -> structure globale (`flat` / `artist_album_combined` / `artist_album_track`)
    """
    src_path = Path(item.get("source_path", ""))
    item_type = item.get("item_type", "track")
    is_extracted_video = item_type == "video"
    title = item.get("title") or src_path.stem
    artist = item.get("artist") or "Artiste Inconnu"
    album = item.get("album") or "Album Inconnu"
    track_num = item.get("track_num", idx)
    from_playlist = bool(item.get("from_playlist", False))
    pl_mode = item.get("playlist_export_mode")
    is_multi_disc = bool(item.get("is_multi_disc", False))
    try:
        disc_num = max(1, int(item.get("disc_number") or 1))
    except Exception:
        disc_num = 1
    if disc_num > 1:
        is_multi_disc = True

    clean_art_folder = _clean_export_segment(artist, car_safe=car_safe, max_len=55, fallback="Artist", is_folder=True)
    clean_alb_folder = _clean_export_segment(album, car_safe=car_safe, max_len=55, fallback="Album", is_folder=True)
    clean_art_file = _clean_export_segment(artist, car_safe=car_safe, max_len=40, fallback="Artist", is_folder=False)
    clean_alb_file = _clean_export_segment(album, car_safe=car_safe, max_len=35, fallback="Album", is_folder=False)
    clean_title = _clean_export_segment(title, car_safe=car_safe, max_len=55, fallback="Track", is_folder=False)

    seq_num = int(item.get("playlist_seq") or idx)
    seq_prefix = f"{seq_num:0{seq_digits}d}"
    try:
        t_num_int = int(str(track_num).split("/")[0].strip())
        if t_num_int <= 0:
            raise ValueError("non-positive track number")
        t_num_prefix = f"{t_num_int:02d}"
    except Exception:
        t_num_prefix = _clean_export_segment(str(track_num), car_safe=car_safe, max_len=6, fallback=f"{idx:02d}")

    flat_track_prefix = f"{disc_num}-{t_num_prefix}" if is_multi_disc else t_num_prefix

    if pl_mode == "playlist_folder":
        pl_name = item.get("playlist_name") or "Playlist"
        clean_pl_dir = _clean_export_segment(pl_name, car_safe=car_safe, max_len=64, fallback="Playlist", is_folder=True)
        pl_total = int(item.get("playlist_total") or 0)
        pl_digits = 3 if pl_total >= 100 else 2
        pl_seq_prefix = f"{seq_num:0{pl_digits}d}"
        target_folder = dest_root / "Playlists" / clean_pl_dir
        base_stem = f"{pl_seq_prefix} - {clean_art_file} - {clean_title}"
    elif pl_mode == "artist_album":
        target_folder = dest_root / clean_art_folder / clean_alb_folder
        if is_multi_disc:
            target_folder = target_folder / f"CD {disc_num}"
        base_stem = f"{t_num_prefix} - {clean_title}"
    elif folder_structure == "flat":
        target_folder = dest_root
        if car_safe or from_playlist or is_extracted_video:
            base_stem = f"{seq_prefix} - {clean_art_file} - {clean_title}"
        else:
            base_stem = f"{clean_art_file} - {clean_alb_file} - {flat_track_prefix} - {clean_title}"
    elif folder_structure == "artist_album_combined":
        target_folder = dest_root / _clean_export_segment(f"{artist} - {album}", car_safe=car_safe, max_len=75, fallback="Album", is_folder=True)
        if is_multi_disc:
            target_folder = target_folder / f"CD {disc_num}"
        if car_safe and from_playlist:
            base_stem = f"{seq_prefix} - {clean_art_file} - {clean_title}"
        else:
            base_stem = f"{t_num_prefix} - {clean_title}"
    else:  # "artist_album_track"
        target_folder = dest_root / clean_art_folder / clean_alb_folder
        if is_multi_disc:
            target_folder = target_folder / f"CD {disc_num}"
        base_stem = f"{t_num_prefix} - {clean_title}"

    if car_safe and len(base_stem) > 80:
        base_stem = base_stem[:80].rstrip(" .-")

    return target_folder, base_stem
_WINDOWS_RESERVED_NAMES = (
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)

_CAR_CHAR_TRANSLATION = str.maketrans({
    "œ": "oe",
    "Œ": "Oe",
    "æ": "ae",
    "Æ": "Ae",
    "ß": "ss",
    "ø": "o",
    "Ø": "O",
    "đ": "d",
    "Đ": "D",
    "ł": "l",
    "Ł": "L",
    "’": "'",
    "‘": "'",
    "‛": "'",
    "´": "'",
    "`": "'",
    "“": "",
    "”": "",
    "«": "",
    "»": "",
    "„": "",
    "—": "-",
    "–": "-",
    "―": "-",
    "−": "-",
    "…": "...",
    "•": "-",
    "·": "-",
})


class _ExportCancelledError(Exception):
    """Levée en interne lorsqu'un sous-processus est interrompu suite à cancel_export()."""


def sanitize_filename(name: str, max_len: int = 180) -> str:
    """Nettoie un nom de fichier standard pour Windows et systèmes de fichiers exFAT/NTFS."""
    sanitized = re.sub(r'[\\/*?:"<>|\x00-\x1f]', "_", str(name or "")).strip().rstrip(" .")
    sanitized = re.sub(r"\s+", " ", sanitized)
    if max_len > 0 and len(sanitized) > max_len:
        sanitized = sanitized[:max_len].rstrip(" .")
    base_upper = sanitized.split(".", 1)[0].upper()
    if base_upper in _WINDOWS_RESERVED_NAMES:
        sanitized = f"_{sanitized}"
    return sanitized if sanitized else "Piste"


def sanitize_car_filename(name: str, max_len: int = 80, fallback: str = "Track") -> str:
    """
    Nettoie un nom de fichier ou de dossier pour une compatibilité maximale FAT32 / Autoradios OEM :
    - Translittération ASCII pure (accents, ligatures œ/æ/ß, apostrophes et tirets typographiques)
    - Suppression des emojis et caractères hors ASCII imprimable
    - Nettoyage des caractères interdits FAT32, points/espaces finaux et noms réservés DOS/Windows
    - Troncature sûre par segment (80 caractères par défaut)
    """
    raw = str(name or "").translate(_CAR_CHAR_TRANSLATION)
    decomposed = unicodedata.normalize("NFKD", raw)
    ascii_chars: List[str] = []
    for ch in decomposed:
        if unicodedata.combining(ch):
            continue
        code = ord(ch)
        if 32 <= code <= 126:
            ascii_chars.append(ch)
    s = "".join(ascii_chars)
    s = re.sub(r'[\\/*?:"<>|]', "_", s)
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"_+", "_", s)
    s = s.strip(" .")
    if max_len > 0 and len(s) > max_len:
        s = s[:max_len].rstrip(" .")
    base_upper = s.split(".", 1)[0].upper()
    if base_upper in _WINDOWS_RESERVED_NAMES:
        s = f"_{s}"
        if max_len > 0 and len(s) > max_len:
            s = s[:max_len].rstrip(" .")
    return s if s else fallback


def sanitize_car_tag_text(value: Any) -> str:
    """Nettoie les métadonnées ID3v2.3 pour autoradios (ligatures/ponctuation typographique, sans emojis)."""
    raw = str(value or "").translate(_CAR_CHAR_TRANSLATION)
    cleaned: List[str] = []
    for ch in raw:
        code = ord(ch)
        # Conserve Latin-1 (accents standards ID3v1/ID3v2.3 UTF-16) et exclut emojis / symboles exotiques
        if (32 <= code <= 126) or (0x00A0 <= code <= 0x00FF):
            cleaned.append(ch)
    return re.sub(r"\s+", " ", "".join(cleaned)).strip()


def _target_extension_for_format(fmt: str) -> str:
    f = (fmt or "mp3").strip().lower()
    if f in {"aac", "m4a"}:
        return ".m4a"
    if f in {"mp3", "ogg", "flac", "opus"}:
        return f".{f}"
    return ".mp3"


def _parse_bitrate_bps(bitrate: str, default_bps: int = 320_000) -> int:
    s = str(bitrate or "").strip().lower()
    m = re.match(r"^(\d+)\s*k", s)
    if m:
        return max(32_000, min(1_500_000, int(m.group(1)) * 1000))
    if s.isdigit():
        val = int(s)
        return val * 1000 if val < 2000 else val
    return default_bps


def list_removable_drives() -> List[Dict[str, Any]]:
    """
    Détecte les clés USB et supports amovibles prêts sous Windows via kernel32
    (GetLogicalDriveStringsW / GetDriveTypeW == DRIVE_REMOVABLE / GetVolumeInformationW).
    Retourne [] hors Windows ou en cas d'erreur.
    """
    if sys.platform != "win32":
        return []
    drives: List[Dict[str, Any]] = []
    kernel32 = getattr(ctypes, "windll", None)
    if kernel32 is None or not hasattr(kernel32, "kernel32"):
        return []
    k32 = kernel32.kernel32
    # SEM_FAILCRITICALERRORS évite toute boîte système Windows sur lecteur de carte SD vide
    prev_mode = k32.SetErrorMode(0x0001)
    try:
        buf = ctypes.create_unicode_buffer(512)
        length = k32.GetLogicalDriveStringsW(511, buf)
        if length <= 0:
            return []
        raw_drives = [d for d in ctypes.wstring_at(buf, length).split("\x00") if d]
        DRIVE_REMOVABLE = 2
        for drv in raw_drives:
            try:
                dtype = k32.GetDriveTypeW(ctypes.c_wchar_p(drv))
                if dtype != DRIVE_REMOVABLE:
                    continue
                vol_name = ctypes.create_unicode_buffer(261)
                fs_name = ctypes.create_unicode_buffer(261)
                serial = ctypes.c_ulong(0)
                max_comp = ctypes.c_ulong(0)
                flags = ctypes.c_ulong(0)
                ok = k32.GetVolumeInformationW(
                    ctypes.c_wchar_p(drv),
                    vol_name,
                    260,
                    ctypes.byref(serial),
                    ctypes.byref(max_comp),
                    ctypes.byref(flags),
                    fs_name,
                    260,
                )
                if not ok:
                    # Lecteur amovible sans média inséré
                    continue
                usage = shutil.disk_usage(drv)
                if usage.total <= 0:
                    continue
                drive_letter = drv.rstrip("\\/")
                label = (vol_name.value or "").strip() or "Clé USB"
                filesystem = (fs_name.value or "").strip()
                drives.append({
                    "path": drv,
                    "drive_letter": drive_letter,
                    "label": label,
                    "filesystem": filesystem,
                    "free_bytes": int(usage.free),
                    "total_bytes": int(usage.total),
                    "free_gb": round(usage.free / (1024 ** 3), 2),
                    "total_gb": round(usage.total / (1024 ** 3), 2),
                })
            except Exception:
                continue
    except Exception as e:
        logger.debug(f"Détection clés USB indisponible: {e}")
    finally:
        try:
            k32.SetErrorMode(prev_mode)
        except Exception:
            pass
    return drives


def is_removable_drive_path(path_obj: Path) -> bool:
    """Indique si le chemin cible pointe vers un lecteur amovible Windows (DRIVE_REMOVABLE)."""
    if sys.platform != "win32":
        return False
    try:
        resolved = Path(path_obj)
        drv = resolved.drive
        if not drv:
            drv = Path(os.path.abspath(str(path_obj))).drive
        if not drv:
            return False
        root = drv.rstrip("\\/") + "\\"
        k32 = ctypes.windll.kernel32
        return int(k32.GetDriveTypeW(ctypes.c_wchar_p(root))) == 2
    except Exception:
        return False


def get_default_desktop_export_dir(export_name: str = "") -> Path:
    """Retourne le dossier d'exportation par défaut sur le Bureau de l'utilisateur."""
    desktop = Path.home() / "Desktop"
    if not desktop.exists():
        user_profile = os.environ.get("USERPROFILE")
        if user_profile:
            alt = Path(user_profile) / "Desktop"
            if alt.exists():
                desktop = alt

    clean_name = sanitize_folder_name(export_name.strip()) if export_name.strip() else ""
    if clean_name and clean_name.lower() != "export soundstash":
        folder_name = f"Export SoundStash - {clean_name}".strip()
    else:
        folder_name = "Export SoundStash"
    return desktop / folder_name


def _convert_image_to_baseline_jpeg(
    src_img_path: Path,
    dest_jpg_path: Path,
    max_dim: Optional[int] = None,
    quality: int = 86,
) -> bool:
    """
    Convertit une image (PNG, JPEG progressif, WEBP...) en vrai JPEG baseline RGB
    (progressive=False), redimensionné optionnellement à max_dim×max_dim sans agrandissement.
    """
    try:
        from PIL import Image

        with Image.open(src_img_path) as im:
            if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
                bg = Image.new("RGB", im.size, (0, 0, 0))
                rgba = im.convert("RGBA")
                bg.paste(rgba, mask=rgba.split()[3])
                rgb = bg
            else:
                rgb = im.convert("RGB")

            if max_dim and max_dim > 0 and (rgb.width > max_dim or rgb.height > max_dim):
                resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
                rgb.thumbnail((max_dim, max_dim), resample)

            dest_jpg_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_jpg = dest_jpg_path.with_name(f".ss_cov_{os.getpid()}_{threading.get_ident()}.jpg")
            try:
                rgb.save(tmp_jpg, format="JPEG", quality=quality, progressive=False, optimize=False)
                os.replace(tmp_jpg, dest_jpg_path)
            finally:
                if tmp_jpg.exists():
                    try:
                        tmp_jpg.unlink()
                    except Exception:
                        pass
            return True
    except Exception as pil_err:
        logger.debug(f"Conversion Pillow cover échouée ({src_img_path}): {pil_err}")

    # Repli FFmpeg si Pillow échoue
    if Path(FFMPEG_PATH).is_file():
        tmp_jpg = dest_jpg_path.with_name(f".ss_cov_ff_{os.getpid()}_{threading.get_ident()}.jpg")
        try:
            vf = (
                f"scale='min({int(max_dim)},iw)':'min({int(max_dim)},ih)':force_original_aspect_ratio=decrease,"
                "scale=trunc(iw/2)*2:trunc(ih/2)*2"
                if (max_dim and max_dim > 0)
                else "scale=trunc(iw/2)*2:trunc(ih/2)*2"
            )
            cmd = [
                str(FFMPEG_PATH), "-y", "-i", str(src_img_path),
                "-frames:v", "1", "-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-q:v", "4",
                "-vf", vf, str(tmp_jpg),
            ]
            res = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=20,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
            if res.returncode == 0 and tmp_jpg.is_file() and tmp_jpg.stat().st_size > 0:
                os.replace(tmp_jpg, dest_jpg_path)
                return True
        except Exception:
            pass
        finally:
            if tmp_jpg.exists():
                try:
                    tmp_jpg.unlink()
                except Exception:
                    pass
    return False


def _find_source_cover_file(album_dir: Optional[Path]) -> Optional[Path]:
    if not album_dir or not album_dir.exists() or not album_dir.is_dir():
        return None
    for cn in ("cover.jpg", "cover.jpeg", "cover.png", "folder.jpg", "folder.png", "album.jpg", "front.jpg"):
        cp = album_dir / cn
        if cp.is_file():
            return cp
    for ext in ("*.jpg", "*.jpeg", "*.png"):
        for img in album_dir.glob(ext):
            if img.is_file() and not img.name.startswith("."):
                return img
    return None


def _is_critical_storage_error(exc: BaseException, dest_root: Path) -> Optional[str]:
    """Détecte une erreur critique de disque plein (ENOSPC) ou de clé USB débranchée."""
    msg_low = str(exc or "").lower()
    if "no space left on device" in msg_low or "disk full" in msg_low or "espace insuffisant" in msg_low:
        return "Espace disque insuffisant sur le support de destination (clé USB pleine)."

    if isinstance(exc, OSError):
        err_no = getattr(exc, "errno", None)
        win_err = getattr(exc, "winerror", None)
        if err_no == errno.ENOSPC or win_err in (112, 39):
            return "Espace disque insuffisant sur le support de destination (clé USB pleine)."
        if err_no in (errno.ENODEV, errno.ENXIO, errno.EROFS) or win_err in (21, 55, 1167, 1006, 161, 15, 19):
            if win_err == 19 or err_no == errno.EROFS:
                return "Le support de destination est protégé en écriture."
            return "Le support de destination n'est plus accessible (clé USB débranchée)."

    try:
        anchor = Path(dest_root.anchor) if dest_root.anchor else dest_root
        if not anchor.exists():
            return "Le support de destination n'est plus accessible (clé USB débranchée)."
    except Exception:
        return "Le support de destination n'est plus accessible."
    return None


class ExportManager:
    """Gestionnaire singleton d'exportation USB / Externe & Baladeur."""

    def __init__(self):
        self.lock = threading.Lock()
        self._procs_lock = threading.Lock()
        self._active_procs: Set[subprocess.Popen] = set()

        self.is_running = False
        self.cancel_requested = False
        self.worker_thread: Optional[threading.Thread] = None

        self.status = "idle"  # idle | running | cancelling | completed | error | cancelled
        self.export_name = ""
        self.destination_dir = ""
        self.profile = "autoradio"
        self.total_items = 0
        self.processed_items = 0
        self.current_item_title = ""
        self.current_item_artist = ""
        self.percent = 0.0
        self.errors: List[str] = []
        self.audio_exported_count = 0
        self.video_exported_count = 0
        self.skipped_count = 0
        self.removed_obsolete_count = 0
        self.playlists_generated_count = 0
        self.start_time: float = 0.0
        self.elapsed_sec: float = 0.0
        self.last_error_message: str = ""
        self.critical_abort_reason: str = ""
        self.max_workers = min(max(2, (os.cpu_count() or 4)), 8)
        self._last_notify_time: float = 0.0

        self.broadcast_callback: Optional[Callable[[dict], Any]] = None

    def set_broadcast_callback(self, cb: Callable[[dict], Any]):
        self.broadcast_callback = cb

    def _notify_progress(self):
        """Envoie l'état courant via le callback WebSocket s'il est configuré."""
        if not self.broadcast_callback:
            return
        payload = {
            "type": "export_progress",
            "data": self.get_status(),
        }
        try:
            res = self.broadcast_callback(payload)
            if asyncio.iscoroutine(res):
                try:
                    loop = asyncio.get_event_loop()
                    if loop.is_running():
                        asyncio.run_coroutine_threadsafe(res, loop)
                except Exception:
                    pass
        except Exception as e:
            logger.debug(f"Erreur notification progress export: {e}")

    def _throttled_notify_progress(self, min_interval: float = 0.08):
        """Envoie l'état courant avec un intervalle minimum pour fluidifier le WebSocket."""
        now = time.time()
        should_send = False
        with self.lock:
            if self.cancel_requested or not self.is_running:
                return
            should_send = (now - self._last_notify_time >= min_interval) or (self.processed_items >= self.total_items)
            if should_send:
                self._last_notify_time = now
        if should_send:
            self._notify_progress()

    def get_status(self) -> Dict[str, Any]:
        """Retourne un instantané de l'état d'export."""
        with self.lock:
            elapsed = time.time() - self.start_time if (self.is_running and self.start_time > 0) else self.elapsed_sec
            return {
                "is_running": self.is_running,
                "status": self.status,
                "profile": self.profile,
                "export_name": self.export_name,
                "destination_dir": self.destination_dir,
                "total_items": self.total_items,
                "processed_items": self.processed_items,
                "max_workers": getattr(self, "max_workers", 1),
                "current_item_title": self.current_item_title,
                "current_item_artist": self.current_item_artist,
                "percent": round(self.percent, 1),
                "errors": list(self.errors),
                "errors_count": len(self.errors),
                "audio_exported_count": self.audio_exported_count,
                "video_exported_count": self.video_exported_count,
                "skipped_count": self.skipped_count,
                "removed_obsolete_count": self.removed_obsolete_count,
                "playlists_generated_count": self.playlists_generated_count,
                "elapsed_sec": round(elapsed, 1),
                "last_error_message": self.last_error_message,
            }

    def _terminate_active_subprocesses(self):
        """Termine immédiatement tous les sous-processus FFmpeg en cours."""
        with self._procs_lock:
            procs = list(self._active_procs)
        for proc in procs:
            try:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=1.5)
                    except Exception:
                        proc.kill()
            except Exception:
                pass

    def cancel_export(self) -> bool:
        """Demande l'arrêt immédiat de la tâche d'export en cours et tue les processus FFmpeg actifs."""
        with self.lock:
            if not self.is_running:
                return False
            self.cancel_requested = True
            self.status = "cancelling"
            logger.info("Annulation demandée pour l'exportation.")
        self._terminate_active_subprocesses()
        self._notify_progress()
        return True

    @staticmethod
    def _norm_path_key(raw_path: Any) -> str:
        """Normalise un chemin pour un dédoublonnage fiable (Windows/POSIX, casse, séparateurs)."""
        if not raw_path:
            return ""
        try:
            return os.path.normcase(os.path.normpath(str(Path(raw_path).resolve())))
        except Exception:
            return os.path.normcase(os.path.normpath(str(raw_path)))

    @staticmethod
    def _extract_item_path(item: Dict[str, Any]) -> str:
        """Extrait le chemin disque d'un élément de playlist (audio ou vidéo)."""
        if not isinstance(item, dict):
            return ""
        p = item.get("path") or item.get("filepath") or item.get("rel_path") or ""
        if not p and (item.get("thumbnail_url") or item.get("cover_url")):
            import urllib.parse

            target = item.get("thumbnail_url") or item.get("cover_url") or ""
            if "path=" in target:
                try:
                    p = urllib.parse.unquote(target.split("path=")[1].split("&")[0])
                except Exception:
                    p = ""
        if not p and item.get("album_path") and item.get("filename"):
            p = str(Path(item["album_path"]) / item["filename"])
        return str(p or "").strip()

    def _build_library_lookups(
        self,
    ) -> Tuple[Dict[str, Any], Dict[str, Tuple[Any, Any, int]], Dict[str, Dict[str, Any]]]:
        """Construit des index de recherche rapide par dossier album, par piste audio et par vidéo."""
        albums_by_path: Dict[str, Any] = {}
        tracks_by_path: Dict[str, Tuple[Any, Any, int]] = {}
        videos_by_path: Dict[str, Dict[str, Any]] = {}
        try:
            for alb in library_indexer.get_all_albums():
                alb_key = self._norm_path_key(getattr(alb, "path", ""))
                if alb_key:
                    albums_by_path[alb_key] = alb
                for idx, trk in enumerate(getattr(alb, "tracks", None) or [], start=1):
                    t_fp = getattr(trk, "filepath", None) or getattr(trk, "path", None)
                    if not t_fp and getattr(alb, "path", None) and getattr(trk, "filename", None):
                        t_fp = str(Path(alb.path) / trk.filename)
                    if t_fp:
                        t_key = self._norm_path_key(t_fp)
                        if t_key:
                            tracks_by_path[t_key] = (alb, trk, idx)
        except Exception as e:
            logger.debug(f"Index lookup audio export indisponible: {e}")

        try:
            v_cache = getattr(video_indexer, "_cache", None)
            cached_videos = v_cache.get("videos", []) if isinstance(v_cache, dict) else []
            for vid in cached_videos:
                if isinstance(vid, dict) and vid.get("filepath"):
                    v_key = self._norm_path_key(vid["filepath"])
                    if v_key:
                        videos_by_path[v_key] = vid
        except Exception:
            pass
        return albums_by_path, tracks_by_path, videos_by_path

    @staticmethod
    def _parse_duration_sec(val: Any) -> int:
        if not val:
            return 0
        if isinstance(val, (int, float)):
            return max(0, int(round(val)))
        s = str(val).strip()
        if ":" in s:
            parts = s.split(":")
            try:
                if len(parts) == 2:
                    return max(0, int(parts[0]) * 60 + int(float(parts[1])))
                if len(parts) == 3:
                    return max(0, int(parts[0]) * 3600 + int(parts[1]) * 60 + int(float(parts[2])))
            except Exception:
                return 0
        try:
            return max(0, int(round(float(s))))
        except Exception:
            return 0

    def _resolve_single_track(
        self,
        path_obj: Path,
        raw: Dict[str, Any],
        albums_by_path: Dict[str, Any],
        tracks_by_path: Dict[str, Tuple[Any, Any, int]],
    ) -> Dict[str, Any]:
        """Résout une piste audio individuelle avec ses métadonnées et sa durée."""
        t_str = str(path_obj)
        t_key = self._norm_path_key(path_obj)
        parent_dir = path_obj.parent

        alb_meta = None
        t_meta = None
        indexed_idx = None
        if t_key in tracks_by_path:
            alb_meta, t_meta, indexed_idx = tracks_by_path[t_key]
        else:
            p_key = self._norm_path_key(parent_dir)
            if p_key in albums_by_path:
                alb_meta = albums_by_path[p_key]
            elif parent_dir.parent:
                gp_key = self._norm_path_key(parent_dir.parent)
                if gp_key in albums_by_path:
                    alb_meta = albums_by_path[gp_key]

        fast_tags: Dict[str, Any] = {}
        if t_meta is None and (not (raw.get("title") and raw.get("artist")) or not raw.get("album")):
            try:
                fast_tags = extract_audio_tags_fast(path_obj) or {}
            except Exception:
                fast_tags = {}

        # Consultation légère SQLite pour récupérer le vrai track_number / album / artist si absent de l'index mémoire
        db_row: Dict[str, Any] = {}
        if t_meta is None or not getattr(t_meta, "track_number", None):
            try:
                from backend.db import get_db

                db_inst = get_db()
                norm_db_path = os.path.normpath(t_str)
                conn = db_inst.get_connection()
                r = conn.execute(
                    "SELECT title, artist, album, album_artist, year, genre, track_number, disc_number, disc_total, duration FROM tracks WHERE path = ? OR LOWER(path) = LOWER(?) LIMIT 1",
                    (norm_db_path, norm_db_path),
                ).fetchone()
                if r is not None:
                    db_row = dict(r)
            except Exception:
                db_row = {}

        mutagen_tags: Dict[str, Any] = {}
        need_mutagen_track_num = not (
            (t_meta is not None and getattr(t_meta, "track_number", None))
            or db_row.get("track_number")
            or raw.get("track_num")
            or raw.get("track_number")
        )
        if need_mutagen_track_num:
            try:
                import mutagen

                mf = mutagen.File(str(path_obj), easy=True)
                if mf:
                    for key_m in ("tracknumber", "album", "artist", "albumartist", "title", "date", "genre"):
                        vals = mf.get(key_m)
                        if vals:
                            mutagen_tags[key_m] = str(vals[0]).strip()
            except Exception:
                mutagen_tags = {}

        title = (
            (getattr(t_meta, "title", None) if t_meta else None)
            or db_row.get("title")
            or raw.get("title")
            or fast_tags.get("title")
            or mutagen_tags.get("title")
            or re.sub(r"^\s*\d{1,3}[\s.\-_]+", "", path_obj.stem).strip()
            or path_obj.stem
        )
        artist = (
            (getattr(t_meta, "artist", None) if t_meta else None)
            or (getattr(alb_meta, "artist", None) if alb_meta else None)
            or db_row.get("album_artist")
            or db_row.get("artist")
            or raw.get("artist")
            or fast_tags.get("artist")
            or mutagen_tags.get("albumartist")
            or mutagen_tags.get("artist")
            or (parent_dir.parent.name if parent_dir and parent_dir.parent else "Artiste Inconnu")
        )
        album = (
            (getattr(alb_meta, "album", None) or getattr(alb_meta, "title", None) if alb_meta else None)
            or db_row.get("album")
            or raw.get("album")
            or raw.get("album_title")
            or fast_tags.get("album")
            or mutagen_tags.get("album")
            or (parent_dir.name if parent_dir else "Album Inconnu")
        )
        year = str(
            (getattr(alb_meta, "year", "") if alb_meta else "")
            or db_row.get("year")
            or raw.get("year")
            or fast_tags.get("year")
            or mutagen_tags.get("date")
            or ""
        )
        genre = (
            (getattr(alb_meta, "genre", "") if alb_meta else "")
            or db_row.get("genre")
            or raw.get("genre")
            or fast_tags.get("genre")
            or mutagen_tags.get("genre")
            or ""
        )

        duration_sec = (
            (getattr(t_meta, "duration_sec", None) if t_meta else None)
            or self._parse_duration_sec(db_row.get("duration"))
            or self._parse_duration_sec(raw.get("duration_sec") or raw.get("duration") or raw.get("duration_seconds"))
            or int(fast_tags.get("duration_sec") or 0)
        )

        def _parse_pos_track_num(val: Any) -> Optional[int]:
            if val is None or val == "":
                return None
            try:
                num = int(str(val).split("/")[0].strip())
                return num if num > 0 else None
            except Exception:
                return None

        track_num = (
            _parse_pos_track_num(getattr(t_meta, "track_number", None) if t_meta is not None else None)
            or _parse_pos_track_num(db_row.get("track_number"))
            or _parse_pos_track_num(raw.get("track_num") or raw.get("track_number"))
            or _parse_pos_track_num(mutagen_tags.get("tracknumber"))
            or _parse_pos_track_num(indexed_idx)
        )
        if not track_num:
            m = re.match(r"^\s*(\d{1,3})[\s.\-_]+", path_obj.stem)
            if m:
                parsed_prefix = int(m.group(1))
                if parsed_prefix > 0:
                    track_num = parsed_prefix
        if not track_num:
            track_num = 1

        from backend.library_indexer import _infer_disc_from_dir_name
        dir_disc_num = _infer_disc_from_dir_name(parent_dir.name) if parent_dir else None
        disc_num = (
            dir_disc_num
            or _parse_pos_track_num(getattr(t_meta, "disc_number", None) if t_meta is not None else None)
            or _parse_pos_track_num(db_row.get("disc_number"))
            or _parse_pos_track_num(raw.get("disc_number"))
            or _parse_pos_track_num(fast_tags.get("disc_number"))
            or 1
        )
        disc_tot = (
            _parse_pos_track_num(getattr(t_meta, "disc_total", None) if t_meta is not None else None)
            or _parse_pos_track_num(db_row.get("disc_total"))
            or _parse_pos_track_num(raw.get("disc_total"))
            or _parse_pos_track_num(fast_tags.get("disc_total"))
            or 1
        )

        is_in_disc_subdir = bool(parent_dir and DISC_SUBFOLDER_RE.match(parent_dir.name))
        album_path = (
            str(getattr(alb_meta, "path", ""))
            if (alb_meta and getattr(alb_meta, "path", None))
            else (
                str(parent_dir.parent)
                if (is_in_disc_subdir and parent_dir.parent.is_dir())
                else (str(parent_dir) if parent_dir.is_dir() else None)
            )
        )

        return {
            "source_path": t_str,
            "source_key": t_key,
            "export_key": t_key,
            "item_type": "track",
            "title": title,
            "artist": artist,
            "album": album,
            "year": year,
            "genre": genre,
            "track_num": track_num,
            "disc_number": disc_num,
            "disc_total": max(disc_num, disc_tot),
            "is_multi_disc": bool(is_in_disc_subdir or disc_num > 1 or disc_tot > 1),
            "duration_sec": int(duration_sec or 0),
            "album_path": album_path,
            "from_playlist": bool(raw.get("from_playlist", False)),
            "playlist_seq": raw.get("playlist_seq"),
            "playlist_export_mode": raw.get("playlist_export_mode"),
            "playlist_id": raw.get("playlist_id"),
            "playlist_name": raw.get("playlist_name"),
            "playlist_total": raw.get("playlist_total"),
        }

    def resolve_playlist_for_export(self, playlist_id: str) -> Optional[Dict[str, Any]]:
        """Résout une playlist utilisateur (hybride audio + vidéo) en éléments exportables avec taille estimée."""
        from backend.playlist_manager import playlist_manager

        pl = playlist_manager.get_playlist(playlist_id)
        if not pl:
            return None

        stats: Dict[str, Any] = {"missing_count": 0, "missing_files": [], "duplicates_skipped": 0}
        resolved_items = self._resolve_items(
            [{"type": "playlist", "id": playlist_id, "playlist_id": playlist_id, "path": f"playlist:{playlist_id}"}],
            export_all_library=False,
            stats_out=stats,
        )

        audio_count = sum(1 for it in resolved_items if it.get("item_type") == "track")
        video_count = sum(1 for it in resolved_items if it.get("item_type") == "video")
        total_bytes = 0
        for it in resolved_items:
            try:
                src = Path(it.get("source_path", ""))
                if src.is_file():
                    total_bytes += src.stat().st_size
            except Exception:
                pass

        return {
            "playlist_id": pl.get("id", playlist_id),
            "name": pl.get("name", "Playlist"),
            "description": pl.get("description", ""),
            "is_smart": bool(pl.get("is_smart", False)),
            "cover_url": pl.get("cover_url") or pl.get("cover_collage") or "",
            "total_items": len(resolved_items),
            "audio_count": audio_count,
            "video_count": video_count,
            "missing_count": stats["missing_count"],
            "missing_files": stats["missing_files"],
            "duplicates_skipped": stats["duplicates_skipped"],
            "estimated_size_bytes": total_bytes,
            "estimated_size_mb": round(total_bytes / (1024 * 1024), 1),
            "items": resolved_items,
        }

    @staticmethod
    def _estimate_item_output_bytes(
        item: Dict[str, Any],
        src_size: int,
        audio_mode: str,
        audio_format: str,
        bitrate_bps: int,
        video_mode: str,
        car_safe: bool,
    ) -> int:
        item_type = item.get("item_type", "track")
        dur_sec = int(item.get("duration_sec") or 0)
        fmt = (audio_format or "mp3").lower()
        src_ext = Path(item.get("source_path", "")).suffix.lower()

        if item_type == "video":
            if video_mode != "extract_audio":
                return src_size
            # Extraction audio d'un clip vidéo selon le format/bitrate cible
            if fmt == "flac":
                return int((dur_sec * 850_000) / 8) + 45 * 1024 if dur_sec > 0 else max(512_000, int(src_size * 0.25))
            if dur_sec > 0:
                return int((dur_sec * bitrate_bps) / 8) + 45 * 1024
            # Heuristique sur MP4 vidéo quand la durée n'est pas indexée (~12% du flux A/V)
            return max(256_000, int(src_size * (bitrate_bps / 2_500_000)))

        # Piste audio
        will_copy_raw = (audio_mode == "copy") and (not car_safe)
        if will_copy_raw:
            return src_size

        eff_fmt = "mp3" if (car_safe and audio_mode == "copy") else fmt
        if eff_fmt == "flac":
            if src_ext == ".flac":
                return src_size
            if src_ext == ".wav":
                return int(src_size * 0.60)
            return int((dur_sec * 850_000) / 8) + 45 * 1024 if dur_sec > 0 else int(src_size * 2.6)

        if dur_sec > 0:
            return int((dur_sec * bitrate_bps) / 8) + 45 * 1024

        # Repli sans durée connue : ratio réaliste selon le format source (FLAC/WAV vs lossy)
        if src_ext == ".wav":
            est_dur = src_size / 176_400.0
            return int((est_dur * bitrate_bps) / 8) + 45 * 1024
        if src_ext == ".flac":
            est_dur = src_size / 110_000.0
            return int((est_dur * bitrate_bps) / 8) + 45 * 1024
        return int(src_size * (bitrate_bps / 256_000.0))

    @staticmethod
    def _inspect_destination_storage(destination_dir: str) -> Dict[str, Any]:
        """
        Vérifie l'accessibilité réelle du dossier/lecteur de destination SANS jamais
        basculer silencieusement sur USERPROFILE (C:) si la clé cible est absente.
        """
        raw_dest = (destination_dir or "").strip()
        dest_path = Path(raw_dest) if raw_dest else get_default_desktop_export_dir()

        try:
            # Si un lecteur Windows explicite est fourni (ex: Z:\...), vérifier sa racine d'abord
            if dest_path.drive:
                drive_root = Path(dest_path.drive + "\\")
                if not drive_root.exists():
                    return {
                        "valid": False,
                        "free_bytes": 0,
                        "total_bytes": 0,
                        "is_removable": False,
                        "resolved_destination": str(dest_path),
                        "error": f"Lecteur {dest_path.drive} introuvable ou débranché.",
                    }

            target_check_dir = dest_path
            guard = 0
            while not target_check_dir.exists() and target_check_dir.parent != target_check_dir and guard < 40:
                target_check_dir = target_check_dir.parent
                guard += 1

            if not target_check_dir.exists():
                return {
                    "valid": False,
                    "free_bytes": 0,
                    "total_bytes": 0,
                    "is_removable": False,
                    "resolved_destination": str(dest_path),
                    "error": "Dossier de destination inaccessible.",
                }

            usage = shutil.disk_usage(str(target_check_dir))
            return {
                "valid": True,
                "free_bytes": int(usage.free),
                "total_bytes": int(usage.total),
                "is_removable": is_removable_drive_path(target_check_dir),
                "resolved_destination": str(dest_path),
                "error": "",
            }
        except Exception as e:
            return {
                "valid": False,
                "free_bytes": 0,
                "total_bytes": 0,
                "is_removable": False,
                "resolved_destination": str(dest_path),
                "error": f"Destination inaccessible : {e}",
            }

    def estimate_selection(
        self,
        items: List[Dict[str, Any]],
        export_all_library: bool = False,
        destination_dir: str = "",
        audio_mode: str = "copy",
        audio_format: str = "mp3",
        audio_bitrate: str = "320k",
        video_mode: str = "copy",
        car_safe: bool = False,
        playlist_export_modes: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """Calcule le nombre d'éléments, la taille estimée après conversion et l'espace libre réel."""
        stats: Dict[str, Any] = {"missing_count": 0, "missing_files": [], "duplicates_skipped": 0}
        resolved_items = self._resolve_items(
            items,
            export_all_library,
            stats_out=stats,
            playlist_export_modes=playlist_export_modes,
        )
        total_items = len(resolved_items)
        audio_count = sum(1 for it in resolved_items if it.get("item_type") == "track")
        video_count = sum(1 for it in resolved_items if it.get("item_type") == "video")

        bitrate_bps = _parse_bitrate_bps(audio_bitrate, 320_000)
        source_bytes = 0
        estimated_bytes = 0
        for it in resolved_items:
            src = Path(it.get("source_path", ""))
            try:
                if src.is_file():
                    s_sz = src.stat().st_size
                    source_bytes += s_sz
                    estimated_bytes += self._estimate_item_output_bytes(
                        item=it,
                        src_size=s_sz,
                        audio_mode=audio_mode,
                        audio_format=audio_format,
                        bitrate_bps=bitrate_bps,
                        video_mode=video_mode,
                        car_safe=car_safe,
                    )
            except Exception:
                pass

        dest_info = self._inspect_destination_storage(destination_dir)
        dest_valid = bool(dest_info["valid"])
        free_bytes = int(dest_info["free_bytes"])
        total_disk_bytes = int(dest_info["total_bytes"])

        safety_margin = min(32 * 1024 * 1024, max(1 * 1024 * 1024, int(estimated_bytes * 0.03))) if estimated_bytes > 0 else 0
        has_enough_space = bool(dest_valid and (free_bytes >= (estimated_bytes + safety_margin)))

        return {
            "total_items": total_items,
            "audio_count": audio_count,
            "video_count": video_count,
            "missing_count": stats["missing_count"],
            "duplicates_skipped": stats["duplicates_skipped"],
            "source_size_bytes": source_bytes,
            "estimated_size_bytes": estimated_bytes,
            "estimated_size_mb": round(estimated_bytes / (1024 * 1024), 1),
            "estimated_size_gb": round(estimated_bytes / (1024 ** 3), 2),
            "destination_valid": dest_valid,
            "destination_error": dest_info["error"],
            "destination_is_removable": dest_info["is_removable"],
            "destination_free_bytes": free_bytes,
            "destination_free_gb": round(free_bytes / (1024 ** 3), 2),
            "destination_total_bytes": total_disk_bytes,
            "destination_total_gb": round(total_disk_bytes / (1024 ** 3), 2),
            "has_enough_space": has_enough_space,
            "resolved_destination": dest_info["resolved_destination"],
        }

    def _resolve_items(
        self,
        items: List[Dict[str, Any]],
        export_all_library: bool,
        stats_out: Optional[Dict[str, Any]] = None,
        playlists_out: Optional[List[Dict[str, Any]]] = None,
        playlist_export_modes: Optional[Dict[str, str]] = None,
    ) -> List[Dict[str, Any]]:
        """Résout la liste complète des pistes et vidéos à partir des sélections (albums, morceaux, vidéos, playlists)."""
        resolved: List[Dict[str, Any]] = []
        seen_paths: Dict[str, Dict[str, Any]] = {}
        pl_modes = normalize_playlist_export_modes(playlist_export_modes)

        def _record_missing(label: str):
            if stats_out is not None:
                stats_out["missing_count"] = stats_out.get("missing_count", 0) + 1
                if isinstance(stats_out.get("missing_files"), list) and len(stats_out["missing_files"]) < 50:
                    stats_out["missing_files"].append(label)

        def _record_dup():
            if stats_out is not None:
                stats_out["duplicates_skipped"] = stats_out.get("duplicates_skipped", 0) + 1

        if export_all_library:
            try:
                all_albums = library_indexer.get_all_albums()
                for alb in all_albums:
                    alb_path = Path(alb.path)
                    if not alb_path.exists():
                        continue
                    alb_title = getattr(alb, "album", None) or getattr(alb, "title", None) or alb_path.name
                    alb_artist = getattr(alb, "artist", None) or "Artiste Inconnu"
                    alb_year = str(getattr(alb, "year", "") or "")
                    alb_genre = getattr(alb, "genre", "") or ""

                    tracks_meta_map = {}
                    tracks_rel_map = {}
                    for t in (alb.tracks or []):
                        if hasattr(t, "filename") and t.filename:
                            tracks_meta_map[t.filename.lower()] = t
                        if getattr(t, "rel_path", ""):
                            tracks_rel_map[t.rel_path.replace("\\", "/").lower()] = t

                    audio_files = [f for f in alb_path.rglob("*") if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                    audio_files.sort(key=lambda x: str(x).lower())

                    for idx, track_file in enumerate(audio_files, start=1):
                        f_str = str(track_file)
                        f_key = self._norm_path_key(track_file)
                        if f_key not in seen_paths:
                            try:
                                rel_k = str(track_file.relative_to(alb_path)).replace("\\", "/").lower()
                            except Exception:
                                rel_k = track_file.name.lower()
                            t_meta = tracks_rel_map.get(rel_k) or tracks_meta_map.get(track_file.name.lower())
                            t_title = (getattr(t_meta, "title", None) if t_meta else None) or track_file.stem
                            t_dur = int(getattr(t_meta, "duration_sec", None) or 0) if t_meta else 0
                            dir_d = _infer_disc_from_dir_name(track_file.parent.name)
                            d_num = dir_d or (getattr(t_meta, "disc_number", None) if t_meta else None) or 1
                            d_tot = (getattr(t_meta, "disc_total", None) if t_meta else None) or 1
                            is_sub_d = bool(track_file.parent != alb_path and DISC_SUBFOLDER_RE.match(track_file.parent.name))
                            m_trk = re.match(r"^\s*(\d{1,3})[\s.\-_]+", track_file.stem)
                            parsed_tnum = int(m_trk.group(1)) if m_trk else None
                            entry = {
                                "source_path": f_str,
                                "source_key": f_key,
                                "export_key": f_key,
                                "item_type": "track",
                                "title": t_title,
                                "artist": alb_artist,
                                "album": alb_title,
                                "year": alb_year,
                                "genre": alb_genre,
                                "track_num": (getattr(t_meta, "track_number", None) if t_meta else None) or parsed_tnum or idx,
                                "disc_number": max(1, int(d_num)),
                                "disc_total": max(1, int(d_tot), int(d_num)),
                                "is_multi_disc": bool(is_sub_d or d_num > 1 or d_tot > 1),
                                "duration_sec": t_dur,
                                "album_path": str(alb_path),
                                "from_playlist": False,
                                "playlist_seq": None,
                                "playlist_export_mode": None,
                            }
                            seen_paths[f_key] = entry
                            resolved.append(entry)
                        else:
                            _record_dup()
            except Exception as e:
                logger.error(f"Erreur lors de la résolution de toute la bibliothèque pour export: {e}")
            album_groups_all: Dict[str, List[Dict[str, Any]]] = {}
            for it in resolved:
                if it.get("item_type") != "track":
                    continue
                grp_key = (
                    str(it.get("album_path") or "").strip().lower()
                    or f"{str(it.get('artist') or '').strip().lower()}::{str(it.get('album') or '').strip().lower()}"
                )
                album_groups_all.setdefault(grp_key, []).append(it)
            for grp_items in album_groups_all.values():
                discs_in_grp = {max(1, int(it.get("disc_number") or 1)) for it in grp_items}
                if len(discs_in_grp) > 1 or any(bool(it.get("is_multi_disc")) for it in grp_items):
                    for it in grp_items:
                        it["is_multi_disc"] = True
            return resolved

        albums_by_path, tracks_by_path, videos_by_path = self._build_library_lookups()

        def _append_resolved_entry(raw_entry: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            raw_type = (raw_entry.get("type") or "track").lower()
            raw_path = self._extract_item_path(raw_entry)
            if not raw_path:
                _record_missing(raw_entry.get("title") or "Élément sans chemin")
                return None

            path_obj = Path(raw_path)
            if not path_obj.exists():
                logger.warning(f"[Export] Fichier introuvable ignoré : {raw_path}")
                _record_missing(raw_entry.get("title") or path_obj.name)
                return None

            if raw_type == "album":
                try:
                    alb_key = self._norm_path_key(path_obj)
                    alb_meta = albums_by_path.get(alb_key)
                    alb_title = (
                        (getattr(alb_meta, "album", None) or getattr(alb_meta, "title", None) or raw_entry.get("title") or path_obj.name)
                        if alb_meta
                        else (raw_entry.get("title") or path_obj.name)
                    )
                    alb_artist = getattr(alb_meta, "artist", None) or raw_entry.get("artist") or "Artiste Inconnu"
                    alb_year = str(getattr(alb_meta, "year", "") or raw_entry.get("year") or "")
                    alb_genre = getattr(alb_meta, "genre", "") or raw_entry.get("genre") or ""

                    audio_files = [f for f in path_obj.rglob("*") if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                    audio_files.sort(key=lambda x: str(x).lower())

                    tracks_meta_map = {}
                    if alb_meta and alb_meta.tracks:
                        for t in alb_meta.tracks:
                            if hasattr(t, "filename") and t.filename:
                                tracks_meta_map[t.filename.lower()] = t

                    for idx, f in enumerate(audio_files, start=1):
                        f_str = str(f)
                        f_key = self._norm_path_key(f)
                        if f_key not in seen_paths:
                            t_meta = tracks_meta_map.get(f.name.lower())
                            t_title = getattr(t_meta, "title", "") if t_meta else ""
                            if not t_title:
                                t_title = re.sub(r"^\s*\d{1,3}[\s.\-_]+", "", f.stem).strip() or f.stem
                            t_dur = int(getattr(t_meta, "duration_sec", None) or 0) if t_meta else 0
                            entry = {
                                "source_path": f_str,
                                "source_key": f_key,
                                "export_key": f_key,
                                "item_type": "track",
                                "title": t_title,
                                "artist": alb_artist,
                                "album": alb_title,
                                "year": alb_year,
                                "genre": alb_genre,
                                "track_num": (getattr(t_meta, "track_number", None) if t_meta else None) or idx,
                                "duration_sec": t_dur,
                                "album_path": str(path_obj),
                                "from_playlist": False,
                                "playlist_seq": None,
                                "playlist_export_mode": None,
                            }
                            seen_paths[f_key] = entry
                            resolved.append(entry)
                        else:
                            _record_dup()
                except Exception as e:
                    logger.warning(f"Impossible de lire l'album {path_obj} pour export: {e}")
                return None

            is_video_file = raw_type == "video" or path_obj.suffix.lower() in VIDEO_EXTENSIONS
            if is_video_file:
                v_str = str(path_obj)
                v_key = self._norm_path_key(path_obj)
                v_pl_mode = raw_entry.get("playlist_export_mode")
                v_pl_id = raw_entry.get("playlist_id")
                v_dedup_key = f"pl_folder:{v_pl_id}:{v_key}" if (v_pl_mode == "playlist_folder" and v_pl_id) else v_key
                if v_dedup_key in seen_paths:
                    _record_dup()
                    return seen_paths[v_dedup_key]
                v_idx_meta = videos_by_path.get(v_key) or {}
                v_dur = (
                    self._parse_duration_sec(raw_entry.get("duration_sec") or raw_entry.get("duration") or raw_entry.get("duration_seconds"))
                    or self._parse_duration_sec(v_idx_meta.get("duration_sec") or v_idx_meta.get("duration_seconds") or v_idx_meta.get("duration_str"))
                )
                v_title = raw_entry.get("title") or v_idx_meta.get("title") or path_obj.stem
                v_artist = raw_entry.get("artist") or v_idx_meta.get("artist") or "Artiste Inconnu"
                entry = {
                    "source_path": v_str,
                    "source_key": v_key,
                    "export_key": v_dedup_key,
                    "item_type": "video",
                    "title": v_title,
                    "artist": v_artist,
                    "album": raw_entry.get("album") or "Vidéos",
                    "year": str(raw_entry.get("year") or ""),
                    "genre": str(raw_entry.get("genre") or ""),
                    "track_num": raw_entry.get("playlist_seq") or 1,
                    "duration_sec": v_dur,
                    "album_path": None,
                    "from_playlist": bool(raw_entry.get("from_playlist", False)),
                    "playlist_seq": raw_entry.get("playlist_seq"),
                    "playlist_export_mode": v_pl_mode,
                    "playlist_id": v_pl_id,
                    "playlist_name": raw_entry.get("playlist_name"),
                    "playlist_total": raw_entry.get("playlist_total"),
                }
                seen_paths[v_dedup_key] = entry
                resolved.append(entry)
                return entry

            # Piste audio individuelle
            t_key = self._norm_path_key(path_obj)
            t_pl_mode = raw_entry.get("playlist_export_mode")
            t_pl_id = raw_entry.get("playlist_id")
            t_dedup_key = f"pl_folder:{t_pl_id}:{t_key}" if (t_pl_mode == "playlist_folder" and t_pl_id) else t_key
            if t_dedup_key in seen_paths:
                _record_dup()
                return seen_paths[t_dedup_key]
            entry = self._resolve_single_track(path_obj, raw_entry, albums_by_path, tracks_by_path)
            entry["export_key"] = t_dedup_key
            seen_paths[t_dedup_key] = entry
            resolved.append(entry)
            return entry

        for raw in items:
            if not isinstance(raw, dict):
                continue
            raw_type = (raw.get("type") or "track").lower()
            if raw_type == "playlist":
                pl_id = str(raw.get("playlist_id") or raw.get("id") or "").strip()
                if not pl_id:
                    raw_p = str(raw.get("path") or "").strip()
                    if raw_p.startswith("playlist:"):
                        pl_id = raw_p[len("playlist:"):]
                if not pl_id:
                    continue
                try:
                    from backend.playlist_manager import playlist_manager

                    pl_data = playlist_manager.get_playlist(pl_id)
                except Exception as e:
                    logger.warning(f"[Export] Impossible de charger la playlist {pl_id} : {e}")
                    continue
                if not pl_data:
                    logger.warning(f"[Export] Playlist introuvable ignorée : {pl_id}")
                    continue

                pl_name = str(pl_data.get("name") or raw.get("title") or "Playlist").strip() or "Playlist"
                explicit_pl_mode = pl_modes.get(pl_id)
                if not explicit_pl_mode:
                    raw_inline_mode = str(raw.get("export_mode") or "").strip().lower()
                    if raw_inline_mode in VALID_PLAYLIST_EXPORT_MODES:
                        explicit_pl_mode = raw_inline_mode

                # Pré-filtrer les éléments valides pour connaître le nombre exact (padding 2 vs 3 chiffres >= 100)
                valid_pl_rows: List[Tuple[Dict[str, Any], str, str]] = []
                for pl_item in (pl_data.get("items") or []):
                    if not isinstance(pl_item, dict):
                        continue
                    pl_item_type = (pl_item.get("type") or "audio").lower()
                    cand_path = self._extract_item_path(pl_item)
                    if not cand_path or not Path(cand_path).exists():
                        _record_missing(pl_item.get("title") or (Path(cand_path).name if cand_path else "Élément sans chemin"))
                        continue
                    valid_pl_rows.append((pl_item, pl_item_type, cand_path))

                pl_total_count = len(valid_pl_rows)
                pl_entries: List[Dict[str, Any]] = []
                seq_counter = 0
                for pl_item, pl_item_type, cand_path in valid_pl_rows:
                    seq_counter += 1
                    res_entry = _append_resolved_entry({
                        "type": "video" if pl_item_type == "video" else "track",
                        "path": cand_path,
                        "title": pl_item.get("title"),
                        "artist": pl_item.get("artist"),
                        "album": pl_item.get("album") or pl_item.get("album_title"),
                        "year": pl_item.get("year"),
                        "genre": pl_item.get("genre"),
                        "duration": pl_item.get("duration") or pl_item.get("duration_seconds") or pl_item.get("duration_str"),
                        "track_num": pl_item.get("track_num") or pl_item.get("track_number"),
                        "from_playlist": True,
                        "playlist_seq": seq_counter,
                        "playlist_export_mode": explicit_pl_mode,
                        "playlist_id": pl_id,
                        "playlist_name": pl_name,
                        "playlist_total": pl_total_count,
                    })
                    if res_entry is not None:
                        res_entry["in_any_playlist"] = True
                        pl_entries.append({
                            "source_key": res_entry["source_key"],
                            "export_key": res_entry.get("export_key") or res_entry["source_key"],
                            "title": res_entry.get("title") or "Piste",
                            "artist": res_entry.get("artist") or "Artiste",
                            "duration_sec": int(res_entry.get("duration_sec") or 0),
                        })

                if playlists_out is not None and pl_entries:
                    playlists_out.append({
                        "id": pl_id,
                        "name": pl_name,
                        "mode": explicit_pl_mode,
                        "entries": pl_entries,
                    })
            else:
                _append_resolved_entry(raw)

        # Propager le drapeau is_multi_disc à toutes les pistes d'un même album multi-disques
        # (garantit que le CD 1 d'un album 2 CDs est bien placé dans CD 1/ même si seule une piste du CD 2 porte disc_number=2)
        album_groups: Dict[str, List[Dict[str, Any]]] = {}
        for it in resolved:
            if it.get("item_type") != "track":
                continue
            grp_key = (
                str(it.get("album_path") or "").strip().lower()
                or f"{str(it.get('artist') or '').strip().lower()}::{str(it.get('album') or '').strip().lower()}"
            )
            album_groups.setdefault(grp_key, []).append(it)
        for grp_items in album_groups.values():
            discs_in_grp = {max(1, int(it.get("disc_number") or 1)) for it in grp_items}
            if len(discs_in_grp) > 1 or any(bool(it.get("is_multi_disc")) for it in grp_items):
                for it in grp_items:
                    it["is_multi_disc"] = True

        return resolved

    def start_export(self, config_payload: Dict[str, Any]) -> Dict[str, Any]:
        """Démarre le processus d'exportation dans un thread d'arrière-plan."""
        dest_dir_str = (config_payload.get("destination_dir") or "").strip()
        if dest_dir_str:
            dest_check = self._inspect_destination_storage(dest_dir_str)
            if not dest_check["valid"]:
                return {"success": False, "detail": dest_check["error"] or "Dossier de destination inaccessible."}

        with self.lock:
            if self.is_running:
                return {"success": False, "detail": "Une tâche d'exportation est déjà en cours d'exécution."}

            self.is_running = True
            self.cancel_requested = False
            self.status = "running"
            self.profile = str(config_payload.get("profile") or "autoradio").strip().lower()
            self.export_name = (config_payload.get("export_name") or "Export SoundStash").strip()

            if dest_dir_str:
                # Écriture directe (Option B) dans le dossier choisi (ex: E:\) sans sous-dossier enveloppe
                self.destination_dir = str(Path(dest_dir_str))
            else:
                self.destination_dir = str(get_default_desktop_export_dir(self.export_name))

            self.processed_items = 0
            self.total_items = 0
            self.percent = 0.0
            self.errors = []
            self.audio_exported_count = 0
            self.video_exported_count = 0
            self.skipped_count = 0
            self.removed_obsolete_count = 0
            self.playlists_generated_count = 0
            self.start_time = time.time()
            self.elapsed_sec = 0.0
            self.last_error_message = ""
            self.critical_abort_reason = ""

        self.worker_thread = threading.Thread(
            target=self._run_export_worker,
            args=(config_payload,),
            daemon=True,
            name="ExportWorker",
        )
        self.worker_thread.start()

        self._notify_progress()
        return {
            "success": True,
            "export_name": self.export_name,
            "destination_dir": self.destination_dir,
        }

    @staticmethod
    def _load_usb_manifest(dest_root: Path) -> Dict[str, Any]:
        manifest_path = dest_root / USB_MANIFEST_FILENAME
        if not manifest_path.is_file():
            return {"version": 1, "files": {}, "playlists": [], "covers": []}
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {
                    "version": int(data.get("version") or 1),
                    "files": data.get("files") if isinstance(data.get("files"), dict) else {},
                    "playlists": data.get("playlists") if isinstance(data.get("playlists"), list) else [],
                    "covers": data.get("covers") if isinstance(data.get("covers"), list) else [],
                }
        except Exception as e:
            logger.debug(f"Manifeste USB illisible ou absent ({manifest_path}): {e}")
        return {"version": 1, "files": {}, "playlists": [], "covers": []}

    @staticmethod
    def _cleanup_obsolete_manifest_entries(
        dest_root: Path,
        old_manifest: Dict[str, Any],
        new_files: Dict[str, Any],
        new_playlists: List[str],
        new_covers: List[str],
    ) -> int:
        """
        Supprime uniquement les anciens fichiers créés par SoundStash (présents dans old_manifest)
        qui ne figurent plus dans le nouvel export. Ne touche JAMAIS aux fichiers personnels tiers.
        """
        removed = 0
        try:
            root_resolved = dest_root.resolve()
        except Exception:
            return 0

        old_rel_set = (
            set((old_manifest.get("files") or {}).keys())
            | set(old_manifest.get("playlists") or [])
            | set(old_manifest.get("covers") or [])
        )
        new_rel_set = set(new_files.keys()) | set(new_playlists) | set(new_covers)
        obsolete = old_rel_set - new_rel_set

        dirs_to_check: Set[Path] = set()
        for rel_posix in obsolete:
            if not rel_posix or rel_posix == USB_MANIFEST_FILENAME:
                continue
            try:
                cand = (dest_root / Path(rel_posix)).resolve()
                if not cand.is_relative_to(root_resolved) or cand == root_resolved:
                    continue
                if cand.is_file():
                    cand.unlink()
                    removed += 1
                    if cand.parent != root_resolved:
                        dirs_to_check.add(cand.parent)
            except Exception as e:
                logger.debug(f"Impossible de purger l'ancien fichier exporté '{rel_posix}': {e}")

        # Nettoyage discret des sous-dossiers devenus vides (sans jamais supprimer dest_root)
        for d in sorted(dirs_to_check, key=lambda p: len(p.parts), reverse=True):
            cur = d
            while cur != root_resolved and cur.is_relative_to(root_resolved):
                try:
                    if cur.is_dir() and not any(cur.iterdir()):
                        cur.rmdir()
                        cur = cur.parent
                    else:
                        break
                except Exception:
                    break
        return removed

    def _run_export_worker(self, config_payload: Dict[str, Any]):
        """Exécution multithreadée sécurisée de l'exportation USB / Externe."""
        dest_root = Path(self.destination_dir)
        is_removable = is_removable_drive_path(dest_root)

        raw_workers = config_payload.get("workers")
        cpu_cores = os.cpu_count() or 4
        if raw_workers:
            computed_workers = max(1, int(raw_workers))
        elif is_removable:
            # Plafond strict à 2 workers sur clé USB amovible pour préserver le débit FAT32/flash
            computed_workers = 2
        else:
            computed_workers = min(max(2, cpu_cores), 8)
        self.max_workers = computed_workers

        profile = str(config_payload.get("profile") or "custom").strip().lower()
        car_safe = bool(config_payload.get("car_safe", profile == "autoradio"))
        incremental = bool(config_payload.get("incremental", True))
        normalize_volume = bool(config_payload.get("normalize_volume", False))

        audio_mode = str(config_payload.get("audio_mode") or ("convert" if car_safe else "copy")).lower()
        audio_format = str(config_payload.get("audio_format") or "mp3").lower()
        audio_bitrate = str(config_payload.get("audio_bitrate") or "320k")
        video_mode = str(config_payload.get("video_mode") or ("extract_audio" if car_safe else "copy")).lower()
        folder_structure = str(config_payload.get("folder_structure") or ("flat" if car_safe else "artist_album_track")).lower()
        copy_cover_art = bool(config_payload.get("copy_cover_art", True))
        generate_playlist = bool(config_payload.get("generate_playlist", True))
        raw_items = config_payload.get("items", [])
        export_all_library = bool(config_payload.get("export_all_library", False))
        playlist_export_modes = normalize_playlist_export_modes(config_payload.get("playlist_export_modes"))

        if profile == "autoradio":
            car_safe = True
            audio_mode = "convert"
            audio_format = "mp3"
            audio_bitrate = "320k"
            video_mode = "extract_audio"
            folder_structure = "flat"

        logger.info(
            f"Démarrage exportation vers '{self.destination_dir}' "
            f"(profil={profile}, car_safe={car_safe}, incrémental={incremental}, loudnorm={normalize_volume}, "
            f"removable={is_removable}, workers={self.max_workers})"
        )

        resolve_stats: Dict[str, Any] = {"missing_count": 0, "missing_files": [], "duplicates_skipped": 0}
        playlist_specs: List[Dict[str, Any]] = []
        resolved_items = self._resolve_items(
            raw_items,
            export_all_library,
            stats_out=resolve_stats,
            playlists_out=playlist_specs,
            playlist_export_modes=playlist_export_modes,
        )
        if resolve_stats["missing_count"] > 0:
            logger.warning(f"[Export] {resolve_stats['missing_count']} fichier(s) introuvable(s) ignoré(s) lors de la résolution.")

        with self.lock:
            self.total_items = len(resolved_items)

        if self.total_items == 0:
            with self.lock:
                self.is_running = False
                self.status = "error"
                self.last_error_message = "Aucun élément valide à exporter n'a été trouvé."
            self._notify_progress()
            return

        try:
            dest_root.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            with self.lock:
                self.is_running = False
                self.status = "error"
                self.last_error_message = f"Impossible d'accéder au dossier de destination : {e}"
            self._notify_progress()
            return

        old_manifest = self._load_usb_manifest(dest_root)
        old_manifest_files: Dict[str, Any] = old_manifest.get("files") or {}
        new_manifest_files: Dict[str, Dict[str, Any]] = {}
        new_manifest_covers: List[str] = []
        manifest_lock = threading.Lock()

        copied_covers_folders: Set[str] = set()
        copied_covers_lock = threading.Lock()
        cover_cache_lock = threading.Lock()
        normalized_cover_cache: Dict[str, Optional[Path]] = {}

        # Pour la génération .m3u / .m3u8 : source_key -> (rel_posix_path, item_dict)
        exported_audio_by_key: Dict[str, Tuple[str, Dict[str, Any]]] = {}
        ordered_audio_tracks: List[Tuple[int, str, Dict[str, Any]]] = []
        playlist_lock = threading.Lock()

        seen_dest_files: Set[str] = set()
        seen_dest_lock = threading.Lock()

        seq_digits = max(3, len(str(self.total_items)))

        def _get_prepared_cover(album_path_str: Optional[str], src_media_path: Path, is_video_src: bool, temp_cache_dir: Path) -> Optional[Path]:
            cache_key = ""
            src_cover: Optional[Path] = None
            if album_path_str:
                cache_key = f"alb:{album_path_str}|car={int(car_safe)}"
                src_cover = _find_source_cover_file(Path(album_path_str))
            elif is_video_src:
                for ext in (".jpg", ".jpeg", ".png"):
                    cand = src_media_path.with_suffix(ext)
                    if cand.is_file():
                        cache_key = f"vid:{cand}|car={int(car_safe)}"
                        src_cover = cand
                        break

            if not cache_key or src_cover is None:
                return None

            with cover_cache_lock:
                if cache_key in normalized_cover_cache:
                    return normalized_cover_cache[cache_key]

            out_cov = temp_cache_dir / f"cov_{abs(hash(cache_key))}.jpg"
            ok = _convert_image_to_baseline_jpeg(
                src_img_path=src_cover,
                dest_jpg_path=out_cov,
                max_dim=500 if car_safe else None,
                quality=86,
            )
            res_cov = out_cov if (ok and out_cov.is_file()) else None
            with cover_cache_lock:
                normalized_cover_cache[cache_key] = res_cov
            return res_cov

        with tempfile.TemporaryDirectory(prefix="soundstash_export_cov_") as temp_cov_dir_str:
            temp_cov_dir = Path(temp_cov_dir_str)

            def _process_item(idx: int, item: Dict[str, Any]):
                if self.cancel_requested:
                    return

                item_type = item.get("item_type", "track")
                src_path = Path(item.get("source_path", ""))
                src_key = item.get("source_key") or self._norm_path_key(src_path)
                export_key = item.get("export_key") or src_key
                title = item.get("title") or src_path.stem
                artist = item.get("artist") or "Artiste Inconnu"
                album = item.get("album") or "Album Inconnu"
                track_num = item.get("track_num", idx)
                album_path = item.get("album_path")
                from_playlist = bool(item.get("from_playlist", False))
                pl_mode = item.get("playlist_export_mode")

                with self.lock:
                    self.current_item_title = title
                    self.current_item_artist = artist

                if not src_path.is_file():
                    err_msg = f"Fichier source introuvable : {src_path.name}"
                    logger.warning(err_msg)
                    with self.lock:
                        self.errors.append(err_msg)
                        self.processed_items += 1
                        self.percent = (self.processed_items / self.total_items) * 100.0
                    self._throttled_notify_progress()
                    return

                tmp_file: Optional[Path] = None
                try:
                    src_stat = src_path.stat()
                    is_video_copy = (item_type == "video") and (video_mode != "extract_audio")

                    if is_video_copy:
                        target_ext = src_path.suffix.lower()
                        target_folder, base_stem = compute_video_copy_target_path(
                            dest_root=dest_root,
                            item=item,
                            idx=idx,
                            folder_structure=folder_structure,
                            car_safe=car_safe,
                            target_ext=target_ext,
                        )
                        target_folder.mkdir(parents=True, exist_ok=True)
                        target_file = target_folder / f"{base_stem}{target_ext}"
                        with seen_dest_lock:
                            if str(target_file).lower() in seen_dest_files:
                                target_file = target_folder / f"{base_stem}_{idx}{target_ext}"
                            seen_dest_files.add(str(target_file).lower())

                        rel_posix = target_file.relative_to(dest_root).as_posix()
                        export_sig = f"video_copy|{target_ext}"

                        if incremental and target_file.is_file():
                            d_stat = target_file.stat()
                            prev = old_manifest_files.get(rel_posix)
                            can_skip = False
                            if (
                                isinstance(prev, dict)
                                and prev.get("source_key") == src_key
                                and int(prev.get("source_size", -1)) == src_stat.st_size
                                and abs(float(prev.get("source_mtime", 0.0)) - src_stat.st_mtime) < 1.0
                                and prev.get("export_sig") == export_sig
                                and d_stat.st_size > 0
                                and d_stat.st_size == int(prev.get("dest_size", d_stat.st_size))
                            ):
                                can_skip = True
                            elif prev is None and d_stat.st_size == src_stat.st_size and d_stat.st_size > 0:
                                can_skip = True

                            if can_skip:
                                with manifest_lock:
                                    new_manifest_files[rel_posix] = {
                                        "source_key": src_key,
                                        "source_size": src_stat.st_size,
                                        "source_mtime": src_stat.st_mtime,
                                        "export_sig": export_sig,
                                        "dest_size": d_stat.st_size,
                                    }
                                with self.lock:
                                    self.skipped_count += 1
                                    self.video_exported_count += 1
                                return

                        tmp_file = target_folder / f".ss_tmp_{idx}_{threading.get_ident()}{target_ext}"
                        shutil.copy2(src_path, tmp_file)
                        os.replace(tmp_file, target_file)
                        final_sz = target_file.stat().st_size
                        with manifest_lock:
                            new_manifest_files[rel_posix] = {
                                "source_key": src_key,
                                "source_size": src_stat.st_size,
                                "source_mtime": src_stat.st_mtime,
                                "export_sig": export_sig,
                                "dest_size": final_sz,
                            }
                        with self.lock:
                            self.video_exported_count += 1
                        return

                    # -------------------------------------------------------------
                    # TRAITEMENT AUDIO (Piste audio OU Clip vidéo en extract_audio)
                    # -------------------------------------------------------------
                    is_extracted_video = item_type == "video"
                    will_copy_raw = (not is_extracted_video) and (audio_mode == "copy") and (not car_safe) and (not normalize_volume)
                    eff_fmt = "mp3" if (car_safe and audio_mode == "copy") else audio_format
                    target_ext = src_path.suffix.lower() if will_copy_raw else _target_extension_for_format(eff_fmt)

                    seq_num = int(item.get("playlist_seq") or idx)
                    target_folder, base_stem = compute_audio_target_path(
                        dest_root=dest_root,
                        item=item,
                        idx=idx,
                        seq_digits=seq_digits,
                        folder_structure=folder_structure,
                        car_safe=car_safe,
                    )

                    target_folder.mkdir(parents=True, exist_ok=True)
                    target_file = target_folder / f"{base_stem}{target_ext}"
                    with seen_dest_lock:
                        if str(target_file).lower() in seen_dest_files:
                            target_file = target_folder / f"{base_stem}_{idx}{target_ext}"
                        seen_dest_files.add(str(target_file).lower())

                    rel_posix = target_file.relative_to(dest_root).as_posix()
                    export_sig = (
                        f"copy|{target_ext}"
                        if will_copy_raw
                        else f"convert|{eff_fmt}|{audio_bitrate}|car={int(car_safe)}|norm={int(normalize_volume)}"
                    )

                    skipped_this = False
                    if incremental and target_file.is_file():
                        d_stat = target_file.stat()
                        prev = old_manifest_files.get(rel_posix)
                        if (
                            isinstance(prev, dict)
                            and prev.get("source_key") == src_key
                            and int(prev.get("source_size", -1)) == src_stat.st_size
                            and abs(float(prev.get("source_mtime", 0.0)) - src_stat.st_mtime) < 1.0
                            and prev.get("export_sig") == export_sig
                            and d_stat.st_size > 0
                            and d_stat.st_size == int(prev.get("dest_size", d_stat.st_size))
                        ):
                            skipped_this = True
                        elif prev is None and will_copy_raw and d_stat.st_size == src_stat.st_size and d_stat.st_size > 0:
                            skipped_this = True

                        if skipped_this:
                            with manifest_lock:
                                new_manifest_files[rel_posix] = {
                                    "source_key": src_key,
                                    "source_size": src_stat.st_size,
                                    "source_mtime": src_stat.st_mtime,
                                    "export_sig": export_sig,
                                    "dest_size": d_stat.st_size,
                                }
                            with playlist_lock:
                                exported_audio_by_key[export_key] = (rel_posix, item)
                                if export_key == src_key:
                                    exported_audio_by_key[src_key] = (rel_posix, item)
                                ordered_audio_tracks.append((idx, rel_posix, item))
                            with self.lock:
                                self.skipped_count += 1
                                self.audio_exported_count += 1

                    if not skipped_this:
                        tmp_file = target_folder / f".ss_tmp_{idx}_{threading.get_ident()}{target_ext}"
                        if will_copy_raw:
                            shutil.copy2(src_path, tmp_file)
                        else:
                            ext_cover = _get_prepared_cover(
                                album_path_str=album_path,
                                src_media_path=src_path,
                                is_video_src=is_extracted_video,
                                temp_cache_dir=temp_cov_dir,
                            )
                            use_seq_tag = (
                                pl_mode == "playlist_folder"
                                or (pl_mode is None and car_safe and (from_playlist or folder_structure == "flat"))
                            )
                            self._convert_audio_ffmpeg(
                                src_path=src_path,
                                dest_path=tmp_file,
                                fmt=eff_fmt,
                                bitrate=audio_bitrate,
                                meta=item,
                                car_safe=car_safe,
                                normalize_volume=normalize_volume,
                                is_video_source=is_extracted_video,
                                external_cover_jpg=ext_cover,
                                seq_track_num=seq_num if use_seq_tag else None,
                            )

                        if self.cancel_requested:
                            raise _ExportCancelledError()

                        os.replace(tmp_file, target_file)
                        final_sz = target_file.stat().st_size

                        with manifest_lock:
                            new_manifest_files[rel_posix] = {
                                "source_key": src_key,
                                "source_size": src_stat.st_size,
                                "source_mtime": src_stat.st_mtime,
                                "export_sig": export_sig,
                                "dest_size": final_sz,
                            }
                        with playlist_lock:
                            exported_audio_by_key[export_key] = (rel_posix, item)
                            if export_key == src_key:
                                exported_audio_by_key[src_key] = (rel_posix, item)
                            ordered_audio_tracks.append((idx, rel_posix, item))
                        with self.lock:
                            self.audio_exported_count += 1

                    # Copie de cover.jpg réelle (JPEG baseline) à la racine du dossier d'album (remonte hors de CD <N>/)
                    allow_cover_folder = (pl_mode == "artist_album") or (pl_mode != "playlist_folder" and folder_structure != "flat")
                    cover_target_dir = (
                        target_folder.parent
                        if (DISC_SUBFOLDER_RE.match(target_folder.name) and target_folder.parent != dest_root)
                        else target_folder
                    )
                    if copy_cover_art and album_path and allow_cover_folder and cover_target_dir != dest_root:
                        folder_key = str(cover_target_dir).lower()
                        should_copy_cover = False
                        with copied_covers_lock:
                            if folder_key not in copied_covers_folders:
                                copied_covers_folders.add(folder_key)
                                should_copy_cover = True
                        if should_copy_cover:
                            cov_rel = (cover_target_dir / "cover.jpg").relative_to(dest_root).as_posix()
                            if incremental and (cover_target_dir / "cover.jpg").is_file() and (cover_target_dir / "cover.jpg").stat().st_size > 0:
                                with manifest_lock:
                                    new_manifest_covers.append(cov_rel)
                            elif self._copy_album_cover_art(Path(album_path), cover_target_dir, car_safe=car_safe):
                                with manifest_lock:
                                    new_manifest_covers.append(cov_rel)

                except _ExportCancelledError:
                    return
                except Exception as item_err:
                    if self.cancel_requested:
                        return
                    crit_reason = _is_critical_storage_error(item_err, dest_root)
                    if crit_reason:
                        logger.error(f"[Export Critique] {crit_reason} ({item_err})")
                        with self.lock:
                            if not self.critical_abort_reason:
                                self.critical_abort_reason = crit_reason
                                self.last_error_message = crit_reason
                                self.errors.append(crit_reason)
                            self.cancel_requested = True
                        self._terminate_active_subprocesses()
                        return

                    err_msg = f"Erreur export '{title}' : {item_err}"
                    logger.error(err_msg)
                    with self.lock:
                        self.errors.append(err_msg)
                        if not self.last_error_message:
                            self.last_error_message = err_msg
                finally:
                    if tmp_file is not None and tmp_file.exists():
                        try:
                            tmp_file.unlink()
                        except Exception:
                            pass
                    with self.lock:
                        if not self.cancel_requested and self.is_running:
                            self.processed_items += 1
                            self.percent = (self.processed_items / self.total_items) * 100.0
                    self._throttled_notify_progress()

            executor = concurrent.futures.ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="ExportWorker")
            try:
                futures = [executor.submit(_process_item, idx, item) for idx, item in enumerate(resolved_items, start=1)]
                for _ in concurrent.futures.as_completed(futures):
                    if self.cancel_requested:
                        executor.shutdown(wait=True, cancel_futures=True)
                        break
                else:
                    executor.shutdown(wait=True)
            except Exception:
                executor.shutdown(wait=False, cancel_futures=True)
                raise

        # Arrêt critique (clé pleine / débranchée) ou annulation utilisateur
        if self.critical_abort_reason:
            with self.lock:
                self.status = "error"
                self.is_running = False
                self.elapsed_sec = time.time() - self.start_time
            self._notify_progress()
            return

        if self.cancel_requested:
            # Préserver atomiquement le manifeste partiel des pistes déjà copiées avant annulation
            if new_manifest_files:
                try:
                    merged_partial = dict(old_manifest_files)
                    merged_partial.update(new_manifest_files)
                    atomic_write_json(
                        dest_root / USB_MANIFEST_FILENAME,
                        {
                            "version": 1,
                            "profile_id": config_payload.get("profile_id"),
                            "updated_at": int(time.time()),
                            "profile": profile,
                            "car_safe": car_safe,
                            "files": merged_partial,
                            "playlists": old_manifest.get("playlists") or [],
                            "covers": list(set((old_manifest.get("covers") or []) + new_manifest_covers)),
                        },
                        indent=2,
                    )
                except Exception as mf_err:
                    logger.debug(f"Impossible d'écrire le manifeste partiel post-annulation : {mf_err}")
            with self.lock:
                self.status = "cancelled"
                self.is_running = False
                self.elapsed_sec = time.time() - self.start_time
            on_complete_cb = config_payload.get("_on_complete_cb")
            if callable(on_complete_cb):
                try:
                    on_complete_cb("cancelled")
                except Exception:
                    pass
            self._notify_progress()
            return

        # Génération des playlists (.m3u en mode car_safe, .m3u8 sinon — 1 fichier par playlist)
        new_manifest_playlists: List[str] = []
        if generate_playlist and ordered_audio_tracks:
            pl_ext = ".m3u" if car_safe else ".m3u8"
            used_pl_filenames: Set[str] = set()

            def _write_m3u_file(raw_name: str, entries_to_write: List[Tuple[str, str, str, int]]) -> Optional[str]:
                if not entries_to_write:
                    return None
                clean_pl = (
                    sanitize_car_filename(raw_name, max_len=64, fallback="Playlist")
                    if car_safe
                    else (sanitize_filename(raw_name, max_len=120) or "Playlist")
                )
                cand_name = f"{clean_pl}{pl_ext}"
                suffix_i = 2
                while cand_name.lower() in used_pl_filenames:
                    cand_name = f"{clean_pl} ({suffix_i}){pl_ext}"
                    suffix_i += 1
                used_pl_filenames.add(cand_name.lower())

                m3u_path = dest_root / cand_name
                tmp_m3u = dest_root / f".ss_pl_{os.getpid()}_{suffix_i}.tmp"
                disp_pl_title = sanitize_car_filename(raw_name, max_len=80, fallback="Playlist") if car_safe else raw_name
                try:
                    with open(tmp_m3u, "w", encoding="utf-8", newline="\n") as f:
                        f.write("#EXTM3U\n")
                        f.write(f"#PLAYLIST:{disp_pl_title}\n")
                        for rel_track, art_txt, tit_txt, dur_s in entries_to_write:
                            d_val = int(dur_s) if int(dur_s or 0) > 0 else -1
                            d_art = sanitize_car_filename(art_txt, max_len=60, fallback="Artist") if car_safe else art_txt
                            d_tit = sanitize_car_filename(tit_txt, max_len=80, fallback="Track") if car_safe else tit_txt
                            f.write(f"#EXTINF:{d_val},{d_art} - {d_tit}\n")
                            f.write(f"{rel_track}\n")
                    os.replace(tmp_m3u, m3u_path)
                    return m3u_path.relative_to(dest_root).as_posix()
                except Exception as pl_err:
                    logger.warning(f"Impossible de créer la playlist {m3u_path}: {pl_err}")
                    return None
                finally:
                    if tmp_m3u.exists():
                        try:
                            tmp_m3u.unlink()
                        except Exception:
                            pass

            if playlist_specs:
                for pl_spec in playlist_specs:
                    spec_rows: List[Tuple[str, str, str, int]] = []
                    for ent in pl_spec.get("entries", []):
                        mapped = exported_audio_by_key.get(ent.get("export_key") or ent["source_key"]) or exported_audio_by_key.get(ent["source_key"])
                        if mapped:
                            rel_p, it_meta = mapped
                            spec_rows.append((
                                rel_p,
                                ent.get("artist") or it_meta.get("artist") or "Artiste",
                                ent.get("title") or it_meta.get("title") or "Piste",
                                int(ent.get("duration_sec") or it_meta.get("duration_sec") or 0),
                            ))
                    written_rel = _write_m3u_file(pl_spec["name"], spec_rows)
                    if written_rel:
                        new_manifest_playlists.append(written_rel)

                # Si le panier contenait AUSSI des albums/pistes hors playlists, générer une playlist complémentaire
                standalone_tracks = [
                    (idx, rel_p, it)
                    for idx, rel_p, it in sorted(ordered_audio_tracks, key=lambda x: x[0])
                    if not it.get("in_any_playlist")
                ]
                if standalone_tracks:
                    st_rows = [
                        (rel_p, it.get("artist") or "Artiste", it.get("title") or "Piste", int(it.get("duration_sec") or 0))
                        for _, rel_p, it in standalone_tracks
                    ]
                    written_rel = _write_m3u_file(self.export_name or "Selection", st_rows)
                    if written_rel:
                        new_manifest_playlists.append(written_rel)
            else:
                ordered_audio_tracks.sort(key=lambda x: x[0])
                all_rows = [
                    (rel_p, it.get("artist") or "Artiste", it.get("title") or "Piste", int(it.get("duration_sec") or 0))
                    for _, rel_p, it in ordered_audio_tracks
                ]
                written_rel = _write_m3u_file(self.export_name or "Playlist SoundStash", all_rows)
                if written_rel:
                    new_manifest_playlists.append(written_rel)

        # Purge sécurisée des anciennes entrées du manifeste devenues obsolètes (uniquement si aucune erreur de fichier)
        delete_orphans_opt = config_payload.get("delete_orphans")
        should_purge_obsolete = incremental if delete_orphans_opt is None else bool(delete_orphans_opt)
        profile_id_opt = config_payload.get("profile_id")
        on_complete_cb = config_payload.get("_on_complete_cb")

        removed_obsolete = 0
        if should_purge_obsolete and len(self.errors) == 0 and not self.cancel_requested:
            removed_obsolete = self._cleanup_obsolete_manifest_entries(
                dest_root=dest_root,
                old_manifest=old_manifest,
                new_files=new_manifest_files,
                new_playlists=new_manifest_playlists,
                new_covers=new_manifest_covers,
            )

        # Enregistrement atomique du manifeste USB (.soundstash_usb_manifest.json)
        if new_manifest_files or new_manifest_playlists:
            try:
                merged_files = dict(new_manifest_files)
                # Préserver les anciennes entrées encore sur disque si erreurs, annulation ou delete_orphans=False
                if len(self.errors) > 0 or self.cancel_requested or not should_purge_obsolete:
                    for k, v in old_manifest_files.items():
                        if k not in merged_files and (dest_root / Path(k)).is_file():
                            merged_files[k] = v
                manifest_payload = {
                    "version": 1,
                    "profile_id": profile_id_opt,
                    "updated_at": int(time.time()),
                    "profile": profile,
                    "car_safe": car_safe,
                    "files": merged_files,
                    "playlists": new_manifest_playlists,
                    "covers": new_manifest_covers,
                }
                atomic_write_json(dest_root / USB_MANIFEST_FILENAME, manifest_payload, indent=2)
            except Exception as mf_err:
                logger.debug(f"Impossible d'écrire {USB_MANIFEST_FILENAME}: {mf_err}")

        with self.lock:
            self.processed_items = self.total_items
            self.percent = 100.0
            self.removed_obsolete_count = removed_obsolete
            self.playlists_generated_count = len(new_manifest_playlists)
            self.is_running = False
            self.status = "completed" if len(self.errors) < self.total_items else "error"
            self.elapsed_sec = time.time() - self.start_time

        if callable(on_complete_cb):
            try:
                on_complete_cb(self.status)
            except Exception:
                pass

        logger.info(
            f"Exportation terminée en {round(self.elapsed_sec, 1)}s ({self.max_workers} threads). "
            f"Audio: {self.audio_exported_count} (dont {self.skipped_count} déjà à jour), "
            f"Vidéo: {self.video_exported_count}, Obsolètes purgés: {removed_obsolete}, "
            f"Playlists: {len(new_manifest_playlists)}, Erreurs: {len(self.errors)}"
        )
        self._notify_progress()

    def _run_ffmpeg_subprocess(self, cmd: List[str], context_label: str = "FFmpeg"):
        """Exécute FFmpeg via Popen recensé pour permettre une annulation immédiate réelle."""
        if self.cancel_requested:
            raise _ExportCancelledError()

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        abort_immediately = False
        with self._procs_lock:
            if self.cancel_requested:
                abort_immediately = True
            else:
                self._active_procs.add(proc)
        if abort_immediately:
            try:
                proc.kill()
                proc.wait(timeout=1.5)
            except Exception:
                pass
            raise _ExportCancelledError()
        try:
            try:
                _, stderr_bytes = proc.communicate(timeout=300)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
                raise RuntimeError(f"{context_label} timeout (300s)")
            if self.cancel_requested:
                raise _ExportCancelledError()
            if proc.returncode != 0:
                err_details = (stderr_bytes or b"").decode("utf-8", errors="replace")[-360:]
                raise RuntimeError(f"{context_label} error code {proc.returncode}: {err_details}")
        finally:
            with self._procs_lock:
                self._active_procs.discard(proc)

    def _convert_audio_ffmpeg(
        self,
        src_path: Path,
        dest_path: Path,
        fmt: str,
        bitrate: str,
        meta: Dict[str, Any],
        car_safe: bool = False,
        normalize_volume: bool = False,
        is_video_source: bool = False,
        external_cover_jpg: Optional[Path] = None,
        seq_track_num: Optional[int] = None,
    ):
        """
        Transcode une piste audio (ou extrait l'audio d'un clip vidéo) avec FFmpeg :
        - Fix conteneur AAC -> .m4a (-movflags +faststart)
        - Mode car_safe : CBR, ID3v2.3 + ID3v1, pochette JPEG baseline <= 500x500
        - Option normalize_volume : filtre EBU R128 loudnorm (-14 LUFS)
        """
        eff_fmt = (fmt or "mp3").lower()
        codec_map = {
            "mp3": "libmp3lame",
            "aac": "aac",
            "m4a": "aac",
            "ogg": "libvorbis",
            "flac": "flac",
            "opus": "libopus",
        }
        codec = codec_map.get(eff_fmt, "libmp3lame")
        supports_embedded_cover = eff_fmt in {"mp3", "aac", "m4a", "flac"}
        use_external_cover = bool(supports_embedded_cover and external_cover_jpg and external_cover_jpg.is_file())

        cmd: List[str] = [
            str(FFMPEG_PATH),
            "-y",
            "-i",
            str(src_path),
        ]
        if use_external_cover:
            cmd.extend(["-i", str(external_cover_jpg)])

        # Mapping flux audio principal
        cmd.extend(["-map", "0:a:0"])

        # Mapping pochette
        if not supports_embedded_cover:
            cmd.append("-vn")
        elif use_external_cover:
            # external_cover_jpg est déjà normalisé en JPEG baseline (<= 500x500 si car_safe)
            cmd.extend(["-map", "1:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic"])
        elif is_video_source:
            # Ne jamais mapper le flux vidéo H.264/VP9 30fps d'un clip MP4 comme pochette
            cmd.append("-vn")
        elif car_safe:
            # Normalise toute pochette embarquée existante en JPEG baseline <= 500x500 (dimensions paires)
            cmd.extend([
                "-map", "0:v:0?",
                "-frames:v", "1",
                "-c:v", "mjpeg",
                "-pix_fmt", "yuvj420p",
                "-q:v", "4",
                "-vf", "scale='min(500,iw)':'min(500,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-disposition:v:0", "attached_pic",
            ])
        else:
            cmd.extend(["-map", "0:v:0?", "-c:v", "copy", "-disposition:v:0", "attached_pic"])

        if normalize_volume:
            cmd.extend(["-af", "loudnorm=I=-14:TP=-1.5:LRA=11"])

        cmd.extend(["-c:a", codec])
        if car_safe and eff_fmt == "mp3":
            cmd.extend(["-ar", "44100", "-ac", "2"])

        if eff_fmt in {"mp3", "aac", "m4a", "opus"}:
            cmd.extend(["-b:a", bitrate])
        elif eff_fmt == "ogg":
            q = "6" if "192" in bitrate else ("8" if ("256" in bitrate or "320" in bitrate) else "4")
            cmd.extend(["-qscale:a", q])

        tag_clean = sanitize_car_tag_text if car_safe else (lambda v: str(v or "").strip())
        t_title = tag_clean(meta.get("title", ""))
        t_artist = tag_clean(meta.get("artist", ""))
        t_album = tag_clean(meta.get("album", ""))
        t_year = tag_clean(meta.get("year", ""))
        t_genre = tag_clean(meta.get("genre", ""))
        t_track = seq_track_num if seq_track_num is not None else meta.get("track_num")

        cmd.extend([
            "-map_metadata", "0",
            "-metadata", f"title={t_title}",
            "-metadata", f"artist={t_artist}",
            "-metadata", f"album={t_album}",
        ])
        if t_year:
            cmd.extend(["-metadata", f"date={t_year}"])
        if t_genre:
            cmd.extend(["-metadata", f"genre={t_genre}"])
        if t_track:
            cmd.extend(["-metadata", f"track={t_track}"])

        if eff_fmt == "mp3":
            cmd.extend(["-id3v2_version", "3", "-write_id3v1", "1"])
        elif eff_fmt in {"aac", "m4a"}:
            cmd.extend(["-movflags", "+faststart", "-f", "ipod"])

        cmd.append(str(dest_path))
        self._run_ffmpeg_subprocess(cmd, context_label="FFmpeg")

    def _copy_album_cover_art(self, album_dir: Path, target_folder: Path, car_safe: bool = False) -> bool:
        """Convertit/copie la pochette d'album en vrai JPEG baseline cover.jpg dans target_folder."""
        src_cov = _find_source_cover_file(album_dir)
        if src_cov is None:
            return False
        dest_cov = target_folder / "cover.jpg"
        return _convert_image_to_baseline_jpeg(
            src_img_path=src_cov,
            dest_jpg_path=dest_cov,
            max_dim=500 if car_safe else None,
            quality=86,
        )


# Instance singleton globale
export_manager = ExportManager()
