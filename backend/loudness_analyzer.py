"""
Analyseur d'intensité sonore (ReplayGain / EBU R128 / LUFS) pour SoundStash v8.0.

Mesure l'intensité intégrée (Integrated Loudness en LUFS) et le True Peak (dBTP)
via `ffmpeg` (`loudnorm` JSON avec repli `ebur128`), calcule le gain d'ajustement
borné avec garde anti-écrêtage, et persiste les résultats dans SQLite (`backend/db.py`)
via un worker d'arrière-plan léger et proprement interruptible.
"""

from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Dict, Optional

from backend.config import FFMPEG_PATH, config, save_config
from backend.db import SoundStashDB, get_db, normalize_db_path
from backend.logger import get_logger

logger = get_logger(__name__)

DEFAULT_TARGET_LUFS = -14.0
MIN_TARGET_LUFS = -24.0
MAX_TARGET_LUFS = -8.0
MIN_GAIN_DB = -12.0
MAX_GAIN_DB = 12.0
TRUE_PEAK_CEILING_DB = -1.0
DEFAULT_FFMPEG_TIMEOUT = 30.0

_EBUR128_INTEGRATED_RE = re.compile(r"\bI:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS\b", re.IGNORECASE)
_EBUR128_PEAK_RE = re.compile(r"\bPeak:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS\b", re.IGNORECASE)


def _parse_finite_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    try:
        s = str(val).strip().lower()
        if not s or s in ("-inf", "+inf", "inf", "nan", "-nan"):
            return None
        num = float(s)
        return num if math.isfinite(num) else None
    except (ValueError, TypeError):
        return None


def parse_loudnorm_output(stderr_text: str) -> Optional[Dict[str, Optional[float]]]:
    """
    Extrait les métriques LUFS (`input_i`) et True Peak (`input_tp`) depuis la sortie
    stderr de `ffmpeg -af loudnorm=...:print_format=json -f null -` (ou repli `ebur128`).
    """
    if not stderr_text:
        return None

    # 1. Extraction du dernier bloc JSON produit par le filtre loudnorm
    # On parcourt depuis la fin pour isoler le bloc contenant "input_i".
    end_idx = stderr_text.rfind("}")
    while end_idx != -1:
        start_idx = stderr_text.rfind("{", 0, end_idx)
        if start_idx == -1:
            break
        candidate = stderr_text[start_idx : end_idx + 1]
        if '"input_i"' in candidate:
            try:
                parsed = json.loads(candidate)
                if isinstance(parsed, dict):
                    lufs = _parse_finite_float(parsed.get("input_i"))
                    if lufs is not None:
                        return {
                            "lufs": round(lufs, 2),
                            "input_tp": _parse_finite_float(parsed.get("input_tp")),
                            "input_lra": _parse_finite_float(parsed.get("input_lra")),
                            "input_thresh": _parse_finite_float(parsed.get("input_thresh")),
                        }
            except json.JSONDecodeError:
                pass
        end_idx = stderr_text.rfind("}", 0, start_idx)

    # 2. Repli : sortie texte du filtre ebur128 (Summary -> I: -14.2 LUFS)
    matches = _EBUR128_INTEGRATED_RE.findall(stderr_text)
    if matches:
        lufs = _parse_finite_float(matches[-1])
        if lufs is not None:
            peak_matches = _EBUR128_PEAK_RE.findall(stderr_text)
            peak_val = _parse_finite_float(peak_matches[-1]) if peak_matches else None
            return {
                "lufs": round(lufs, 2),
                "input_tp": peak_val,
                "input_lra": None,
                "input_thresh": None,
            }

    return None


def compute_gain_db(
    measured_lufs: float,
    target_lufs: float = DEFAULT_TARGET_LUFS,
    input_tp: Optional[float] = None,
) -> float:
    """
    Calcule le gain d'ajustement en dB vers `target_lufs` avec :
    - Garde anti-écrêtage True Peak si `input_tp` est disponible (`min(gain, -1.0 - input_tp)`).
    - Bornes de sécurité strictes `[-12.0, +12.0]` dB.
    """
    gain = float(target_lufs) - float(measured_lufs)
    if input_tp is not None and math.isfinite(float(input_tp)):
        max_safe_gain = TRUE_PEAK_CEILING_DB - float(input_tp)
        gain = min(gain, max_safe_gain)
    gain = max(MIN_GAIN_DB, min(MAX_GAIN_DB, gain))
    return round(gain, 2)


def analyze_track_file(
    filepath: Path | str,
    target_lufs: float = DEFAULT_TARGET_LUFS,
    timeout: float = DEFAULT_FFMPEG_TIMEOUT,
    ffmpeg_path: Optional[str] = None,
) -> Optional[Dict[str, Optional[float]]]:
    """
    Analyse un fichier audio local via FFmpeg (`loudnorm` JSON) et retourne
    `{"lufs": float, "gain_db": float, "input_tp": Optional[float]}` ou `None` en cas d'échec.
    """
    p = Path(filepath)
    if not p.is_file():
        return None

    ffmpeg_bin = str(ffmpeg_path or FFMPEG_PATH)
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-nostats",
        "-i",
        str(p),
        "-vn",
        "-af",
        "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
        "-f",
        "null",
        "-",
    ]
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=creationflags,
        )
    except subprocess.TimeoutExpired:
        logger.warning(f"[Loudness] Timeout FFmpeg ({timeout}s) ignoré pour : {p.name}")
        return None
    except FileNotFoundError:
        logger.warning(f"[Loudness] FFmpeg introuvable : {ffmpeg_bin}")
        return None
    except OSError as exc:
        logger.warning(f"[Loudness] Erreur OS FFmpeg pour {p.name} : {exc}")
        return None

    if proc.returncode != 0:
        logger.debug(f"[Loudness] FFmpeg code {proc.returncode} sur {p.name}")
        return None

    parsed = parse_loudnorm_output(proc.stderr or "")
    if not parsed or parsed.get("lufs") is None:
        logger.debug(f"[Loudness] Sortie loudnorm non exploitable pour {p.name}")
        return None

    lufs = float(parsed["lufs"])
    input_tp = parsed.get("input_tp")
    gain_db = compute_gain_db(lufs, target_lufs=target_lufs, input_tp=input_tp)
    return {
        "lufs": lufs,
        "gain_db": gain_db,
        "input_tp": input_tp,
    }


def _clamp_target_lufs(val: Optional[float]) -> float:
    if val is None:
        val = getattr(config, "audio_lufs_target", DEFAULT_TARGET_LUFS)
    try:
        num = float(val)
        if not math.isfinite(num):
            return DEFAULT_TARGET_LUFS
        return round(max(MIN_TARGET_LUFS, min(MAX_TARGET_LUFS, num)), 1)
    except (ValueError, TypeError):
        return DEFAULT_TARGET_LUFS


class LoudnessAnalyzer:
    """
    Worker d'arrière-plan léger (1 thread dédié) analysant la bibliothèque audio
    et stockant `lufs` et `gain_db` dans SQLite sans perturber la lecture.
    """

    def __init__(
        self,
        db: Optional[SoundStashDB] = None,
        ffmpeg_path: Optional[str] = None,
        per_track_timeout: float = DEFAULT_FFMPEG_TIMEOUT,
        pause_between_tracks: float = 0.05,
    ):
        self._db = db
        self.ffmpeg_path = ffmpeg_path
        self.per_track_timeout = float(per_track_timeout)
        self.pause_between_tracks = max(0.0, float(pause_between_tracks))

        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

        self._running = False
        self._current_track: Optional[str] = None
        self._target_lufs: float = _clamp_target_lufs(None)
        self._last_error: Optional[str] = None
        self._processed_in_run: int = 0
        self._failed_in_run: int = 0

    def _get_db(self) -> SoundStashDB:
        return self._db if self._db is not None else get_db()

    def _sync_in_memory_indexer(self, track_path: str, lufs: float, gain_db: float) -> None:
        """Met à jour de façon opportuniste l'entrée IndexedTrack en mémoire si présente."""
        if self._db is not None:
            return
        try:
            from backend.library_indexer import library_indexer

            norm_target = normalize_db_path(track_path).lower()
            target_parent = normalize_db_path(Path(track_path).parent).lower()
            target_name = Path(track_path).name.lower()
            for alb in list(library_indexer.albums):
                if normalize_db_path(alb.path).lower() != target_parent:
                    continue
                for tr in getattr(alb, "tracks", []) or []:
                    cand = normalize_db_path(Path(alb.path) / (tr.filename or "")).lower()
                    if cand == norm_target or (tr.filename and tr.filename.lower() == target_name):
                        tr.lufs = lufs
                        tr.gain_db = gain_db
                        return
        except Exception:
            pass

    def _persist_scan_resume(self, enabled: bool) -> None:
        """Met à jour et persiste le drapeau de reprise auto uniquement si sa valeur change."""
        desired = bool(enabled)
        try:
            current = bool(getattr(config, "audio_lufs_scan_resume", False))
            if current == desired:
                return
            config.audio_lufs_scan_resume = desired
            save_config(config)
        except Exception as exc:
            logger.debug(f"[Loudness] Impossible de persister audio_lufs_scan_resume : {exc}")

    def start_scan(
        self,
        force: bool = False,
        target_lufs: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Démarre ou reprend l'analyse LUFS en tâche de fond."""
        with self._lock:
            eff_target = _clamp_target_lufs(target_lufs)
            self._target_lufs = eff_target
            if self._running and self._thread and self._thread.is_alive():
                self._persist_scan_resume(True)
                status = self.get_status()
                status["already_running"] = True
                return status

            self._stop_event.clear()
            self._running = True
            self._current_track = None
            self._last_error = None
            self._processed_in_run = 0
            self._failed_in_run = 0
            self._persist_scan_resume(True)

            self._thread = threading.Thread(
                target=self._worker_loop,
                args=(bool(force), eff_target),
                name="SoundStash-LoudnessWorker",
                daemon=True,
            )
            self._thread.start()
            status = self.get_status()
            status["started"] = True
            return status

    def _worker_loop(self, force: bool, target_lufs: float) -> None:
        db = self._get_db()
        completed_naturally = False
        try:
            tracks = db.get_tracks_missing_loudness(force=force)
            for tr in tracks:
                if self._stop_event.is_set():
                    break
                raw_path = tr.get("path") or ""
                if not raw_path:
                    continue
                with self._lock:
                    self._current_track = raw_path

                p = Path(raw_path)
                if not p.is_file():
                    continue

                res = analyze_track_file(
                    p,
                    target_lufs=target_lufs,
                    timeout=self.per_track_timeout,
                    ffmpeg_path=self.ffmpeg_path,
                )
                if self._stop_event.is_set():
                    break

                if res is not None and res.get("lufs") is not None and res.get("gain_db") is not None:
                    db.update_track_loudness(raw_path, res["lufs"], res["gain_db"])
                    self._sync_in_memory_indexer(raw_path, float(res["lufs"]), float(res["gain_db"]))
                    with self._lock:
                        self._processed_in_run += 1
                else:
                    with self._lock:
                        self._failed_in_run += 1

                if self.pause_between_tracks > 0:
                    if self._stop_event.wait(self.pause_between_tracks):
                        break
            if not self._stop_event.is_set():
                completed_naturally = True
        except Exception as exc:
            logger.error(f"[Loudness] Erreur worker d'analyse : {exc}")
            with self._lock:
                self._last_error = str(exc)
        finally:
            with self._lock:
                self._running = False
                self._current_track = None
                if completed_naturally and not self._stop_event.is_set():
                    self._persist_scan_resume(False)

    def stop(
        self,
        wait: bool = True,
        timeout: float = 2.0,
        clear_resume: bool = False,
    ) -> Dict[str, Any]:
        """Arrête proprement le worker d'arrière-plan."""
        with self._lock:
            self._stop_event.set()
            if clear_resume:
                self._persist_scan_resume(False)
            th = self._thread
        if wait and th is not None and th.is_alive() and threading.current_thread() is not th:
            th.join(timeout=timeout)
        with self._lock:
            if th is None or not th.is_alive():
                self._running = False
                self._current_track = None
        return self.get_status()

    def get_status(self) -> Dict[str, Any]:
        """Retourne l'état courant du worker et la progression SQLite."""
        stats = {"total": 0, "analyzed": 0, "pending": 0}
        try:
            stats = self._get_db().get_loudness_stats()
        except Exception as exc:
            logger.debug(f"[Loudness] Impossible de lire get_loudness_stats : {exc}")

        with self._lock:
            return {
                "running": bool(self._running),
                "total": int(stats["total"]),
                "analyzed": int(stats["analyzed"]),
                "pending": int(stats["pending"]),
                "current_track": self._current_track,
                "target_lufs": self._target_lufs,
                "last_error": self._last_error,
            }

    def get_track_loudness_info(
        self,
        path: Path | str,
        analyze_if_missing: bool = False,
        target_lufs: Optional[float] = None,
    ) -> Dict[str, Any]:
        """
        Retourne `lufs` et `gain_db` depuis SQLite pour une piste locale.
        Si `analyze_if_missing=True` et aucune mesure n'existe, analyse à la volée.
        """
        db = self._get_db()
        eff_target = _clamp_target_lufs(target_lufs)
        norm_path = normalize_db_path(path)
        entry = db.get_track_loudness(norm_path) if norm_path else None

        lufs = entry.get("lufs") if entry else None
        gain_db = entry.get("gain_db") if entry else None

        if lufs is None and analyze_if_missing and norm_path and Path(norm_path).is_file():
            res = analyze_track_file(
                norm_path,
                target_lufs=eff_target,
                timeout=self.per_track_timeout,
                ffmpeg_path=self.ffmpeg_path,
            )
            if res is not None and res.get("lufs") is not None:
                lufs = float(res["lufs"])
                gain_db = float(res["gain_db"])
                db.update_track_loudness(norm_path, lufs, gain_db)
                self._sync_in_memory_indexer(norm_path, lufs, gain_db)

        if lufs is not None:
            # Recalculer gain_db dynamiquement si une cible différente est demandée
            if target_lufs is not None:
                gain_db = compute_gain_db(float(lufs), target_lufs=eff_target)
            elif gain_db is None:
                gain_db = compute_gain_db(float(lufs), target_lufs=eff_target)

        return {
            "path": norm_path,
            "lufs": lufs,
            "gain_db": gain_db,
            "analyzed": lufs is not None,
            "target_lufs": eff_target,
        }


# Instance singleton globale
loudness_analyzer = LoudnessAnalyzer()
