import asyncio
import json
import os
import re
import shutil
import threading
import uuid
import time
import tempfile
import atexit
from datetime import datetime
from pathlib import Path
from typing import Callable, Optional
from backend.config import (
    YT_DLP_PATH, FFMPEG_PATH, TEMP_DOWNLOAD_DIR,
    config, get_effective_cookies_file, save_cached_cookies_verification
)
from backend.tagger import (
    uniformize_album, get_album_info, consolidate_album_cover,
    AUDIO_EXTENSIONS, safe_rmtree, is_empty_or_na, is_playlist_url, sanitize_folder_name,
    clean_artist_name, invalidate_album_cache, parse_track_filename, get_track_metadata,
    sync_album_cover_to_tracks
)

VIDEO_EXTENSIONS = {".mp4", ".mkv", ".webm"}
ALL_MEDIA_EXTENSIONS = AUDIO_EXTENSIONS | VIDEO_EXTENSIONS
STAGING_DIR_NAME = ".downloading"
RESERVED_TEMP_SUBDIRS = {"_external", "_hors_analyse", "updates", "previews", STAGING_DIR_NAME}
PARTIAL_DOWNLOAD_SUFFIXES = (".part", ".ytdl", ".temp", ".tmp")


def _is_valid_media_file(path: Path) -> bool:
    """Retourne True si le fichier est un média complet (exclut .part, .ytdl, .temp)."""
    if not path.is_file():
        return False
    name_low = path.name.lower()
    if any(name_low.endswith(suf) for suf in PARTIAL_DOWNLOAD_SUFFIXES) or ".part-" in name_low:
        return False
    return path.suffix.lower() in ALL_MEDIA_EXTENSIONS


def _clean_staging_partials(staging_root: Path) -> int:
    """Supprime les fichiers partiels (.part, .ytdl, .temp) dans un dossier de staging."""
    if not staging_root.exists():
        return 0
    removed = 0
    for f in list(staging_root.rglob("*")):
        if not f.is_file():
            continue
        name_low = f.name.lower()
        if any(name_low.endswith(suf) for suf in PARTIAL_DOWNLOAD_SUFFIXES) or ".part-" in name_low:
            try:
                f.unlink()
                removed += 1
            except Exception:
                pass
    return removed


def _get_downloaded_track_numbers(staging_root: Path) -> set[int]:
    """Retourne l'ensemble des numéros de pistes (> 0) réellement présents sur disque dans le staging."""
    nums: set[int] = set()
    if not staging_root.exists():
        return nums
    for f in staging_root.rglob("*"):
        if not _is_valid_media_file(f):
            continue
        num, _ = parse_track_filename(f.name)
        if num is not None and num > 0:
            nums.add(num)
            continue
        try:
            meta = get_track_metadata(f)
            tn = str(meta.get("track_number") or "").strip()
            m = re.match(r"^(\d+)", tn)
            if m:
                val = int(m.group(1))
                if val > 0:
                    nums.add(val)
        except Exception:
            pass
    return nums


def _build_expected_available_tracks(task: dict, task_is_playlist: bool) -> list[dict]:
    """Construit la liste des pistes disponibles (is_available=True + video_id) attendues pour une tâche YTM."""
    ytm_info = task.get("ytm_info")
    if not isinstance(ytm_info, dict):
        return []
    tracks = ytm_info.get("tracks") or []
    if not isinstance(tracks, list) or not tracks:
        return []

    expected: list[dict] = []
    seq = 0
    for idx, tr in enumerate(tracks, start=1):
        if not isinstance(tr, dict):
            continue
        if not tr.get("is_available") or not tr.get("video_id"):
            continue
        seq += 1
        if task_is_playlist:
            exp_num = seq
        else:
            raw_num = tr.get("track_number")
            try:
                exp_num = int(raw_num) if raw_num else idx
            except (TypeError, ValueError):
                exp_num = idx
        expected.append({
            "expected_num": exp_num,
            "video_id": str(tr["video_id"]).strip(),
            "title": str(tr.get("title") or f"Piste {exp_num:02d}").strip()
        })
    return expected


def cleanup_orphan_staging_dirs(temp_dir: Optional[Path] = None) -> int:
    """
    Purge au démarrage les éventuels dossiers orphelins résiduels dans temp_downloads/.downloading/
    issus d'un crash ou d'un arrêt brutal précédent.
    """
    if temp_dir is None and "download_manager" in globals() and download_manager.is_downloading:
        return 0
    base = Path(temp_dir) if temp_dir is not None else Path(config.temp_download_dir)
    staging_base = base / STAGING_DIR_NAME
    if not staging_base.exists() or not staging_base.is_dir():
        return 0

    purged = 0
    for entry in list(staging_base.iterdir()):
        try:
            if entry.is_dir():
                safe_rmtree(entry)
                purged += 1
            elif entry.is_file():
                entry.unlink()
                purged += 1
        except Exception as e:
            logger.warning(f"Impossible de purger le staging orphelin '{entry}': {e}")

    try:
        if staging_base.exists() and not any(staging_base.iterdir()):
            staging_base.rmdir()
    except Exception:
        pass

    if purged > 0:
        logger.info(f"[Staging] {purged} élément(s) orphelin(s) purgé(s) dans '{staging_base}'.")
    return purged


def _sweep_non_media_temp_dirs(temp_dir: Path, consolidate_cover_to: Optional[Path] = None) -> None:
    """Supprime les sous-dossiers résiduels sans média de temp_dir tout en préservant les dossiers réservés et multi-disques."""
    if not temp_dir.exists():
        return
    target_cover = (consolidate_cover_to / "cover.jpg") if (consolidate_cover_to and consolidate_cover_to.exists()) else None
    for d in list(temp_dir.iterdir()):
        if not d.is_dir() or d.name.lower() in RESERVED_TEMP_SUBDIRS:
            continue
        has_media = any(_is_valid_media_file(f) for f in d.rglob("*"))
        if not has_media:
            if target_cover is not None and not target_cover.exists():
                for img in d.rglob("*"):
                    if img.is_file() and img.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                        try:
                            shutil.copy2(str(img), str(target_cover))
                            break
                        except Exception:
                            pass
            safe_rmtree(d)

from backend.ytm_client import extract_ytm_browse_id, browse_ytm_innertube
from backend.logger import get_logger

logger = get_logger(__name__)

def _get_download_lock_paths() -> list[Path]:
    """Retourne les chemins des fichiers de verrouillage interrogés par l'installeur NSIS."""
    paths = []
    try:
        paths.append(Path(tempfile.gettempdir()) / "soundstash_download.lock")
    except Exception:
        pass
    local_appdata = os.environ.get("LOCALAPPDATA")
    if local_appdata:
        try:
            paths.append(Path(local_appdata) / "SoundStash" / "download.lock")
        except Exception:
            pass
    return paths

_DOWNLOAD_LOCK_MUTEX = threading.Lock()
_ACTIVE_LOCK_SOURCES: dict[str, str] = {}


def set_download_lock_state(active: bool, task_info: str = "", source: str = "download", force: bool = False):
    """Crée ou supprime le fichier flag indiquant une tâche active (download / cd_rip) pour l'installeur NSIS."""
    src_key = (source or "download").strip() or "download"
    with _DOWNLOAD_LOCK_MUTEX:
        if active:
            _ACTIVE_LOCK_SOURCES[src_key] = task_info or src_key
        else:
            if force:
                _ACTIVE_LOCK_SOURCES.clear()
            else:
                _ACTIVE_LOCK_SOURCES.pop(src_key, None)

        still_active = len(_ACTIVE_LOCK_SOURCES) > 0
        combined_info = " | ".join(v for v in _ACTIVE_LOCK_SOURCES.values() if v)
        sources_csv = ",".join(sorted(_ACTIVE_LOCK_SOURCES.keys()))

        for lock_path in _get_download_lock_paths():
            try:
                if still_active:
                    lock_path.parent.mkdir(parents=True, exist_ok=True)
                    lock_path.write_text(
                        f"active=True\ntimestamp={time.time()}\npid={os.getpid()}\nsources={sources_csv}\ninfo={combined_info}\n",
                        encoding="utf-8"
                    )
                else:
                    if lock_path.exists():
                        lock_path.unlink(missing_ok=True)
            except Exception as e:
                logger.debug(f"Erreur gestion flag lock ({lock_path}): {e}")

# Nettoyage automatique au déchargement du processus
atexit.register(lambda: set_download_lock_state(False, force=True))

class DownloadManager:
    def __init__(self):
        self.is_downloading = False
        set_download_lock_state(False)
        self.current_process: Optional[asyncio.subprocess.Process] = None
        self.log_callback: Optional[Callable[[dict], None]] = None
        self.current_album_dir: Optional[Path] = None
        self.queue: list[dict] = []
        self.current_task: Optional[dict] = None
        self.worker_task: Optional[asyncio.Task] = None
        # Coordination du rafraîchissement automatique des cookies YouTube (Option A : pause courte)
        self._cookie_refresh_event: Optional[asyncio.Event] = None
        self._cookie_refresh_result: Optional[dict] = None
        self._cookie_refresh_in_flight: bool = False
        self._cookie_refresh_last_failed_at: float = 0.0
        self._cookie_refresh_timeout: float = 25.0
        self._cookie_refresh_cooldown: float = 120.0
        # Paramètres résilience Lot 1 (rattrapage 2e passe, watchdog stdout, throttle progression WS)
        self._retry_r1_backoff: float = 2.0
        self._retry_r2_backoff: float = 4.0
        self._stdout_watchdog_timeout: float = 180.0
        self._progress_broadcast_interval: float = 0.25
        # Callbacks isolés pour les téléchargements invités silencieux (hors JSON de la file Atelier)
        self._task_callbacks: dict[str, dict[str, Optional[Callable]]] = {}

    def notify_cookie_refresh_result(self, refreshed: bool, reason: str = "") -> None:
        """Réveille une tâche en pause suite au résultat du rafraîchissement automatique côté Electron."""
        self._cookie_refresh_result = {
            "refreshed": bool(refreshed),
            "reason": str(reason or "")
        }
        if not refreshed and reason not in ("no_electron_bridge", "cancelled"):
            self._cookie_refresh_last_failed_at = time.monotonic()
        elif refreshed:
            self._cookie_refresh_last_failed_at = 0.0
        if self._cookie_refresh_event is not None:
            self._cookie_refresh_event.set()

    async def _request_client_cookie_refresh(self, task: dict, album_display_title: str = "") -> bool:
        """
        Met brièvement en pause la tâche courante et demande au client Electron de rafraîchir
        silencieusement les cookies YouTube. Protégé par verrou single-flight, limite 1/tâche et cooldown global.
        """
        if task.get("_cookie_auto_refreshed"):
            return False

        now = time.monotonic()
        if self._cookie_refresh_last_failed_at > 0 and (now - self._cookie_refresh_last_failed_at) < self._cookie_refresh_cooldown:
            logger.info("[Cookies Auto-Refresh] Cooldown global actif — aucune nouvelle tentative automatique.")
            return False

        task["_cookie_auto_refreshed"] = True

        # Single-flight : si un rafraîchissement est déjà en cours, attendre le même signal
        if self._cookie_refresh_in_flight and self._cookie_refresh_event is not None:
            try:
                await asyncio.wait_for(self._cookie_refresh_event.wait(), timeout=self._cookie_refresh_timeout)
                res = self._cookie_refresh_result or {}
                return bool(res.get("refreshed"))
            except asyncio.TimeoutError:
                return False

        self._cookie_refresh_event = asyncio.Event()
        self._cookie_refresh_result = None
        self._cookie_refresh_in_flight = True
        try:
            logger.info(f"[Cookies Auto-Refresh] Demande de renouvellement automatique au client Electron (task={task.get('id')})")
            if not task.get("silent_guest_job"):
                await self.broadcast("log", {
                    "text": "[SoundStash] ⏳ Session YouTube expirée : tentative de renouvellement automatique des cookies...",
                    "progress": None,
                    "task_id": task.get("id")
                })
            await self.broadcast("cookie_refresh_request", {
                "task_id": task.get("id"),
                "album_title": album_display_title,
                "reason": "cookies_expired"
            })
            await asyncio.wait_for(self._cookie_refresh_event.wait(), timeout=self._cookie_refresh_timeout)
            res = self._cookie_refresh_result or {}
            refreshed = bool(res.get("refreshed"))
            if not refreshed and res.get("reason") not in ("no_electron_bridge", "cancelled"):
                self._cookie_refresh_last_failed_at = time.monotonic()
            return refreshed
        except asyncio.TimeoutError:
            logger.warning("[Cookies Auto-Refresh] Timeout en attente de la réponse du client (25 s).")
            self._cookie_refresh_last_failed_at = time.monotonic()
            return False
        finally:
            self._cookie_refresh_in_flight = False
            self._cookie_refresh_event = None

    def set_log_callback(self, callback: Callable[[dict], None]):
        self.log_callback = callback

    async def broadcast(self, event_type: str, data: dict):
        if self.log_callback:
            try:
                if asyncio.iscoroutinefunction(self.log_callback):
                    await self.log_callback({"type": event_type, **data})
                else:
                    self.log_callback({"type": event_type, **data})
            except Exception as e:
                logger.error(f"Broadcast WebSocket: {e}")

    async def _broadcast_task(self, task: Optional[dict], event_type: str, data: dict):
        """Diffuse un événement Atelier uniquement si la tâche n'est pas un job invité silencieux."""
        if task is not None and task.get("silent_guest_job"):
            return
        await self.broadcast(event_type, data)

    async def _emit_task_progress(self, task: Optional[dict], payload: dict) -> None:
        if not task:
            return
        cbs = self._task_callbacks.get(str(task.get("id") or ""))
        cb = cbs.get("on_progress") if cbs else None
        if cb is None:
            return
        try:
            res = cb(payload)
            if asyncio.iscoroutine(res):
                await res
        except Exception as e:
            logger.debug(f"Callback on_progress ({task.get('id')}): {e}")

    async def _emit_task_done(self, task: Optional[dict], payload: dict) -> None:
        if not task or task.get("_done_emitted"):
            return
        task["_done_emitted"] = True
        cbs = self._task_callbacks.pop(str(task.get("id") or ""), None)
        cb = cbs.get("on_done") if cbs else None
        if cb is None:
            return
        try:
            res = cb(payload)
            if asyncio.iscoroutine(res):
                await res
        except Exception as e:
            logger.debug(f"Callback on_done ({task.get('id')}): {e}")

    def _emit_task_done_sync(self, task: Optional[dict], payload: dict) -> None:
        """Variante synchrone sûre lorsque la tâche est retirée de la file avant démarrage."""
        if not task or task.get("_done_emitted"):
            return
        task["_done_emitted"] = True
        cbs = self._task_callbacks.pop(str(task.get("id") or ""), None)
        cb = cbs.get("on_done") if cbs else None
        if cb is None:
            return
        try:
            res = cb(payload)
            if asyncio.iscoroutine(res):
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(res)
                except RuntimeError:
                    res.close()
        except Exception as e:
            logger.debug(f"Callback on_done sync ({task.get('id')}): {e}")

    def get_queue_state(self) -> dict:
        visible_queue = [t for t in self.queue if not t.get("silent_guest_job")]
        visible_current = (
            None
            if (self.current_task is not None and self.current_task.get("silent_guest_job"))
            else self.current_task
        )
        return {
            "is_downloading": bool(self.is_downloading and visible_current is not None),
            "current": visible_current,
            "queue": visible_queue,
            "queue_count": len(visible_queue)
        }

    async def broadcast_queue(self):
        await self.broadcast("queue_update", self.get_queue_state())

    def enqueue_download(
        self,
        url: str,
        title: Optional[str] = None,
        audio_format: str = "m4a",
        audio_quality: str = "128K",
        auto_retag: bool = True,
        naming_pattern: str = "{track:02d} {title}",
        clean_titles: bool = True,
        is_playlist: Optional[bool] = None,
        custom_album: Optional[str] = None,
        custom_artist: Optional[str] = None,
        origin_album: Optional[str] = None,
        thumbnail_url: Optional[str] = None,
        video_quality: Optional[str] = None,
        is_external: bool = False,
        custom_year: Optional[str] = None,
        target_parent_dir: Optional[Path] = None,
        silent_guest_job: bool = False,
        on_progress: Optional[Callable] = None,
        on_done: Optional[Callable] = None
    ) -> dict:
        clean_art = clean_artist_name(custom_artist) if custom_artist else None
        effective_title = (title or custom_album or origin_album or "").strip()
        task_id = uuid.uuid4().hex[:8]
        task = {
            "id": task_id,
            "url": url,
            "title": effective_title,
            "format": audio_format,
            "quality": audio_quality,
            "video_quality": video_quality or getattr(config, "default_video_quality", "1080p"),
            "auto_retag": auto_retag,
            "naming_pattern": naming_pattern,
            "clean_titles": clean_titles,
            "is_playlist": is_playlist,
            "custom_album": custom_album,
            "custom_artist": clean_art,
            "custom_year": str(custom_year).strip() if custom_year else None,
            "origin_album": origin_album,
            "thumbnail_url": thumbnail_url,
            "is_external": is_external,
            "target_parent_dir": str(Path(target_parent_dir).resolve()) if target_parent_dir is not None else None,
            "silent_guest_job": bool(silent_guest_job),
            "status": "queued"
        }
        if on_progress is not None or on_done is not None:
            self._task_callbacks[task_id] = {
                "on_progress": on_progress,
                "on_done": on_done,
            }
        self.queue.append(task)

        # Si le worker ne tourne pas actuellement, on le démarre
        try:
            loop = asyncio.get_running_loop()
            if not self.is_downloading or self.worker_task is None or self.worker_task.done():
                self.worker_task = loop.create_task(self._process_queue())
            if not silent_guest_job:
                loop.create_task(self.broadcast_queue())
        except RuntimeError:
            pass

        return {
            "success": True,
            "task": task,
            "queue_count": len(self.queue),
            "is_downloading": self.is_downloading
        }

    def enqueue_download_threadsafe(self, *args, timeout: float = 10.0, **kwargs) -> dict:
        """
        Ordonnance proprement enqueue_download sur ws_manager.main_loop lorsqu'appelé
        depuis un autre thread / une autre boucle (ex. serveur LAN :8766).
        """
        from backend import ws_manager as _ws_mod

        main_loop = getattr(_ws_mod, "main_loop", None)
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None

        if main_loop is not None and main_loop.is_running() and running_loop is not main_loop:
            async def _do_enqueue() -> dict:
                return self.enqueue_download(*args, **kwargs)

            fut = asyncio.run_coroutine_threadsafe(_do_enqueue(), main_loop)
            return fut.result(timeout=timeout)

        return self.enqueue_download(*args, **kwargs)

    def cancel_download_threadsafe(self, task_id: str, timeout: float = 5.0) -> bool:
        """
        Ordonnance proprement cancel_download(task_id) sur ws_manager.main_loop
        lorsqu'appelé depuis le thread LAN (:8766) ou un worker.
        """
        from backend import ws_manager as _ws_mod

        main_loop = getattr(_ws_mod, "main_loop", None)
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None

        if main_loop is not None and main_loop.is_running() and running_loop is not main_loop:
            async def _do_cancel() -> bool:
                return self.cancel_download(task_id)

            fut = asyncio.run_coroutine_threadsafe(_do_cancel(), main_loop)
            return bool(fut.result(timeout=timeout))

        return self.cancel_download(task_id)

    async def _process_queue(self):
        self.is_downloading = True
        set_download_lock_state(True, "File d'attente de téléchargement active")
        completed_public_non_cancelled = 0
        try:
            while self.queue:
                task = self.queue.pop(0)
                is_silent = bool(task.get("silent_guest_job"))
                self.current_task = task
                task["status"] = "downloading"
                task_title = task.get("custom_album") or task.get("title") or task.get("url") or "Tâche"
                set_download_lock_state(True, f"Téléchargement : {task_title}")
                if not is_silent:
                    await self.broadcast_queue()

                task_res = None
                try:
                    task_res = await self._execute_download(task)
                except Exception as task_err:
                    logger.error(f"Erreur inattendue lors de l'exécution du téléchargement pour {task_title} : {task_err}", exc_info=True)
                    task["status"] = "error"
                    task["error"] = str(task_err)
                    await self._emit_task_done(task, {
                        "success": False,
                        "output_dir": None,
                        "album": None,
                        "error": str(task_err),
                        "reason": "exception",
                        "cancelled": False,
                        "task_id": task.get("id")
                    })
                    if not is_silent:
                        await self.broadcast("status", {
                            "status": "error",
                            "message": f"Erreur lors du téléchargement : {task_err}",
                            "task_id": task.get("id")
                        })

                was_cancelled = bool(task.get("_cancelled") or (isinstance(task_res, dict) and task_res.get("cancelled")))
                if not was_cancelled and not is_silent:
                    completed_public_non_cancelled += 1

                self.current_task = None
                if self.queue:
                    if not was_cancelled:
                        # ── Cooldown anti rate-limit YouTube ──────────────────────────
                        # Pause entre les téléchargements pour éviter un blocage IP.
                        url_low = task.get("url", "").lower()
                        task_was_playlist = task.get("is_playlist") or (
                            "playlist" in url_low or "mpreb_" in url_low or "olak" in url_low
                        )
                        cooldown = config.cooldown_album if task_was_playlist else config.cooldown_single
                        if cooldown > 0:
                            if not is_silent:
                                await self.broadcast("status", {
                                    "status": "info",
                                    "message": f"⏳ Pause anti rate-limit : {cooldown}s avant le prochain téléchargement...",
                                    "task_id": task["id"]
                                })
                            logger.info(f"Cooldown {cooldown}s avant prochain téléchargement (type={'playlist/album' if task_was_playlist else 'single'})")
                            await asyncio.sleep(cooldown)
                    if not is_silent or any(not t.get("silent_guest_job") for t in self.queue):
                        await self.broadcast_queue()

        finally:
            self.is_downloading = False
            self.current_task = None
            self.current_process = None
            set_download_lock_state(False)
            if completed_public_non_cancelled > 0:
                await self.broadcast_queue()
                await self.broadcast("status", {
                    "status": "queue_completed",
                    "message": "Tous les téléchargements de la file d'attente sont terminés !"
                })

    def _kill_process_tree(self, proc: Optional[asyncio.subprocess.Process]) -> None:
        """Termine proprement un sous-processus et ses enfants (Windows taskkill /T + repli kill)."""
        if proc is None:
            return
        try:
            if os.name == "nt":
                import subprocess
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
            else:
                proc.kill()
        except Exception as e:
            logger.debug(f"Terminaison arbre processus ({getattr(proc, 'pid', '?')}): {e}")
            try:
                proc.kill()
            except Exception:
                pass

    def _resolve_staging_album_dir(self, staging_root: Path, task: dict) -> Optional[Path]:
        """
        Résout de manière déterministe le dossier d'album téléchargé à l'intérieur
        de staging_root (temp_downloads/.downloading/<task_id>/).
        Regroupe automatiquement les fichiers média éventuellement éclatés en racine
        ou dans plusieurs sous-dossiers de cette tâche isolée.
        """
        if not staging_root.exists():
            return None

        root_media = [f for f in staging_root.iterdir() if _is_valid_media_file(f)]
        media_subdirs = [
            d for d in staging_root.iterdir()
            if d.is_dir() and any(_is_valid_media_file(f) for f in d.rglob("*"))
        ]

        if root_media and not media_subdirs:
            fallback_name = sanitize_folder_name(task.get("custom_album") or task.get("title") or "Album")
            target = staging_root / (fallback_name or "Album")
            target.mkdir(parents=True, exist_ok=True)
            for f in list(staging_root.iterdir()):
                if f.is_file() and (_is_valid_media_file(f) or f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}):
                    try:
                        shutil.move(str(f), str(target / f.name))
                    except Exception:
                        pass
            return target

        if not media_subdirs:
            return None

        if len(media_subdirs) == 1:
            primary = media_subdirs[0]
        else:
            custom_alb = task.get("custom_album") or ""
            safe_custom = sanitize_folder_name(custom_alb) if custom_alb else ""
            primary = None
            if safe_custom:
                for d in media_subdirs:
                    if d.name.lower() == safe_custom.lower():
                        primary = d
                        break
            if primary is None:
                primary = max(
                    media_subdirs,
                    key=lambda d: (
                        sum(1 for f in d.rglob("*") if _is_valid_media_file(f)),
                        d.stat().st_mtime
                    )
                )
            for other in media_subdirs:
                if other == primary:
                    continue
                for f in list(other.rglob("*")):
                    if f.is_file() and (_is_valid_media_file(f) or f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}):
                        dest = primary / f.name
                        if not dest.exists():
                            try:
                                shutil.move(str(f), str(dest))
                            except Exception:
                                pass
                try:
                    safe_rmtree(other)
                except Exception:
                    pass

        if root_media:
            for f in root_media:
                dest = primary / f.name
                if not dest.exists():
                    try:
                        shutil.move(str(f), str(dest))
                    except Exception:
                        pass

        return primary

    def _promote_staged_album(self, album_dir: Path, staging_root: Path, final_parent_dir: Path) -> Path:
        """
        Déplace atomiquement le dossier d'album finalisé hors de .downloading/<task_id>/
        vers temp_downloads/ (ou temp_downloads/_external/), puis supprime staging_root.
        """
        final_parent_dir.mkdir(parents=True, exist_ok=True)
        target_dir = final_parent_dir / album_dir.name

        if target_dir.exists():
            try:
                safe_rmtree(target_dir)
            except Exception as e:
                logger.warning(f"Impossible de remplacer l'ancien dossier temporaire '{target_dir}': {e}")

        if target_dir.exists():
            idx = 2
            while True:
                candidate = final_parent_dir / f"{album_dir.name} ({idx})"
                if not candidate.exists():
                    target_dir = candidate
                    break
                idx += 1

        try:
            os.replace(str(album_dir), str(target_dir))
        except OSError:
            shutil.move(str(album_dir), str(target_dir))

        try:
            if staging_root.exists():
                safe_rmtree(staging_root)
            staging_parent = staging_root.parent
            if staging_parent.exists() and staging_parent.name == STAGING_DIR_NAME and not any(staging_parent.iterdir()):
                staging_parent.rmdir()
        except Exception:
            pass

        return target_dir

    async def _abort_if_cancelled(
        self,
        task: dict,
        staging_root: Path,
        batch_file_path: Optional[Path] = None
    ) -> Optional[dict]:
        """Si la tâche a été annulée, purge silencieusement le staging et émet status='cancelled'."""
        if not task.get("_cancelled"):
            return None

        if batch_file_path and batch_file_path.exists():
            try:
                batch_file_path.unlink()
            except Exception:
                pass

        try:
            await asyncio.to_thread(safe_rmtree, staging_root)
            staging_parent = staging_root.parent
            if staging_parent.exists() and staging_parent.name == STAGING_DIR_NAME and not any(staging_parent.iterdir()):
                staging_parent.rmdir()
        except Exception as e:
            logger.debug(f"Nettoyage staging après annulation ({staging_root}): {e}")

        task["status"] = "cancelled"
        self.current_album_dir = None
        logger.info(f"Téléchargement annulé et staging purgé | task={task.get('id')} | url={task.get('url')}")
        await self._emit_task_done(task, {
            "success": False,
            "output_dir": None,
            "album": None,
            "error": "Téléchargement annulé.",
            "reason": "cancelled",
            "cancelled": True,
            "task_id": task["id"]
        })
        await self._broadcast_task(task, "status", {
            "status": "cancelled",
            "message": "Téléchargement annulé.",
            "task_id": task["id"],
            "remaining_in_queue": len(self.queue)
        })
        return {
            "success": False,
            "cancelled": True,
            "reason": "cancelled",
            "message": "Téléchargement annulé."
        }

    async def _run_ytdlp_subprocess(
        self,
        cmd_args: list[str],
        task: dict,
        effective_cookies: Optional[Path]
    ) -> dict:
        """
        Exécute un sous-processus yt-dlp avec watchdog d'inactivité sur stdout (180 s)
        et throttling des trames de progression WebSocket (~4 msg/s max).
        """
        process = await asyncio.create_subprocess_exec(
            *cmd_args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT
        )
        self.current_process = process

        error_403_count = 0
        bot_detected = False
        cookie_expired = False
        timed_out = False
        js_challenge_failed = False
        yt_dlp_error_lines: list[str] = []
        yt_dlp_warning_lines: list[str] = []
        _leftover = ""
        last_progress_emit = 0.0

        def _record_yt_dlp_diag(line: str, line_lower: str):
            nonlocal js_challenge_failed
            if line.startswith("ERROR:"):
                if line[:300] not in yt_dlp_error_lines and len(yt_dlp_error_lines) < 5:
                    yt_dlp_error_lines.append(line[:300])
            elif line.startswith("WARNING:"):
                if line[:300] not in yt_dlp_warning_lines and len(yt_dlp_warning_lines) < 5:
                    yt_dlp_warning_lines.append(line[:300])
            if any(k in line_lower for k in ("signature solving failed", "n challenge solving failed", "error solving", "[jsc]")):
                js_challenge_failed = True

        async def _handle_line(decoded_line: str):
            nonlocal cookie_expired, bot_detected, error_403_count, last_progress_emit
            line_lower = decoded_line.lower()
            if ("provided cookies are invalid or expired" in line_lower) or \
               ("cookies are expired" in line_lower) or \
               ("invalid cookies" in line_lower) or \
               ("sign in to confirm your age" in line_lower) or \
               ("login required" in line_lower) or \
               ("this content isn't available, try signing in" in line_lower) or \
               ("sign in to confirm you're not a bot" in line_lower and effective_cookies):
                cookie_expired = True

            if ("confirm you" in line_lower and "bot" in line_lower) or \
               ("not a bot" in line_lower) or \
               ("too many requests" in line_lower) or \
               ("unusual traffic" in line_lower) or \
               ("automated queries" in line_lower) or \
               ("429" in line_lower and "error" in line_lower):
                bot_detected = True

            if "403" in decoded_line and "error" in line_lower:
                error_403_count += 1

            _record_yt_dlp_diag(decoded_line, line_lower)
            progress_info = self._parse_progress_line(decoded_line)
            is_progress_frame = bool(
                progress_info.get("percent") is not None
                and decoded_line.startswith("[download]")
                and progress_info.get("item_current") is None
            )

            now_mono = time.monotonic()
            if is_progress_frame and progress_info.get("percent", 0.0) < 100.0:
                if (now_mono - last_progress_emit) < self._progress_broadcast_interval:
                    return
                last_progress_emit = now_mono
            elif is_progress_frame:
                last_progress_emit = now_mono

            if progress_info:
                await self._emit_task_progress(task, {
                    "stage": "downloading",
                    "task_id": task["id"],
                    **progress_info
                })

            await self._broadcast_task(task, "log", {
                "text": decoded_line,
                "progress": progress_info,
                "is_progress": is_progress_frame,
                "task_id": task["id"]
            })

        try:
            if task.get("_cancelled"):
                self._kill_process_tree(process)
                await process.wait()
                return {
                    "returncode": process.returncode,
                    "timed_out": False,
                    "cookie_expired": False,
                    "bot_detected": False,
                    "error_403_count": 0,
                    "js_challenge_failed": False,
                    "errors": [],
                    "warnings": []
                }

            while True:
                if task.get("_cancelled"):
                    self._kill_process_tree(process)
                    break
                try:
                    chunk = await asyncio.wait_for(
                        process.stdout.read(4096),
                        timeout=self._stdout_watchdog_timeout
                    )
                except asyncio.TimeoutError:
                    timed_out = True
                    logger.warning(
                        f"[Watchdog] Aucune sortie yt-dlp pendant {self._stdout_watchdog_timeout:.0f}s "
                        f"— terminaison forcée du sous-processus (task={task.get('id')})."
                    )
                    self._kill_process_tree(process)
                    await self._broadcast_task(task, "log", {
                        "text": f"[SoundStash] ⚠️ Délai d'inactivité dépassé ({int(self._stdout_watchdog_timeout)}s) — arrêt du processus bloqué.",
                        "progress": None,
                        "is_progress": False,
                        "task_id": task["id"]
                    })
                    break

                if not chunk:
                    break

                decoded = _leftover + chunk.decode("utf-8", errors="replace")
                parts = re.split(r"[\r\n]", decoded)
                _leftover = parts[-1]

                for decoded_line in parts[:-1]:
                    decoded_line = decoded_line.strip()
                    if not decoded_line:
                        continue
                    await _handle_line(decoded_line)

            if _leftover.strip() and not task.get("_cancelled"):
                await _handle_line(_leftover.strip())

            await process.wait()
        finally:
            if self.current_process is process:
                self.current_process = None

        return {
            "returncode": process.returncode,
            "timed_out": timed_out,
            "cookie_expired": cookie_expired,
            "bot_detected": bot_detected,
            "error_403_count": error_403_count,
            "js_challenge_failed": js_challenge_failed,
            "errors": yt_dlp_error_lines,
            "warnings": yt_dlp_warning_lines
        }

    def _build_single_track_retry_cmd(
        self,
        track_info: dict,
        target_dir: Path,
        task: dict,
        is_video: bool,
        a_format: str,
        eff_quality: str,
        video_fmt_str: str,
        is_external: bool,
        retry_cookies: Optional[Path]
    ) -> list[str]:
        """Construit la commande yt-dlp unitaire de rattrapage (client alternatif + format de secours)."""
        exp_num = int(track_info["expected_num"])
        video_id = track_info["video_id"]
        track_url = f"https://music.youtube.com/watch?v={video_id}"
        out_tmpl = f"{target_dir}/{exp_num:02d} %(title)s.%(ext)s"

        if is_video:
            cmd = [
                YT_DLP_PATH, '-4', '--no-playlist', '--newline', '--windows-filenames',
                '--socket-timeout', '30',
                '--retries', '3', '--fragment-retries', '3', '--extractor-retries', '3', '--retry-sleep', '1',
                '--extractor-args', 'youtube:player_client=web_music,web',
                '-f', video_fmt_str, '--merge-output-format', 'mp4',
                '--embed-metadata', '--write-thumbnail', '--convert-thumbnails', 'jpg',
                '--parse-metadata', '%(title)s:%(artist)s - %(title)s',
                '--parse-metadata', '%(artist,channel,uploader)s:%(artist)s',
                '--parse-metadata', '%(artist,channel,uploader)s:%(album_artist)s',
                '-o', out_tmpl,
            ]
            if Path(FFMPEG_PATH).exists():
                cmd += ['--ffmpeg-location', FFMPEG_PATH]
        else:
            fallback_selector = 'ba[ext=m4a]/ba/b' if a_format == "aac" else 'ba/b'
            cmd = [
                YT_DLP_PATH, '-x', '-f', fallback_selector, '--no-playlist', '--newline', '--windows-filenames',
                '--socket-timeout', '30',
                '--retries', '3', '--fragment-retries', '3', '--extractor-retries', '3', '--retry-sleep', '1',
                '--extractor-args', 'youtube:player_client=web_music,web',
                '--audio-format', a_format, '--audio-quality', eff_quality,
                '--embed-metadata', '--embed-thumbnail', '--write-thumbnail', '--convert-thumbnails', 'jpg',
                '--parse-metadata', '%(artist,creator,channel,uploader)s:%(artist)s',
                '--parse-metadata', '%(title)s:%(artist)s - %(title)s',
                '--parse-metadata', '%(artist)s:%(album_artist)s',
                '--parse-metadata', '%(release_date>%Y,upload_date>%Y,release_year)s:%(date)s',
                '--parse-metadata', '%(release_date>%Y,upload_date>%Y,release_year)s:%(year)s',
                '--parse-metadata', 'Source yt-dlp:%(comment)s',
            ]
            if Path(FFMPEG_PATH).exists():
                cmd += ['--ffmpeg-location', FFMPEG_PATH]
            if not is_external:
                cmd += ['--parse-metadata', '%(album|Extrait Video)s:%(album)s']

            ff_meta_args = f'ffmpeg:-metadata track={exp_num} -metadata comment= -metadata description= -metadata synopsis='
            if task.get('custom_artist') and not is_empty_or_na(task['custom_artist']):
                clean_art_tag = clean_artist_name(task['custom_artist'])
                if clean_art_tag:
                    if ":" not in clean_art_tag:
                        cmd += ['--parse-metadata', f"{clean_art_tag.replace('%', '%%')}:%(album_artist)s"]
                    else:
                        escaped_art = clean_art_tag.replace('"', '\\"')
                        ff_meta_args += f' -metadata album_artist="{escaped_art}"'
            cmd += ['--postprocessor-args', ff_meta_args, '-o', out_tmpl]

        if retry_cookies:
            cmd += ['--cookies', str(retry_cookies)]
        cmd.append(track_url)
        return cmd

    async def _execute_download(self, task: dict) -> dict:
        url = task["url"]
        audio_format = task["format"]
        audio_quality = task["quality"]
        auto_retag = task["auto_retag"]
        naming_pattern = task["naming_pattern"]
        clean_titles = task["clean_titles"]
        skip_cookies = bool(task.get("_skip_cookies"))
        effective_cookies = None if skip_cookies else get_effective_cookies_file()

        self.current_album_dir = None
        raw_target_parent = task.get("target_parent_dir")
        is_isolated_target = bool(raw_target_parent)
        if is_isolated_target:
            base_temp_dir = Path(raw_target_parent).resolve()
            base_temp_dir.mkdir(parents=True, exist_ok=True)
            is_external = False
            final_parent_dir = base_temp_dir
        else:
            base_temp_dir = Path(config.temp_download_dir)
            base_temp_dir.mkdir(parents=True, exist_ok=True)
            is_external = bool(task.get("is_external"))
            final_parent_dir = (base_temp_dir / "_external") if is_external else base_temp_dir
            final_parent_dir.mkdir(parents=True, exist_ok=True)

        # Isolation physique complète en staging caché (.downloading/<task_id>/)
        staging_root = base_temp_dir / STAGING_DIR_NAME / str(task["id"])
        if staging_root.exists():
            await asyncio.to_thread(safe_rmtree, staging_root)
        staging_root.mkdir(parents=True, exist_ok=True)

        task_is_playlist = task.get("is_playlist")
        # Sanctuarisation : une URL contenant OLAK ou MPREB_ est un album studio officiel certifié, jamais une playlist
        if "OLAK" in url.upper() or "MPREB_" in url.upper():
            task_is_playlist = False
        elif task_is_playlist is None:
            task_is_playlist = is_playlist_url(url)

        # Résolution proactive des playlists et albums YouTube Music via InnerTube
        batch_file_path = None
        browse_id = extract_ytm_browse_id(url)
        if browse_id and not task.get("ytm_info"):
            try:
                await self._broadcast_task(task, "log", {
                    "text": f"[SoundStash] Analyse de la discographie ({browse_id})...",
                    "progress": None
                })
                ytm_info = await browse_ytm_innertube(browse_id)
                if ytm_info and ytm_info.get("tracks"):
                    task["ytm_info"] = ytm_info
                    if not task.get("custom_album") and ytm_info.get("title"):
                        task["custom_album"] = ytm_info["title"]
                    if not task.get("title") and ytm_info.get("title"):
                        task["title"] = ytm_info["title"]
                    if not task.get("thumbnail_url") and ytm_info.get("thumbnail"):
                        task["thumbnail_url"] = ytm_info["thumbnail"]
                    if not task.get("custom_artist") and ytm_info.get("artist") and ytm_info["artist"] != "Artiste inconnu":
                        task["custom_artist"] = clean_artist_name(ytm_info["artist"])
                    if not task.get("custom_year") and ytm_info.get("year"):
                        task["custom_year"] = str(ytm_info["year"]).strip()
            except Exception as e:
                logger.warning(f"Résolution InnerTube YTM ({browse_id}): {e}")

        if (aborted := await self._abort_if_cancelled(task, staging_root, batch_file_path)) is not None:
            return aborted

        if isinstance(task.get("ytm_info"), dict) and task["ytm_info"].get("tracks"):
            ytm_info = task["ytm_info"]
            active_tracks = [t for t in ytm_info["tracks"] if t.get("is_available") and t.get("video_id")]
            if task_is_playlist and active_tracks:
                batch_file = staging_root / f"ytm_batch_{task['id']}.txt"
                with open(batch_file, "w", encoding="utf-8") as bf:
                    for tr in active_tracks:
                        bf.write(f"https://www.youtube.com/watch?v={tr['video_id']}\n")
                batch_file_path = batch_file
                await self._broadcast_task(task, "log", {
                    "text": f"[SoundStash] {len(active_tracks)} pistes officielles actives resolues dans la playlist.",
                    "progress": None
                })
            elif not task_is_playlist:
                await self._broadcast_task(task, "log", {
                    "text": f"[SoundStash] Album officiel résolu : {ytm_info.get('title') or browse_id or task.get('custom_album') or 'Album'} ({len(ytm_info['tracks'])} pistes).",
                    "progress": None
                })

        is_video = audio_format.lower() == "mp4"
        is_single = not task_is_playlist and ("watch?v=" in url.lower() or "youtu.be/" in url.lower() or "/shorts/" in url.lower())
        a_format = "vorbis" if audio_format.lower() in ["ogg", "vorbis"] else "aac"
        eff_quality = "0"
        fmt_str = 'bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/best[height<=1080]/best'
        expected_staging_subdir: Optional[Path] = None

        if is_video:
            script_name = "yt-dlp (Vidéo MP4)"
            cmd_args = [
                YT_DLP_PATH, '-4', '--newline', '--windows-filenames',
                '--retries', '3', '--fragment-retries', '3', '--extractor-retries', '3', '--retry-sleep', '1'
            ]
            if Path(FFMPEG_PATH).exists():
                cmd_args += ['--ffmpeg-location', FFMPEG_PATH]

            pl_flag = ""
            extra_args = ""
            if batch_file_path:
                extra_args = '--autonumber-start 1'
            else:
                pl_flag = "--yes-playlist" if task_is_playlist else "--no-playlist"

            if pl_flag:
                cmd_args.append(pl_flag)

            vq = str(task.get("video_quality") or getattr(config, "default_video_quality", "1080p")).lower()
            if "2160" in vq or "4k" in vq:
                fmt_str = 'bv*[vcodec^=avc1][height<=2160]+ba[ext=m4a]/bv*[height<=2160][ext=mp4]+ba[ext=m4a]/b[height<=2160][ext=mp4]/best'
            elif "1440" in vq or "2k" in vq:
                fmt_str = 'bv*[vcodec^=avc1][height<=1440]+ba[ext=m4a]/bv*[height<=1440][ext=mp4]+ba[ext=m4a]/b[height<=1440][ext=mp4]/best'
            elif "720" in vq:
                fmt_str = 'bv*[vcodec^=avc1][height<=720]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/best'
            elif "best" in vq:
                fmt_str = 'bv*[vcodec^=avc1]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best'

            cmd_args += [
                '-f', fmt_str, '--merge-output-format', 'mp4',
                '--socket-timeout', '30',
                '--extractor-args', 'youtube:player_client=android,web'
            ]
            cmd_args += ['--embed-metadata', '--write-thumbnail', '--convert-thumbnails', 'jpg']
            cmd_args += ['--parse-metadata', '%(title)s:%(artist)s - %(title)s']
            cmd_args += ['--parse-metadata', '%(artist,channel,uploader)s:%(artist)s']
            cmd_args += ['--parse-metadata', '%(artist,channel,uploader)s:%(album_artist)s']

            out_tmpl_video = (
                f'{staging_root}/%(artist,channel,uploader)s - %(title)s [Vidéo]/%(autonumber)02d %(title)s.%(ext)s'
                if batch_file_path
                else f'{staging_root}/%(artist,channel,uploader)s - %(title)s [Vidéo]/%(title)s.%(ext)s'
            )
            cmd_args += ['-o', out_tmpl_video]

            if extra_args:
                cmd_args += extra_args.split()

            if batch_file_path:
                cmd_args += ['-a', str(batch_file_path)]
            else:
                cmd_args.append(url)
        else:
            script_name = "yt-dlp (Audio OGG)" if a_format == "vorbis" else "yt-dlp (Audio AAC)"

            # Pour le format AAC, prioriser le flux natif Premium 141 (256k AAC m4a sans réencodage)
            audio_format_selector = '141/ba[ext=m4a]/ba/b' if a_format == "aac" else 'ba/b'
            cmd_args = [
                YT_DLP_PATH, '-x', '-f', audio_format_selector, '--ignore-errors', '--newline', '--windows-filenames',
                '--socket-timeout', '30',
                '--retries', '3', '--fragment-retries', '3', '--extractor-retries', '3', '--retry-sleep', '1',
                '--extractor-args', 'youtube:player_client=android,web'
            ]
            if Path(FFMPEG_PATH).exists():
                cmd_args += ['--ffmpeg-location', FFMPEG_PATH]

            raw_quality = (audio_quality or getattr(config, "default_quality", "auto")).lower()
            if raw_quality in ["auto", "max", "best", ""]:
                if effective_cookies and getattr(config, "max_audio_quality_when_signed", True):
                    eff_quality = "256K"
                    logger.info("Qualité Auto + Session YouTube active : sélection maximale sans perte (256K AAC).")
                else:
                    eff_quality = "0"
            else:
                eff_quality = audio_quality

            cmd_args += ['--audio-format', a_format, '--audio-quality', eff_quality]
            cmd_args += ['--embed-metadata', '--embed-thumbnail', '--write-thumbnail', '--convert-thumbnails', 'jpg']
            cmd_args += ['--parse-metadata', 'playlist_index:%(track_number)s']
            if not task_is_playlist:
                cmd_args += ['--parse-metadata', '%(artist,creator,channel,uploader)s:%(artist)s']
            cmd_args += ['--parse-metadata', '%(title)s:%(artist)s - %(title)s']
            cmd_args += ['--parse-metadata', '%(artist)s:%(album_artist)s']
            if not is_external:
                cmd_args += ['--parse-metadata', '%(album|Extrait Video)s:%(album)s']
            cmd_args += ['--parse-metadata', '%(release_date>%Y,upload_date>%Y,release_year)s:%(date)s']
            cmd_args += ['--parse-metadata', '%(release_date>%Y,upload_date>%Y,release_year)s:%(year)s']
            cmd_args += ['--parse-metadata', 'Source yt-dlp:%(comment)s']
            cmd_args += ['--postprocessor-args', 'ffmpeg:-metadata comment= -metadata description= -metadata synopsis=']

            if task_is_playlist:
                custom_pl_title = task.get("custom_album")
                if not custom_pl_title or is_empty_or_na(custom_pl_title):
                    custom_pl_title = "Playlist"
                if not re.search(r'\s*\[playlist\]\s*$', custom_pl_title, flags=re.IGNORECASE):
                    custom_pl_title = f"{custom_pl_title} [Playlist]"
                    task["custom_album"] = custom_pl_title
                safe_pl = sanitize_folder_name(custom_pl_title)
                expected_staging_subdir = staging_root / safe_pl

                if batch_file_path:
                    out_template = f'{staging_root}/{safe_pl}/%(autonumber)02d %(title)s.%(ext)s'
                else:
                    out_template = f'{staging_root}/{safe_pl}/%(playlist_index)02d %(title)s.%(ext)s'

            if batch_file_path:
                cmd_args += ['-a', str(batch_file_path)]
                if task_is_playlist:
                    cmd_args += ['-o', out_template, '--autonumber-start', '1']
            else:
                cmd_args.append(url)
                if task_is_playlist:
                    cmd_args.append('--yes-playlist')
                    cmd_args += ['-o', out_template]
                    cmd_args += ['--parse-metadata', 'playlist_index:%(track_number)s']
                elif 'watch?v=' in url and not is_playlist_url(url):
                    cmd_args.append('--no-playlist')

            if '-o' not in cmd_args:
                if is_external and not task_is_playlist:
                    default_template = f'{staging_root}/%(title)s/%(title)s.%(ext)s'
                elif is_single:
                    single_label = (task.get("title") or task.get("custom_album") or "").strip()
                    if single_label and not is_empty_or_na(single_label):
                        art_prefix = clean_artist_name(task["custom_artist"]) if (task.get("custom_artist") and not is_empty_or_na(task["custom_artist"])) else ""
                        folder_raw = f"{art_prefix} - {single_label}" if (art_prefix and art_prefix.lower() not in single_label.lower()) else single_label
                        safe_single_dir = sanitize_folder_name(folder_raw)
                        expected_staging_subdir = staging_root / safe_single_dir
                        default_template = f'{staging_root}/{safe_single_dir}/%(title)s.%(ext)s'
                    else:
                        default_template = f'{staging_root}/%(title)s/%(title)s.%(ext)s'
                elif task.get("custom_album") and not is_empty_or_na(task.get("custom_album")):
                    art_prefix = clean_artist_name(task["custom_artist"]) if (task.get("custom_artist") and not is_empty_or_na(task["custom_artist"])) else ""
                    alb_label = task["custom_album"].strip()
                    folder_raw = f"{art_prefix} - {alb_label}" if (art_prefix and art_prefix not in {"Various Artists", "Artiste inconnu"}) else alb_label
                    safe_alb_dir = sanitize_folder_name(folder_raw)
                    expected_staging_subdir = staging_root / safe_alb_dir
                    default_template = f'{staging_root}/{safe_alb_dir}/%(playlist_index)02d %(title)s.%(ext)s'
                else:
                    default_template = f'{staging_root}/%(album,playlist_title,title)s/%(playlist_index)02d %(title)s.%(ext)s'
                cmd_args += ['-o', default_template]

            if task.get('custom_artist') and not is_empty_or_na(task['custom_artist']):
                clean_art_tag = clean_artist_name(task['custom_artist'])
                if clean_art_tag:
                    if ":" not in clean_art_tag:
                        cmd_args += ['--parse-metadata', f"{clean_art_tag.replace('%', '%%')}:%(album_artist)s"]
                    else:
                        escaped_art = clean_art_tag.replace('"', '\\"')
                        cmd_args += ['--postprocessor-args', f'ffmpeg:-metadata album_artist="{escaped_art}"']

        if effective_cookies:
            cmd_args += ['--cookies', str(effective_cookies)]
            logger.info(f"Authentification YouTube active via cookies : '{effective_cookies.name}'")

        await self._emit_task_progress(task, {
            "stage": "started",
            "percent": 0.0,
            "task_id": task["id"]
        })
        await self._broadcast_task(task, "status", {
            "status": "started",
            "message": f"Démarrage via {script_name} : {url}",
            "task_id": task["id"],
            "url": url,
            "is_playlist": task_is_playlist,
            "is_single": is_single,
            "is_video": is_video,
            "remaining_in_queue": len(self.queue)
        })
        logger.info(f"Téléchargement démarré (staging={staging_root.name}) | url={url} | cmd={cmd_args[0]} | task={task['id']}")

        try:
            # ── PASSE 1 : Téléchargement principal dans le staging caché ─────────
            pass1_diag = await self._run_ytdlp_subprocess(cmd_args, task, effective_cookies)

            if batch_file_path and batch_file_path.exists():
                try:
                    batch_file_path.unlink()
                except Exception:
                    pass

            if (aborted := await self._abort_if_cancelled(task, staging_root, batch_file_path)) is not None:
                return aborted

            await asyncio.to_thread(_clean_staging_partials, staging_root)

            error_403_count = pass1_diag["error_403_count"]
            bot_detected = pass1_diag["bot_detected"]
            cookie_expired = pass1_diag["cookie_expired"]
            js_challenge_failed = pass1_diag["js_challenge_failed"]
            yt_dlp_error_lines = list(pass1_diag["errors"])
            yt_dlp_warning_lines = list(pass1_diag["warnings"])
            returncode = pass1_diag["returncode"]
            album_display_title = task.get("title") or task.get("custom_album") or ""

            album_dir = await asyncio.to_thread(self._resolve_staging_album_dir, staging_root, task)
            has_audio = album_dir is not None

            # Cas 0 piste récupérée avec cookies expirés : auto-refresh global + relance complète
            if not has_audio and cookie_expired:
                if effective_cookies:
                    if not task.get("_cookie_auto_refreshed"):
                        refreshed = await self._request_client_cookie_refresh(task, album_display_title)
                        if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                            return aborted
                        if refreshed:
                            logger.info(f"[Cookies Auto-Refresh] Reprise automatique du téléchargement avec cookies neufs : {url}")
                            await self._broadcast_task(task, "log", {
                                "text": "[SoundStash] ✓ Session YouTube renouvelée automatiquement. Reprise du téléchargement en qualité maximale...",
                                "progress": None,
                                "task_id": task["id"]
                            })
                            await asyncio.to_thread(safe_rmtree, staging_root)
                            return await self._execute_download(task)
                    else:
                        self._cookie_refresh_last_failed_at = time.monotonic()

                if not task.get("_cookies_fallback_tried") and effective_cookies:
                    task["_cookies_fallback_tried"] = True
                    task["_skip_cookies"] = True
                    logger.warning(f"Cookies de session YouTube expirés. Repli automatique en accès public standard pour : {url}")
                    await self._broadcast_task(task, "log", {
                        "text": "[SoundStash] ⚠️ Cookies expirés rejetés par YouTube. Nouvelle tentative automatique en accès anonyme standard...",
                        "progress": None,
                        "task_id": task["id"]
                    })
                    try:
                        _ck = get_effective_cookies_file()
                        _mtime = _ck.stat().st_mtime if (_ck and _ck.is_file()) else 0
                        _size = _ck.stat().st_size if (_ck and _ck.is_file()) else 0
                        save_cached_cookies_verification({
                            "status": "expired",
                            "valid": False,
                            "message": "Session expirée ou révoquée par Google (mot de passe modifié ou cookies expirés).",
                            "checked_at": datetime.now().strftime("%d/%m/%Y %H:%M:%S"),
                            "mtime": _mtime,
                            "size": _size
                        })
                    except Exception:
                        pass
                    await self._broadcast_task(task, "status", {
                        "status": "warning",
                        "reason": "cookies_expired",
                        "message": "Votre session YouTube (cookies.txt) a expiré. Poursuite du téléchargement en accès standard.",
                        "task_id": task["id"]
                    })
                    await asyncio.to_thread(safe_rmtree, staging_root)
                    return await self._execute_download(task)

            # ── PASSE 2 : File de rattrapage automatique sur pistes disponibles manquantes ──
            expected_avail = _build_expected_available_tracks(task, bool(task_is_playlist))
            still_missing_avail: list[dict] = []

            if expected_avail and not task.get("_cancelled"):
                downloaded_nums = await asyncio.to_thread(_get_downloaded_track_numbers, staging_root)
                missing_avail = [tr for tr in expected_avail if tr["expected_num"] not in downloaded_nums]

                if missing_avail:
                    retry_target_dir = album_dir or expected_staging_subdir
                    if retry_target_dir is None:
                        art_prefix = clean_artist_name(task["custom_artist"]) if (task.get("custom_artist") and not is_empty_or_na(task["custom_artist"])) else ""
                        alb_label = (task.get("custom_album") or task.get("title") or "Album").strip()
                        folder_raw = f"{art_prefix} - {alb_label}" if (art_prefix and art_prefix not in {"Various Artists", "Artiste inconnu"} and art_prefix.lower() not in alb_label.lower()) else alb_label
                        retry_target_dir = staging_root / sanitize_folder_name(folder_raw)
                    retry_target_dir.mkdir(parents=True, exist_ok=True)

                    r1_cookie_expired = False
                    total_r1 = len(missing_avail)
                    logger.info(f"[Rattrapage R1] {total_r1} piste(s) disponible(s) manquante(s) après passe 1 : {[t['expected_num'] for t in missing_avail]}")

                    for idx_r1, tr in enumerate(missing_avail, start=1):
                        if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                            return aborted

                        retry_label = f"Rattrapage piste {idx_r1}/{total_r1} (#{tr['expected_num']:02d} — {tr['title']})..."
                        await self._broadcast_task(task, "status", {
                            "status": "retry",
                            "message": retry_label,
                            "retry_attempt": 1,
                            "retry_current": idx_r1,
                            "retry_total": total_r1,
                            "track_number": tr["expected_num"],
                            "task_id": task["id"]
                        })
                        await self._broadcast_task(task, "log", {
                            "text": f"[SoundStash] 🔄 {retry_label}",
                            "progress": None,
                            "is_progress": False,
                            "task_id": task["id"]
                        })

                        if self._retry_r1_backoff > 0:
                            await asyncio.sleep(self._retry_r1_backoff)
                        if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                            return aborted

                        r1_cmd = self._build_single_track_retry_cmd(
                            track_info=tr,
                            target_dir=retry_target_dir,
                            task=task,
                            is_video=is_video,
                            a_format=a_format,
                            eff_quality=eff_quality,
                            video_fmt_str=fmt_str,
                            is_external=is_external,
                            retry_cookies=effective_cookies
                        )
                        r1_diag = await self._run_ytdlp_subprocess(r1_cmd, task, effective_cookies)
                        r1_cookie_expired = r1_cookie_expired or r1_diag["cookie_expired"]
                        bot_detected = bot_detected or r1_diag["bot_detected"]
                        await asyncio.to_thread(_clean_staging_partials, staging_root)
                        if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                            return aborted

                    downloaded_nums = await asyncio.to_thread(_get_downloaded_track_numbers, staging_root)
                    still_missing_avail = [tr for tr in missing_avail if tr["expected_num"] not in downloaded_nums]

                    # Tentative R2 (backoff 4 s) si cookie_expired détecté en passe 1 ou R1 — MÊME SI has_audio == True
                    if still_missing_avail and (cookie_expired or r1_cookie_expired) and not task.get("_cancelled"):
                        logger.info(f"[Rattrapage R2] {len(still_missing_avail)} piste(s) encore manquante(s) avec session cookies expirée — tentative de rafraîchissement...")
                        refreshed = await self._request_client_cookie_refresh(task, album_display_title)
                        if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                            return aborted

                        can_run_r2 = False
                        r2_cookies: Optional[Path] = effective_cookies
                        if refreshed:
                            r2_cookies = get_effective_cookies_file()
                            can_run_r2 = True
                            await self._broadcast_task(task, "log", {
                                "text": "[SoundStash] ✓ Session YouTube renouvelée automatiquement. 2e passe de rattrapage en cours...",
                                "progress": None,
                                "is_progress": False,
                                "task_id": task["id"]
                            })
                        elif effective_cookies and not task.get("_cookies_fallback_tried"):
                            task["_cookies_fallback_tried"] = True
                            r2_cookies = None
                            can_run_r2 = True
                            await self._broadcast_task(task, "log", {
                                "text": "[SoundStash] ⚠️ Repli en accès anonyme pour le 2e essai des pistes manquantes...",
                                "progress": None,
                                "is_progress": False,
                                "task_id": task["id"]
                            })

                        if can_run_r2:
                            total_r2 = len(still_missing_avail)
                            for idx_r2, tr in enumerate(still_missing_avail, start=1):
                                if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                                    return aborted

                                retry2_label = f"Rattrapage (2e essai) piste {idx_r2}/{total_r2} (#{tr['expected_num']:02d} — {tr['title']})..."
                                await self._broadcast_task(task, "status", {
                                    "status": "retry",
                                    "message": retry2_label,
                                    "retry_attempt": 2,
                                    "retry_current": idx_r2,
                                    "retry_total": total_r2,
                                    "track_number": tr["expected_num"],
                                    "task_id": task["id"]
                                })
                                await self._broadcast_task(task, "log", {
                                    "text": f"[SoundStash] 🔄 {retry2_label}",
                                    "progress": None,
                                    "is_progress": False,
                                    "task_id": task["id"]
                                })

                                if self._retry_r2_backoff > 0:
                                    await asyncio.sleep(self._retry_r2_backoff)
                                if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                                    return aborted

                                r2_cmd = self._build_single_track_retry_cmd(
                                    track_info=tr,
                                    target_dir=retry_target_dir,
                                    task=task,
                                    is_video=is_video,
                                    a_format=a_format,
                                    eff_quality=eff_quality,
                                    video_fmt_str=fmt_str,
                                    is_external=is_external,
                                    retry_cookies=r2_cookies
                                )
                                await self._run_ytdlp_subprocess(r2_cmd, task, r2_cookies)
                                await asyncio.to_thread(_clean_staging_partials, staging_root)
                                if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                                    return aborted

                            downloaded_nums = await asyncio.to_thread(_get_downloaded_track_numbers, staging_root)
                            still_missing_avail = [tr for tr in missing_avail if tr["expected_num"] not in downloaded_nums]

                    # Réévaluer le staging après la passe de rattrapage
                    album_dir = await asyncio.to_thread(self._resolve_staging_album_dir, staging_root, task)
                    has_audio = album_dir is not None

                    if len(still_missing_avail) == 0:
                        error_403_count = 0
                        logger.info(f"[Rattrapage] 100 % des {len(missing_avail)} piste(s) ratée(s) récupérées avec succès.")
                        await self._broadcast_task(task, "log", {
                            "text": f"[SoundStash] ✓ Rattrapage automatique réussi : {len(missing_avail)} piste(s) récupérée(s).",
                            "progress": None,
                            "is_progress": False,
                            "task_id": task["id"]
                        })
                    else:
                        if error_403_count > len(still_missing_avail):
                            error_403_count = len(still_missing_avail)
                        logger.warning(f"[Rattrapage] {len(still_missing_avail)} piste(s) toujours manquante(s) après R1/R2 : {[t['expected_num'] for t in still_missing_avail]}")

            if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                return aborted

            if returncode != 0 and not has_audio:
                if cookie_expired:
                    logger.error(f"Échec total du téléchargement : Session YouTube (cookies.txt) expirée ou rejetée | url={url}")
                    err_reason = "cookies_expired"
                    err_msg = (
                        "Votre session YouTube (cookies.txt) a expiré ou votre mot de passe a changé. "
                        "Veuillez réimporter votre nouveau fichier cookies.txt dans les Paramètres pour réactiver vos téléchargements."
                    )
                    try:
                        _ck = get_effective_cookies_file()
                        _mtime = _ck.stat().st_mtime if (_ck and _ck.is_file()) else 0
                        _size = _ck.stat().st_size if (_ck and _ck.is_file()) else 0
                        save_cached_cookies_verification({
                            "status": "expired",
                            "valid": False,
                            "message": "Session expirée ou révoquée par Google (mot de passe modifié ou cookies expirés).",
                            "checked_at": datetime.now().strftime("%d/%m/%Y %H:%M:%S"),
                            "mtime": _mtime,
                            "size": _size
                        })
                    except Exception:
                        pass
                elif bot_detected:
                    logger.error(f"Échec total du téléchargement : Détection anti-bot YouTube | url={url}")
                    err_reason = "bot_detected"
                    err_msg = (
                        "Téléchargement bloqué par la protection anti-bot de YouTube. "
                        "Patientez quelques minutes avant de relancer un téléchargement."
                    )
                elif error_403_count > 0:
                    logger.error(f"Échec total du téléchargement (HTTP 403 Forbidden sur {error_403_count} tentatives) | url={url}")
                    err_reason = "http_403"
                    err_msg = f"Le téléchargement a été refusé par YouTube (Erreur HTTP 403 Forbidden sur {error_403_count} tentative(s))."
                elif js_challenge_failed:
                    logger.error(f"Échec total du téléchargement : Échec de résolution du défi JS YouTube | url={url}")
                    err_reason = "yt_dlp_outdated"
                    err_msg = "YouTube a modifié sa protection et yt-dlp n'a pas pu résoudre le défi JS. Mettez à jour yt-dlp dans les Paramètres puis réessayez."
                elif pass1_diag.get("timed_out"):
                    logger.error(f"Échec total du téléchargement : Délai d'inactivité dépassé | url={url}")
                    err_reason = "timeout"
                    err_msg = "Le téléchargement a été interrompu après un délai d'inactivité trop long."
                else:
                    logger.error(f"Échec total du téléchargement (code {returncode}) | aucun média audio récupéré | url={url}")
                    err_reason = "unknown"
                    err_msg = f"Le téléchargement a échoué (code {returncode}). Aucun fichier n'a pu être récupéré."

                if yt_dlp_error_lines or yt_dlp_warning_lines:
                    diag = yt_dlp_error_lines + [w for w in yt_dlp_warning_lines if w not in yt_dlp_error_lines][:3]
                    logger.error(f"Détails yt-dlp ({url}) : {' || '.join(diag)}")

                await asyncio.to_thread(safe_rmtree, staging_root)
                await self._emit_task_done(task, {
                    "success": False,
                    "output_dir": None,
                    "album": None,
                    "error": err_msg,
                    "reason": err_reason,
                    "cancelled": False,
                    "task_id": task["id"]
                })
                await self._broadcast_task(task, "status", {
                    "status": "error",
                    "reason": err_reason,
                    "message": err_msg,
                    "album_title": album_display_title,
                    "task_id": task["id"],
                    "remaining_in_queue": len(self.queue)
                })
                return {"success": False, "message": err_msg, "reason": err_reason}
            elif returncode != 0 and has_audio and (still_missing_avail or not expected_avail):
                part_msg = "Certaines pistes de la sélection étaient indisponibles sur la source. Finalisation et retaggage des pistes récupérées..."
                if bot_detected:
                    part_msg = "Certaines pistes ont été bloquées par la protection anti-bot YouTube. Finalisation des pistes récupérées..."
                await self._broadcast_task(task, "status", {
                    "status": "info",
                    "message": part_msg,
                    "task_id": task["id"]
                })

            # ── Consolider pochette et métadonnées DANS le staging isolé ─────────
            if album_dir and album_dir.exists():
                await asyncio.to_thread(_sweep_non_media_temp_dirs, staging_root, album_dir)
                target_cover = album_dir / "cover.jpg"
                if task.get("thumbnail_url"):
                    def download_thumbnail_sync(thumb_u, dest):
                        import urllib.request
                        req = urllib.request.Request(
                            thumb_u,
                            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
                        )
                        with urllib.request.urlopen(req, timeout=10) as resp, open(dest, "wb") as out_f:
                            out_f.write(resp.read())

                    try:
                        await asyncio.to_thread(download_thumbnail_sync, task["thumbnail_url"], str(target_cover))
                    except Exception as e:
                        thumb_url = task.get("thumbnail_url", "?")
                        logger.warning(f"Téléchargement pochette {thumb_url}: {e}")

                if not target_cover.exists():
                    for f in list(staging_root.iterdir()):
                        if f.is_file() and f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                            try:
                                shutil.copy2(str(f), str(target_cover))
                                f.unlink()
                                break
                            except Exception:
                                pass

                await asyncio.to_thread(consolidate_album_cover, album_dir, False)
                await asyncio.to_thread(
                    sync_album_cover_to_tracks,
                    album_dir,
                    False,
                    None,
                    True,
                    False,
                    False,
                )

            if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                return aborted

            self.current_album_dir = album_dir
            album_data = None

            if album_dir and album_dir.exists():
                if task.get("ytm_info"):
                    try:
                        meta_file = album_dir / ".album_meta.json"
                        with open(meta_file, "w", encoding="utf-8") as mf:
                            json.dump(task["ytm_info"], mf, ensure_ascii=False, indent=2)
                        logger.info(f"Métadonnées de playlist YTM enregistrées dans '{meta_file.name}'")
                    except Exception as e:
                        logger.warning(f"Sauvegarde .album_meta.json: {e}")

                if auto_retag:
                    await self._emit_task_progress(task, {
                        "stage": "tagging",
                        "percent": 92.0,
                        "task_id": task["id"]
                    })
                    await self._broadcast_task(task, "status", {
                        "status": "tagging",
                        "message": f"Uniformisation des tags & Année officielle (Kid3) : {album_dir.name}...",
                        "task_id": task["id"]
                    })
                    uni_custom_album = task.get("custom_album")
                    uni_album_type = "video" if is_video else None
                    uni_manual_edit = False
                    # Sur dossier isolé invité : préserver le nom d'album d'origine pour un single (ne pas écraser par "Singles & Rips")
                    if (is_isolated_target or task.get("silent_guest_job")) and is_single and not is_video:
                        orig_alb = str(task.get("origin_album") or "").strip()
                        if orig_alb and not is_empty_or_na(orig_alb):
                            uni_custom_album = orig_alb
                            uni_album_type = "single"
                            uni_manual_edit = True

                    uniformize_res = await asyncio.to_thread(
                        uniformize_album,
                        album_dir=album_dir,
                        custom_album=uni_custom_album,
                        custom_artist=clean_artist_name(task.get("custom_artist")) if task.get("custom_artist") else None,
                        custom_year=task.get("custom_year"),
                        rename_files=True,
                        naming_pattern=naming_pattern,
                        clean_titles=clean_titles,
                        is_playlist=task_is_playlist,
                        origin_album=task.get("origin_album"),
                        custom_album_type=uni_album_type,
                        allow_dedup=True,
                        manual_edit=uni_manual_edit
                    )
                    if uniformize_res.get("success") and uniformize_res.get("album_dir"):
                        album_dir = Path(uniformize_res["album_dir"])
                        self.current_album_dir = album_dir
                        if uniformize_res.get("year"):
                            await self._broadcast_task(task, "log", {
                                "text": f"⚡ [SoundStash] Année officielle originale automatiquement appliquée : {uniformize_res['year']}",
                                "progress": None
                            })
                            if task.get("ytm_info"):
                                task["ytm_info"]["year"] = uniformize_res["year"]
                    await self._broadcast_task(task, "tag_result", uniformize_res)

                if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                    return aborted

                # Sécurité supplémentaire si le dossier s'appelle encore NA
                if album_dir.exists() and is_empty_or_na(album_dir.name):
                    info_check = await asyncio.to_thread(get_album_info, album_dir)
                    tracks_check = info_check.get("tracks", [])
                    if tracks_check:
                        if is_video:
                            target_safe_name = f"{info_check['album_artist']} - {tracks_check[0]['title']} [Vidéo]"
                        elif len(tracks_check) == 1:
                            target_safe_name = f"{info_check['album_artist']} - {tracks_check[0]['title']} [AUDIO RIP]"
                        elif task_is_playlist:
                            target_safe_name = info_check['album_name'] if info_check['album_artist'] in {"Various Artists", "Artiste inconnu"} else f"{info_check['album_artist']} - {info_check['album_name']}"
                        else:
                            target_safe_name = f"{info_check['album_artist']} - {info_check['album_name']}"
                        clean_dir_target = album_dir.parent / sanitize_folder_name(target_safe_name)
                        if not clean_dir_target.exists():
                            try:
                                album_dir.rename(clean_dir_target)
                                album_dir = clean_dir_target
                                self.current_album_dir = album_dir
                            except Exception:
                                pass

                album_data = await asyncio.to_thread(get_album_info, album_dir)

            if (aborted := await self._abort_if_cancelled(task, staging_root)) is not None:
                return aborted

            # ── Dossier fantôme : aucun fichier audio téléchargé ────────────────
            if album_data is None or not album_data.get("tracks"):
                await asyncio.to_thread(safe_rmtree, staging_root)
                if error_403_count > 0:
                    err_msg = (
                        f"Aucun fichier audio n'a pu être téléchargé "
                        f"({error_403_count} piste(s) bloquée(s) par erreur 403 — accès refusé par le serveur distant). "
                        "Ce contenu est probablement géo-restreint ou protégé par DRM."
                    )
                    logger.error(f"Phantom folder — {error_403_count} erreur(s) 403 | url={url}")
                else:
                    err_msg = (
                        "Aucun fichier audio n'a pu être téléchargé. "
                        "Vérifiez que l'URL est accessible et que les contenus sont disponibles dans votre région."
                    )
                    logger.error(f"Phantom folder — 0 fichier audio téléchargé | url={url}")
                await self._emit_task_done(task, {
                    "success": False,
                    "output_dir": None,
                    "album": None,
                    "error": err_msg,
                    "reason": "no_audio",
                    "cancelled": False,
                    "task_id": task["id"]
                })
                await self._broadcast_task(task, "status", {
                    "status": "error",
                    "message": err_msg,
                    "task_id": task["id"],
                    "remaining_in_queue": len(self.queue)
                })
                return {"success": False, "message": err_msg}

            # ── Promotion atomique finale : .downloading/<task_id>/<Album> → final_parent_dir/<Album> ──
            old_staged_dir = album_dir
            final_album_dir = await asyncio.to_thread(
                self._promote_staged_album,
                album_dir,
                staging_root,
                final_parent_dir
            )
            invalidate_album_cache(old_staged_dir)
            invalidate_album_cache(final_album_dir)
            self.current_album_dir = final_album_dir
            album_data = await asyncio.to_thread(get_album_info, final_album_dir)

            warning_msg = album_data.get("warning") if album_data else None

            # Avertissement de succès partiel si des pistes restent bloquées par 403 après rattrapage
            if error_403_count > 0:
                partial_warn = f"{error_403_count} piste(s) ont été ignorées (erreur 403 — accès refusé par le serveur distant)."
                warning_msg = f"{warning_msg} | {partial_warn}" if warning_msg else partial_warn
                logger.warning(f"Succès partiel — {error_403_count} piste(s) 403 ignorée(s) | url={url}")

            track_count = len(album_data.get("tracks", [])) if album_data else 0
            logger.info(f"Téléchargement terminé | album='{album_data.get('album_name', '?')}' | {track_count} piste(s) | path='{final_album_dir}' | url={url}")

            await self._emit_task_progress(task, {
                "stage": "done",
                "percent": 100.0,
                "task_id": task["id"]
            })
            await self._emit_task_done(task, {
                "success": True,
                "output_dir": final_album_dir,
                "album": album_data,
                "warning": warning_msg,
                "error": None,
                "cancelled": False,
                "task_id": task["id"]
            })
            await self._broadcast_task(task, "temp_updated", {"timestamp": time.time()})
            await self._broadcast_task(task, "status", {
                "status": "finished",
                "message": "Téléchargement terminé dans le dossier temporaire !",
                "album": album_data,
                "warning": warning_msg,
                "task_id": task["id"],
                "remaining_in_queue": len(self.queue)
            })

            return {"success": True, "album": album_data, "output_dir": str(final_album_dir), "warning": warning_msg}

        except Exception as e:
            if task.get("_cancelled"):
                aborted = await self._abort_if_cancelled(task, staging_root, batch_file_path)
                if aborted is not None:
                    return aborted
            logger.error(f"Exception inattendue lors du téléchargement | url={url} | {e}", exc_info=True)
            if batch_file_path and batch_file_path.exists():
                try:
                    batch_file_path.unlink()
                except Exception:
                    pass
            try:
                await asyncio.to_thread(safe_rmtree, staging_root)
            except Exception:
                pass
            await self._emit_task_done(task, {
                "success": False,
                "output_dir": None,
                "album": None,
                "error": str(e),
                "reason": "exception",
                "cancelled": False,
                "task_id": task["id"]
            })
            await self._broadcast_task(task, "status", {
                "status": "error",
                "message": str(e),
                "task_id": task["id"],
                "remaining_in_queue": len(self.queue)
            })
            return {"success": False, "message": str(e)}

    def _parse_progress_line(self, line: str) -> dict:
        info = {}
        pct_match = re.search(r"(\d{1,3}(?:\.\d+)?)%", line)
        if pct_match:
            info["percent"] = float(pct_match.group(1))

        speed_match = re.search(r"at\s+([0-9\.]+[kMG]iB/s)", line)
        if speed_match:
            info["speed"] = speed_match.group(1)

        eta_match = re.search(r"ETA\s+(\d+:\d+)", line)
        if eta_match:
            info["eta"] = eta_match.group(1)

        item_match = re.search(r"Downloading (?:item|video|track)?\s*(\d+)\s+of\s+(\d+)", line, re.IGNORECASE)
        if item_match:
            info["item_current"] = int(item_match.group(1))
            info["item_total"] = int(item_match.group(2))

        return info

    def cancel_current(self) -> bool:
        if self._cookie_refresh_in_flight and self._cookie_refresh_event is not None:
            self.notify_cookie_refresh_result(False, "cancelled")
        if self.is_downloading and self.current_task is not None:
            self.current_task["_cancelled"] = True
            if self.current_process is not None:
                self._kill_process_tree(self.current_process)
            return True
        if self.current_process and self.is_downloading:
            self._kill_process_tree(self.current_process)
            return True
        return False

    def cancel_all(self) -> bool:
        pending_removed = list(self.queue)
        self.queue.clear()
        for t in pending_removed:
            t["_cancelled"] = True
            t["status"] = "cancelled"
            self._emit_task_done_sync(t, {
                "success": False,
                "output_dir": None,
                "album": None,
                "error": "Téléchargement annulé.",
                "reason": "cancelled",
                "cancelled": True,
                "task_id": t.get("id")
            })
        canceled = self.cancel_current()
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self.broadcast_queue())
        except RuntimeError:
            pass
        return canceled

    def remove_from_queue(self, task_id: str) -> bool:
        removed_tasks = [t for t in self.queue if t.get("id") == task_id]
        if not removed_tasks:
            return False
        self.queue = [t for t in self.queue if t.get("id") != task_id]
        any_public = False
        for t in removed_tasks:
            t["_cancelled"] = True
            t["status"] = "cancelled"
            if not t.get("silent_guest_job"):
                any_public = True
            self._emit_task_done_sync(t, {
                "success": False,
                "output_dir": None,
                "album": None,
                "error": "Téléchargement annulé.",
                "reason": "cancelled",
                "cancelled": True,
                "task_id": t.get("id")
            })
        if any_public:
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self.broadcast_queue())
            except RuntimeError:
                pass
        return True

    def cancel_download(self, task_id: str) -> bool:
        """Annule une tâche qu'elle soit en cours de téléchargement actif ou en attente dans la file."""
        if self.current_task and self.current_task.get("id") == task_id:
            return self.cancel_current()
        return self.remove_from_queue(task_id)

download_manager = DownloadManager()

