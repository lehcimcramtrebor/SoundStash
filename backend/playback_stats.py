"""
Module de Statistiques de Lecture et d'Historique pour SoundStash.
Mémorise les écoutes de morceaux dans CONFIG_DIR / 'playback_stats.json' pour
permettre la génération de playlists intelligentes ("Les plus écoutés", "Pépites oubliées").
"""

import json
import os
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple

from backend.config import (
    CONFIG_DIR,
    STATS_FILE,
    atomic_write_json,
    config,
    from_portable_path,
    get_effective_stats_file,
    get_effective_video_dir,
    hydrate_stats_from_storage,
    serialize_stats_for_storage,
)
from backend.logger import get_logger

logger = get_logger(__name__)

_WINDOWS_RETRY_ERRORS = (5, 32, 33)


def _atomic_write_json_safe(path: Path | str, data: Any, indent: int = 2) -> None:
    """
    Écrit un objet JSON sur disque de façon strictement atomique :
    fichier .tmp dans le même dossier + flush() + os.fsync() + os.replace()
    avec court retry Windows (PermissionError / WinError 5, 32, 33) et nettoyage garanti du .tmp.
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
                if getattr(exc, "winerror", None) in _WINDOWS_RETRY_ERRORS and attempt < len(delays):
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


def _backup_corrupt_file(path: Path) -> Optional[Path]:
    """
    Met en quarantaine un fichier JSON vide ou corrompu vers `<nom>.corrupt.bak`
    afin de ne pas perdre de données forensiques tout en repartant sur un état sain.
    """
    if not path.exists():
        return None
    bak_path = path.with_name(f"{path.name}.corrupt.bak")
    delays = (0.05, 0.1, 0.15)
    for attempt in range(len(delays) + 1):
        try:
            os.replace(str(path), str(bak_path))
            logger.warning(f"Fichier corrompu sauvegardé en quarantaine : {bak_path}")
            return bak_path
        except PermissionError:
            if attempt < len(delays):
                time.sleep(delays[attempt])
        except OSError as exc:
            if getattr(exc, "winerror", None) in _WINDOWS_RETRY_ERRORS and attempt < len(delays):
                time.sleep(delays[attempt])
            else:
                break
    try:
        shutil.copy2(str(path), str(bak_path))
        try:
            path.unlink(missing_ok=True)
        except Exception:
            pass
        logger.warning(f"Fichier corrompu copié en quarantaine : {bak_path}")
        return bak_path
    except Exception as exc:
        logger.warning(f"Impossible de sauvegarder la copie .corrupt.bak pour {path} : {exc}")
        return None


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


class PlaybackStatsManager:
    """Gestionnaire persistant des écoutes et du classement des morceaux (compatible stockage portable .soundstash)."""

    def __init__(self, cfg: Any = None):
        self._cfg = cfg
        self._lock = threading.RLock()
        self.stats_file = get_effective_stats_file(cfg)
        self._cache: Dict[str, Dict[str, Any]] = {}
        self._load()

    @property
    def _stats(self) -> Dict[str, Dict[str, Any]]:
        """Alias mémoire pointant vers le dictionnaire hydraté des statistiques."""
        return self._cache

    def _get_path_roots(self) -> Tuple[str, str]:
        c = self._cfg if self._cfg is not None else config
        lib_dir = str(getattr(c, "library_dir", None) or "").strip()
        vid_dir = get_effective_video_dir(c)
        return lib_dir, vid_dir

    def _load(self):
        with self._lock:
            self.stats_file = get_effective_stats_file(self._cfg)
            if not self.stats_file.exists():
                self._cache = {}
                return
            try:
                raw_text = self.stats_file.read_text(encoding="utf-8")
                if not raw_text.strip():
                    raise ValueError("Fichier de statistiques vide")
                raw = json.loads(raw_text)
                if not isinstance(raw, dict):
                    raise ValueError(f"Structure JSON invalide (attendu dict, reçu {type(raw).__name__})")
                lib_dir, vid_dir = self._get_path_roots()
                hydrated = hydrate_stats_from_storage(raw, lib_dir, vid_dir)
                self._cache = {
                    k: v for k, v in hydrated.items() if isinstance(v, dict)
                } if isinstance(hydrated, dict) else {}
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as e:
                logger.warning(f"Statistiques corrompues dans {self.stats_file} ({e}) — sauvegarde .corrupt.bak et réinitialisation.")
                _backup_corrupt_file(self.stats_file)
                self._cache = {}
            except OSError as e:
                logger.warning(f"Impossible de lire {self.stats_file} : {e}")
                self._cache = {}
            except Exception as e:
                logger.warning(f"Erreur inattendue lecture {self.stats_file} ({e}) — sauvegarde .corrupt.bak et réinitialisation.")
                _backup_corrupt_file(self.stats_file)
                self._cache = {}

    def _save(self):
        with self._lock:
            try:
                self.stats_file = get_effective_stats_file(self._cfg)
                lib_dir, vid_dir = self._get_path_roots()
                portable_data = serialize_stats_for_storage(self._cache, lib_dir, vid_dir)
                _atomic_write_json_safe(self.stats_file, portable_data, indent=2)
            except Exception as e:
                logger.error(f"Erreur sauvegarde {self.stats_file} : {e}")

    def reload_storage(self, cfg: Any = None) -> Path:
        """Rebascule à chaud le fichier de statistiques et recharge les entrées hydratées."""
        with self._lock:
            self._cfg = cfg
            self.stats_file = get_effective_stats_file(cfg)
            self._load()
            return self.stats_file

    def get_stats(self) -> Dict[str, Dict[str, Any]]:
        """Retourne une copie superficielle du dictionnaire mémoire hydraté."""
        with self._lock:
            return dict(self._cache)

    def record_play(self, path: str, title: str = "", artist: str = "", album: str = "", genre: str = "", duration: float = 0.0, media_type: str = "audio") -> Dict[str, Any]:
        """Incrémente le compteur de lecture pour une piste donnée."""
        with self._lock:
            lib_dir, vid_dir = self._get_path_roots()
            resolved_input = from_portable_path(path, lib_dir, vid_dir) if path else ""
            try:
                norm_key = str(Path(resolved_input).resolve()).lower() if resolved_input else f"{artist.strip().lower()} - {title.strip().lower()}"
            except Exception:
                norm_key = os.path.normpath(resolved_input).lower() if resolved_input else f"{artist.strip().lower()} - {title.strip().lower()}"

            now = int(time.time())

            entry = self._cache.get(norm_key, {
                "path": resolved_input or path,
                "type": media_type or "audio",
                "title": title or "Titre inconnu",
                "artist": artist or "Artiste inconnu",
                "album": album or "",
                "genre": genre or "",
                "duration": duration,
                "play_count": 0,
                "first_played": now,
                "last_played": now
            })
            if resolved_input:
                entry["path"] = resolved_input

            entry["play_count"] = _safe_int(entry.get("play_count"), 0) + 1
            entry["last_played"] = now
            entry["type"] = media_type or entry.get("type", "audio")
            if title: entry["title"] = title
            if artist: entry["artist"] = artist
            if album: entry["album"] = album
            if genre: entry["genre"] = genre
            if duration > 0: entry["duration"] = duration

            self._cache[norm_key] = entry
            self._save()
            logger.info(f"Écoute enregistrée : '{entry['title']}' ({entry['artist']}) -> {entry['play_count']} écoute(s)")
            return entry

    def get_top_played(self, limit: int = 50, genre: Optional[str] = None, existing_only: bool = True) -> List[Dict[str, Any]]:
        """Retourne les pistes les plus écoutées, optionnellement filtrées par genre et vérifiées sur disque."""
        with self._lock:
            tracks = list(self._cache.values())
        if genre and genre.strip():
            target_g = genre.strip().lower()
            tracks = [t for t in tracks if target_g in str(t.get("genre", "")).lower()]

        if existing_only:
            valid_tracks = []
            for t in tracks:
                p = t.get("path")
                if p:
                    try:
                        if Path(p).is_file():
                            valid_tracks.append(t)
                    except Exception:
                        pass
            tracks = valid_tracks

        tracks.sort(key=lambda t: (_safe_int(t.get("play_count"), 0), _safe_int(t.get("last_played"), 0)), reverse=True)
        return tracks[:limit] if (limit and limit > 0) else tracks

    def prune_missing_files(self) -> int:
        """Nettoie l'historique des écoutes en supprimant les entrées de fichiers n'existant plus sur le disque."""
        with self._lock:
            keys_to_remove = []
            for k, v in self._cache.items():
                p = v.get("path")
                if p:
                    try:
                        if not Path(p).is_file():
                            keys_to_remove.append(k)
                    except Exception:
                        keys_to_remove.append(k)
                else:
                    keys_to_remove.append(k)

            if keys_to_remove:
                for k in keys_to_remove:
                    self._cache.pop(k, None)
                self._save()
                logger.info(f"Playback stats : {len(keys_to_remove)} piste(s) supprimée(s) du disque retirée(s) de l'historique.")
            return len(keys_to_remove)

    def get_play_count(self, path: str) -> int:
        """Retourne le nombre d'écoutes d'une piste en normalisant le chemin (insensible à la casse sous Windows)."""
        if not path:
            return 0
        with self._lock:
            lib_dir, vid_dir = self._get_path_roots()
            resolved = from_portable_path(path, lib_dir, vid_dir)
            try:
                norm_key = str(Path(resolved).resolve()).lower()
            except Exception:
                norm_key = os.path.normpath(resolved).lower()
            entry = self._cache.get(norm_key)
            if not entry and str(resolved) != norm_key:
                entry = self._cache.get(str(resolved))
            return _safe_int(entry.get("play_count"), 0) if entry else 0

    def remap_album_paths(self, old_dir: str | Path, new_dir: str | Path) -> int:
        """Remappe les chemins des pistes dans l'historique lors d'un renommage de dossier d'album."""
        try:
            old_p = Path(old_dir).resolve()
            old_str = str(old_p).lower().rstrip("\\/")
            new_p = Path(new_dir).resolve()
            new_str = str(new_p).rstrip("\\/")
        except Exception:
            old_str = str(old_dir).lower().rstrip("\\/")
            new_p = Path(new_dir)
            new_str = str(new_p).rstrip("\\/")

        if old_str == str(new_str).lower():
            return 0

        with self._lock:
            updated_count = 0
            new_cache = {}
            for k, v in self._cache.items():
                orig_p = v.get("path")
                if orig_p:
                    try:
                        norm_orig = str(Path(orig_p).resolve())
                    except Exception:
                        norm_orig = str(orig_p)

                    norm_lower = norm_orig.lower().rstrip("\\/")
                    if norm_lower == old_str or norm_lower.startswith(old_str + os.sep) or norm_lower.startswith(old_str + "/"):
                        sub_path = norm_orig[len(old_str):].lstrip("\\/")
                        remapped_path = str(new_p / sub_path) if sub_path else str(new_p)
                        v["path"] = remapped_path
                        try:
                            new_k = str(Path(remapped_path).resolve()).lower()
                        except Exception:
                            new_k = remapped_path.lower()
                        new_cache[new_k] = v
                        updated_count += 1
                        continue

                new_cache[k] = v

            if updated_count > 0:
                self._cache = new_cache
                self._save()
                logger.info(f"Playback stats : {updated_count} piste(s) remappée(s) de '{old_str}' vers '{new_str}'.")

            return updated_count

    def remap_file_paths(
        self,
        file_mapping: Dict[str, str],
        meta_updates: Optional[Dict[str, Dict[str, Any]]] = None
    ) -> int:
        """Remappe les chemins de fichiers individuels et leurs métadonnées dans l'historique d'écoute."""
        if not file_mapping:
            return 0

        norm_map: Dict[str, str] = {}
        norm_meta: Dict[str, Dict[str, Any]] = {}
        for old_p, new_p in file_mapping.items():
            try:
                old_k = str(Path(old_p).resolve()).lower()
                new_v = str(Path(new_p).resolve())
            except Exception:
                old_k = str(old_p).lower()
                new_v = str(new_p)
            norm_map[old_k] = new_v
            if meta_updates and old_p in meta_updates:
                norm_meta[old_k] = meta_updates[old_p]

        with self._lock:
            updated_count = 0
            new_cache: Dict[str, Dict[str, Any]] = {}
            for k, v in self._cache.items():
                orig_p = v.get("path") or ""
                try:
                    orig_k = str(Path(orig_p).resolve()).lower() if orig_p else k.lower()
                except Exception:
                    orig_k = (orig_p or k).lower()

                if orig_k in norm_map:
                    remapped = norm_map[orig_k]
                    v["path"] = remapped
                    upd = norm_meta.get(orig_k)
                    if upd:
                        if upd.get("title"):
                            v["title"] = upd["title"]
                        if upd.get("artist"):
                            v["artist"] = upd["artist"]
                        if upd.get("album"):
                            v["album"] = upd["album"]
                        if upd.get("genre"):
                            v["genre"] = upd["genre"]
                    try:
                        new_k = str(Path(remapped).resolve()).lower()
                    except Exception:
                        new_k = remapped.lower()
                    new_cache[new_k] = v
                    updated_count += 1
                else:
                    new_cache[k] = v

            if updated_count > 0:
                self._cache = new_cache
                self._save()
                logger.info(f"Playback stats : {updated_count} piste(s) remappée(s) après édition.")

            return updated_count

    def remove_paths(self, deleted_paths: List[str | Path]) -> int:
        """Supprime de l'historique les pistes correspondant à des fichiers ou dossiers supprimés."""
        if not deleted_paths:
            return 0

        norm_targets: List[str] = []
        for dp in deleted_paths:
            if not dp:
                continue
            try:
                norm_targets.append(str(Path(dp).resolve()).lower().rstrip("\\/"))
            except Exception:
                norm_targets.append(str(dp).lower().rstrip("\\/"))

        if not norm_targets:
            return 0

        with self._lock:
            keys_to_remove = []
            for k, v in self._cache.items():
                orig_p = v.get("path") or ""
                try:
                    nv = str(Path(orig_p).resolve()).lower().rstrip("\\/") if orig_p else ""
                except Exception:
                    nv = str(orig_p).lower().rstrip("\\/")
                if not nv:
                    continue
                for t in norm_targets:
                    if nv == t or nv.startswith(t + os.sep) or nv.startswith(t + "/"):
                        keys_to_remove.append(k)
                        break

            if keys_to_remove:
                for k in keys_to_remove:
                    self._cache.pop(k, None)
                self._save()
                logger.info(f"Playback stats : {len(keys_to_remove)} entrée(s) purgée(s) suite à suppression disque.")

            return len(keys_to_remove)

    def get_stats_summary(self) -> Dict[str, Any]:
        """Retourne un résumé global des écoutes."""
        with self._lock:
            total_plays = sum(_safe_int(t.get("play_count"), 0) for t in self._cache.values())
            return {
                "unique_tracks": len(self._cache),
                "total_plays": total_plays
            }

playback_stats = PlaybackStatsManager()

