"""
Couche de persistance SQLite locale pour SoundStash v8.0.

Fournit un accès thread-safe, résilient à la corruption (quarantaine .corrupt.bak +
reconstruction automatique), configuré en mode WAL avec versionnage de schéma via
PRAGMA user_version, sans aucune dépendance externe (bibliothèque standard sqlite3).
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import threading
import time
import weakref
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from backend.config import CONFIG_DIR
from backend.logger import get_logger

logger = get_logger(__name__)

SCHEMA_VERSION = 2

_ACTIVE_DB_INSTANCES: "weakref.WeakSet[SoundStashDB]" = weakref.WeakSet()
_REGISTRY_LOCK = threading.Lock()

_TRACK_CORE_COLUMNS = (
    "path",
    "title",
    "artist",
    "album",
    "album_artist",
    "genre",
    "year",
    "track_number",
    "disc_number",
    "disc_total",
    "duration",
    "bitrate",
    "sample_rate",
    "file_size",
    "mtime",
    "folder_path",
    "cover_path",
    "lufs",
    "gain_db",
    "audio_hash",
    "lyrics_offset_ms",
    "extra_json",
)

_TRACK_CORE_SET = frozenset(_TRACK_CORE_COLUMNS)

_ALBUM_CORE_COLUMNS = (
    "album_key",
    "name",
    "artist",
    "year",
    "genre",
    "folder_path",
    "cover_path",
    "track_count",
    "total_duration",
    "extra_json",
)

_ALBUM_CORE_SET = frozenset(_ALBUM_CORE_COLUMNS)

_SCHEMA_V1_SQL = """
CREATE TABLE IF NOT EXISTS tracks (
    path TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    album_artist TEXT DEFAULT '',
    genre TEXT,
    year TEXT,
    track_number INTEGER,
    disc_number INTEGER,
    disc_total INTEGER,
    duration REAL,
    bitrate INTEGER,
    sample_rate INTEGER,
    file_size INTEGER,
    mtime REAL DEFAULT 0.0,
    folder_path TEXT NOT NULL DEFAULT '',
    cover_path TEXT,
    lufs REAL,
    gain_db REAL,
    audio_hash TEXT,
    lyrics_offset_ms INTEGER NOT NULL DEFAULT 0,
    extra_json TEXT
);

CREATE TABLE IF NOT EXISTS lyrics_cache (
    track_key TEXT PRIMARY KEY,
    path TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    duration REAL NOT NULL DEFAULT 0.0,
    status TEXT NOT NULL DEFAULT 'not_found',
    synced INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'none',
    lines_json TEXT NOT NULL DEFAULT '[]',
    plain_text TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS lyrics_offsets (
    track_key TEXT PRIMARY KEY,
    path TEXT NOT NULL DEFAULT '',
    offset_ms INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS albums (
    album_key TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    year TEXT,
    genre TEXT,
    folder_path TEXT NOT NULL DEFAULT '',
    cover_path TEXT,
    track_count INTEGER NOT NULL DEFAULT 0,
    total_duration REAL NOT NULL DEFAULT 0.0,
    extra_json TEXT
);

CREATE TABLE IF NOT EXISTS usb_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    last_sync_at REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre);
CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
CREATE INDEX IF NOT EXISTS idx_tracks_folder_path ON tracks(folder_path);
CREATE INDEX IF NOT EXISTS idx_tracks_mtime ON tracks(mtime);

CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist);
CREATE INDEX IF NOT EXISTS idx_albums_genre ON albums(genre);
CREATE INDEX IF NOT EXISTS idx_albums_folder_path ON albums(folder_path);
"""


def get_default_db_path() -> Path:
    """Retourne l'emplacement par défaut de soundstash.db dans le dossier de données."""
    override = os.environ.get("SOUNDSTASH_DB_PATH")
    if override and override.strip():
        return Path(override).expanduser().resolve()
    return CONFIG_DIR / "soundstash.db"


def normalize_db_path(path: Path | str | None) -> str:
    """
    Normalise un chemin de fichier ou de dossier de façon déterministe
    (séparateurs natifs OS, suppression de '.' / '..' et slash final superflu).
    """
    if path is None:
        return ""
    raw = str(path).strip()
    if not raw:
        return ""
    return os.path.normpath(raw)


def _safe_int(val: Any) -> Optional[int]:
    if val is None or val == "":
        return None
    try:
        return int(val)
    except (ValueError, TypeError):
        return None


def _safe_float(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (ValueError, TypeError):
        return None


def _safe_str(val: Any, default: Optional[str] = "") -> Optional[str]:
    if val is None:
        return default
    return str(val)


def _merge_extra_json(item: Dict[str, Any], core_set: frozenset) -> Optional[str]:
    extra: Dict[str, Any] = {}
    existing_extra = item.get("extra_json")
    if isinstance(existing_extra, dict):
        extra.update(existing_extra)
    elif isinstance(existing_extra, str) and existing_extra.strip():
        try:
            parsed = json.loads(existing_extra)
            if isinstance(parsed, dict):
                extra.update(parsed)
        except Exception:
            pass

    for k, v in item.items():
        if k not in core_set:
            extra[k] = v

    if not extra:
        return None
    try:
        return json.dumps(extra, ensure_ascii=False, separators=(",", ":"))
    except Exception:
        return None


def _row_to_track_dict(row: sqlite3.Row) -> Dict[str, Any]:
    data = dict(row)
    extra_raw = data.get("extra_json")
    if isinstance(extra_raw, str) and extra_raw.strip():
        try:
            parsed = json.loads(extra_raw)
            if isinstance(parsed, dict):
                data["extra"] = parsed
                for k, v in parsed.items():
                    if k not in data:
                        data[k] = v
        except Exception:
            pass
    return data


def _row_to_album_dict(row: sqlite3.Row) -> Dict[str, Any]:
    data = dict(row)
    extra_raw = data.get("extra_json")
    if isinstance(extra_raw, str) and extra_raw.strip():
        try:
            parsed = json.loads(extra_raw)
            if isinstance(parsed, dict):
                data["extra"] = parsed
                for k, v in parsed.items():
                    if k not in data:
                        data[k] = v
        except Exception:
            pass
    return data


class SoundStashDB:
    """
    Gestionnaire SQLite local thread-safe pour SoundStash.

    - Connexion dédiée par thread (avec check_same_thread=False pour permettre
      un nettoyage propre cross-thread dans close_all_connections()).
    - Sérialisation des écritures via RLock + WAL + busy_timeout=5000.
    - Auto-vérification (PRAGMA quick_check) et quarantaine .corrupt.bak en cas
      de base illisible ou corrompue.
    """

    def __init__(self, db_path: Optional[Path | str] = None, auto_init: bool = True):
        self.db_path = Path(db_path) if db_path is not None else get_default_db_path()
        self._conn_lock = threading.RLock()
        self._write_lock = threading.RLock()
        self._connections: Dict[int, sqlite3.Connection] = {}
        self._initialized = False
        self.recovered_from_corruption = False

        with _REGISTRY_LOCK:
            _ACTIVE_DB_INSTANCES.add(self)

        if auto_init:
            self.ensure_initialized()

    # ------------------------------------------------------------------
    # Initialisation, PRAGMAs, versionnage et résilience corruption
    # ------------------------------------------------------------------

    def _apply_pragmas(self, conn: sqlite3.Connection) -> None:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")

    def _open_raw_connection(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            str(self.db_path),
            timeout=10.0,
            isolation_level=None,  # autocommit par défaut, transactions explicites BEGIN/COMMIT
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        return conn

    def _quarantine_corrupt_db(self, reason: str) -> None:
        """Déplace la base corrompue vers <db_name>.corrupt.bak et purge les sidecars WAL/SHM."""
        self.close_all_connections()
        bak_path = self.db_path.with_name(self.db_path.name + ".corrupt.bak")
        logger.warning(
            f"Base SQLite corrompue détectée ({self.db_path}) : {reason}. "
            f"Mise en quarantaine vers {bak_path} et reconstruction automatique."
        )

        # Supprimer les éventuels fichiers sidecar -wal / -shm corrompus
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = Path(str(self.db_path) + suffix)
            if sidecar.exists():
                try:
                    sidecar.unlink()
                except Exception:
                    pass

        if self.db_path.exists():
            try:
                if bak_path.exists():
                    try:
                        bak_path.unlink()
                    except Exception:
                        pass
                shutil.move(str(self.db_path), str(bak_path))
            except Exception as move_exc:
                logger.warning(f"Impossible de déplacer la base corrompue vers {bak_path}: {move_exc}")
                try:
                    shutil.copy2(str(self.db_path), str(bak_path))
                except Exception:
                    pass
                try:
                    self.db_path.unlink()
                except Exception:
                    pass

        self.recovered_from_corruption = True
        self._initialized = False

    def _check_integrity_and_schema(self, conn: sqlite3.Connection) -> None:
        """Vérifie l'intégrité via PRAGMA quick_check puis applique/migre le schéma."""
        rows = conn.execute("PRAGMA quick_check").fetchall()
        if not rows or any(str(r[0]).strip().lower() != "ok" for r in rows):
            details = "; ".join(str(r[0]) for r in rows) if rows else "empty quick_check"
            raise sqlite3.DatabaseError(f"PRAGMA quick_check failed: {details}")

        self._apply_pragmas(conn)

        cur_ver_row = conn.execute("PRAGMA user_version").fetchone()
        current_version = int(cur_ver_row[0]) if cur_ver_row else 0

        if current_version == 0:
            conn.execute("BEGIN IMMEDIATE")
            try:
                for stmt in _SCHEMA_V1_SQL.strip().split(";"):
                    s = stmt.strip()
                    if s:
                        conn.execute(s)
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        elif current_version < SCHEMA_VERSION:
            self._migrate_schema(conn, current_version)
        elif current_version > SCHEMA_VERSION:
            logger.warning(
                f"Version de schéma SQLite ({current_version}) supérieure à la version "
                f"attendue ({SCHEMA_VERSION}) dans {self.db_path}."
            )
        else:
            # S'assurer que toutes les tables/index et colonnes v2 existent
            conn.execute("BEGIN IMMEDIATE")
            try:
                for stmt in _SCHEMA_V1_SQL.strip().split(";"):
                    s = stmt.strip()
                    if s:
                        conn.execute(s)
                self._ensure_tracks_lyrics_column(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def _ensure_tracks_lyrics_column(self, conn: sqlite3.Connection) -> None:
        cols = {str(r["name"]).lower() for r in conn.execute("PRAGMA table_info(tracks)").fetchall()}
        if "lyrics_offset_ms" not in cols:
            conn.execute("ALTER TABLE tracks ADD COLUMN lyrics_offset_ms INTEGER NOT NULL DEFAULT 0")
        if "disc_number" not in cols:
            conn.execute("ALTER TABLE tracks ADD COLUMN disc_number INTEGER")
        if "disc_total" not in cols:
            conn.execute("ALTER TABLE tracks ADD COLUMN disc_total INTEGER")

    def _migrate_schema(self, conn: sqlite3.Connection, current_version: int) -> None:
        """Migrations incrémentales de schéma SQLite (v1 -> v2 : cache paroles & lyrics_offset_ms)."""
        conn.execute("BEGIN IMMEDIATE")
        try:
            for stmt in _SCHEMA_V1_SQL.strip().split(";"):
                s = stmt.strip()
                if s:
                    conn.execute(s)
            if current_version < 2:
                self._ensure_tracks_lyrics_column(conn)
            conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            conn.execute("COMMIT")
            logger.info(f"Migration schéma SQLite {current_version} -> {SCHEMA_VERSION} terminée.")
        except Exception:
            conn.execute("ROLLBACK")
            raise

    def ensure_initialized(self) -> None:
        """Initialise la base SQLite avec protection anti-corruption et reconstruction auto."""
        with self._conn_lock:
            if self._initialized and self.db_path.exists():
                return

            with self._write_lock:
                if self._initialized and self.db_path.exists():
                    return

                for attempt in range(2):
                    conn: Optional[sqlite3.Connection] = None
                    try:
                        conn = self._open_raw_connection()
                        self._check_integrity_and_schema(conn)
                        tid = threading.get_ident()
                        old = self._connections.get(tid)
                        if old is not None and old is not conn:
                            try:
                                old.close()
                            except Exception:
                                pass
                        self._connections[tid] = conn
                        self._initialized = True
                        return
                    except (sqlite3.DatabaseError, sqlite3.OperationalError) as exc:
                        if conn is not None:
                            try:
                                conn.close()
                            except Exception:
                                pass
                        if attempt == 0:
                            self._quarantine_corrupt_db(str(exc))
                            continue
                        logger.error(f"Échec critique d'initialisation SQLite ({self.db_path}): {exc}")
                        raise

    def get_connection(self) -> sqlite3.Connection:
        """Retourne la connexion SQLite dédiée au thread courant."""
        self.ensure_initialized()
        tid = threading.get_ident()
        with self._conn_lock:
            conn = self._connections.get(tid)
            if conn is not None:
                return conn
            conn = self._open_raw_connection()
            self._apply_pragmas(conn)
            self._connections[tid] = conn
            return conn

    def close_all_connections(self) -> None:
        """
        Exécute un checkpoint WAL TRUNCATE puis ferme toutes les connexions ouvertes
        (libère immédiatement les verrous fichiers Windows pour arrêt / migration / tests).
        """
        with self._write_lock:
            with self._conn_lock:
                conns = list(self._connections.values())
                self._connections.clear()

                checkpoint_done = False
                # Fermer d'abord toutes les connexions sauf la dernière, puis faire
                # le checkpoint WAL TRUNCATE sur l'unique connexion restante avant de la fermer.
                for conn in conns[:-1]:
                    try:
                        conn.close()
                    except Exception:
                        pass

                if conns:
                    last_conn = conns[-1]
                    try:
                        last_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                        checkpoint_done = True
                    except Exception:
                        pass
                    try:
                        last_conn.close()
                    except Exception:
                        pass

                # Si un fichier -wal résiduel subsiste alors qu'aucune connexion n'était ouverte
                wal_path = Path(str(self.db_path) + "-wal")
                if not checkpoint_done and self.db_path.exists() and wal_path.exists():
                    tmp_conn: Optional[sqlite3.Connection] = None
                    try:
                        tmp_conn = self._open_raw_connection()
                        tmp_conn.execute("PRAGMA busy_timeout=5000")
                        tmp_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    except Exception:
                        pass
                    finally:
                        if tmp_conn is not None:
                            try:
                                tmp_conn.close()
                            except Exception:
                                pass

                self._initialized = False

    def _run_write_tx(self, fn):
        """Exécute un callable(conn) dans une transaction BEGIN IMMEDIATE thread-safe."""
        with self._write_lock:
            conn = self.get_connection()
            retries = 4
            for attempt in range(retries):
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    try:
                        result = fn(conn)
                        conn.execute("COMMIT")
                        return result
                    except Exception:
                        try:
                            conn.execute("ROLLBACK")
                        except Exception:
                            pass
                        raise
                except sqlite3.OperationalError as exc:
                    msg = str(exc).lower()
                    if ("locked" in msg or "busy" in msg) and attempt < retries - 1:
                        time.sleep(0.05 * (attempt + 1))
                        continue
                    raise

    # ------------------------------------------------------------------
    # Opérations Pistes (tracks)
    # ------------------------------------------------------------------

    def _prepare_track_tuple(self, item: Dict[str, Any]) -> Optional[Tuple[Any, ...]]:
        raw_path = item.get("path")
        norm_path = normalize_db_path(raw_path)
        if not norm_path:
            return None

        folder_raw = item.get("folder_path")
        folder_norm = normalize_db_path(folder_raw) if folder_raw else normalize_db_path(Path(norm_path).parent)
        cover_raw = item.get("cover_path")
        cover_val = str(cover_raw) if cover_raw else None

        extra_json = _merge_extra_json(item, _TRACK_CORE_SET)

        return (
            norm_path,
            _safe_str(item.get("title"), "") or "",
            _safe_str(item.get("artist"), "") or "",
            _safe_str(item.get("album"), "") or "",
            _safe_str(item.get("album_artist"), "") or "",
            _safe_str(item.get("genre"), None),
            _safe_str(item.get("year"), None),
            _safe_int(item.get("track_number")),
            _safe_int(item.get("disc_number")),
            _safe_int(item.get("disc_total")),
            _safe_float(item.get("duration")),
            _safe_int(item.get("bitrate")),
            _safe_int(item.get("sample_rate")),
            _safe_int(item.get("file_size")),
            _safe_float(item.get("mtime")) or 0.0,
            folder_norm,
            cover_val,
            _safe_float(item.get("lufs")),
            _safe_float(item.get("gain_db")),
            _safe_str(item.get("audio_hash"), None),
            extra_json,
        )

    def upsert_tracks_batch(self, tracks: Sequence[Dict[str, Any]]) -> int:
        """
        Insère ou met à jour un lot de pistes en une seule transaction.
        Préserve automatiquement les colonnes v8 (lufs, gain_db, audio_hash)
        lorsqu'elles ne sont pas fournies (None) dans une ré-indexation.
        """
        rows: List[Tuple[Any, ...]] = []
        for item in tracks:
            if not isinstance(item, dict):
                continue
            tup = self._prepare_track_tuple(item)
            if tup is not None:
                rows.append(tup)

        if not rows:
            return 0

        sql = """
            INSERT INTO tracks (
                path, title, artist, album, album_artist, genre, year,
                track_number, disc_number, disc_total, duration, bitrate, sample_rate,
                file_size, mtime, folder_path, cover_path,
                lufs, gain_db, audio_hash, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                album_artist = excluded.album_artist,
                genre = excluded.genre,
                year = excluded.year,
                track_number = excluded.track_number,
                disc_number = excluded.disc_number,
                disc_total = excluded.disc_total,
                duration = excluded.duration,
                bitrate = excluded.bitrate,
                sample_rate = excluded.sample_rate,
                file_size = excluded.file_size,
                mtime = excluded.mtime,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                lufs = COALESCE(excluded.lufs, tracks.lufs),
                gain_db = COALESCE(excluded.gain_db, tracks.gain_db),
                audio_hash = COALESCE(excluded.audio_hash, tracks.audio_hash),
                extra_json = excluded.extra_json
        """

        def _op(conn: sqlite3.Connection) -> int:
            conn.executemany(sql, rows)
            return len(rows)

        return int(self._run_write_tx(_op))

    def delete_missing_tracks(
        self,
        valid_paths: Iterable[Path | str],
        folder_path: Optional[Path | str] = None,
    ) -> int:
        """
        Supprime de la table `tracks` toutes les pistes absentes de `valid_paths`.
        Si `folder_path` est fourni, limite le nettoyage à ce dossier d'album.
        """
        valid_set = {normalize_db_path(p) for p in valid_paths if normalize_db_path(p)}
        norm_folder = normalize_db_path(folder_path) if folder_path is not None else None

        def _op(conn: sqlite3.Connection) -> int:
            if norm_folder:
                existing_rows = conn.execute(
                    "SELECT path FROM tracks WHERE folder_path = ?",
                    (norm_folder,),
                ).fetchall()
            else:
                existing_rows = conn.execute("SELECT path FROM tracks").fetchall()

            to_delete = [r["path"] for r in existing_rows if r["path"] not in valid_set]
            if not to_delete:
                return 0

            deleted = 0
            chunk_size = 500
            for i in range(0, len(to_delete), chunk_size):
                chunk = to_delete[i : i + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                cur = conn.execute(f"DELETE FROM tracks WHERE path IN ({placeholders})", chunk)
                deleted += cur.rowcount if cur.rowcount and cur.rowcount > 0 else len(chunk)
            return deleted

        return int(self._run_write_tx(_op))

    def get_all_tracks(
        self,
        limit: Optional[int] = None,
        offset: int = 0,
        folder_path: Optional[Path | str] = None,
    ) -> List[Dict[str, Any]]:
        """Retourne les pistes stockées (avec champs extra_json dépliés)."""
        conn = self.get_connection()
        clauses: List[str] = []
        params: List[Any] = []

        if folder_path is not None:
            clauses.append("folder_path = ?")
            params.append(normalize_db_path(folder_path))

        sql = "SELECT * FROM tracks"
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, COALESCE(disc_number, 1), COALESCE(track_number, 0), title COLLATE NOCASE"

        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params.extend([int(limit), int(offset)])

        rows = conn.execute(sql, params).fetchall()
        return [_row_to_track_dict(r) for r in rows]

    def search_tracks_sql(
        self,
        query: str = "",
        artist: Optional[str] = None,
        album: Optional[str] = None,
        genre: Optional[str] = None,
        title: Optional[str] = None,
        folder_path: Optional[Path | str] = None,
        limit: int = 200,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        """
        Recherche SQL rapide et indexée sur les pistes par requête libre et/ou filtres
        (artiste, album, titre, genre, dossier).
        """
        conn = self.get_connection()
        clauses: List[str] = []
        params: List[Any] = []

        if query and query.strip():
            tokens = [tok.strip() for tok in query.strip().split() if tok.strip()]
            for tok in tokens:
                like_val = f"%{tok}%"
                clauses.append(
                    "(title LIKE ? COLLATE NOCASE OR artist LIKE ? COLLATE NOCASE "
                    "OR album LIKE ? COLLATE NOCASE OR album_artist LIKE ? COLLATE NOCASE "
                    "OR genre LIKE ? COLLATE NOCASE)"
                )
                params.extend([like_val, like_val, like_val, like_val, like_val])

        if artist and artist.strip():
            clauses.append("(artist LIKE ? COLLATE NOCASE OR album_artist LIKE ? COLLATE NOCASE)")
            like_art = f"%{artist.strip()}%"
            params.extend([like_art, like_art])

        if album and album.strip():
            clauses.append("album LIKE ? COLLATE NOCASE")
            params.append(f"%{album.strip()}%")

        if genre and genre.strip():
            clauses.append("genre LIKE ? COLLATE NOCASE")
            params.append(f"%{genre.strip()}%")

        if title and title.strip():
            clauses.append("title LIKE ? COLLATE NOCASE")
            params.append(f"%{title.strip()}%")

        if folder_path is not None and str(folder_path).strip():
            clauses.append("folder_path = ?")
            params.append(normalize_db_path(folder_path))

        sql = "SELECT * FROM tracks"
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += (
            " ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, "
            "COALESCE(disc_number, 1), COALESCE(track_number, 0), title COLLATE NOCASE "
            "LIMIT ? OFFSET ?"
        )
        params.extend([int(limit), int(offset)])

        rows = conn.execute(sql, params).fetchall()
        return [_row_to_track_dict(r) for r in rows]

    # ------------------------------------------------------------------
    # Opérations Loudness / ReplayGain (v8.0)
    # ------------------------------------------------------------------

    def update_track_loudness(
        self,
        path: Path | str,
        lufs: Optional[float],
        gain_db: Optional[float],
    ) -> bool:
        """Met à jour les mesures LUFS et gain_db d'une piste existante dans SQLite."""
        norm_path = normalize_db_path(path)
        if not norm_path:
            return False
        lufs_val = _safe_float(lufs)
        gain_val = _safe_float(gain_db)

        def _op(conn: sqlite3.Connection) -> bool:
            cur = conn.execute(
                "UPDATE tracks SET lufs = ?, gain_db = ? WHERE path = ?",
                (lufs_val, gain_val, norm_path),
            )
            if cur.rowcount and cur.rowcount > 0:
                return True
            cur2 = conn.execute(
                "UPDATE tracks SET lufs = ?, gain_db = ? WHERE path = ? COLLATE NOCASE",
                (lufs_val, gain_val, norm_path),
            )
            return bool(cur2.rowcount and cur2.rowcount > 0)

        return bool(self._run_write_tx(_op))

    def get_track_loudness(self, path: Path | str) -> Optional[Dict[str, Any]]:
        """Retourne {path, lufs, gain_db} pour une piste depuis SQLite, ou None si absente."""
        norm_path = normalize_db_path(path)
        if not norm_path:
            return None
        conn = self.get_connection()
        row = conn.execute(
            "SELECT path, lufs, gain_db FROM tracks WHERE path = ?",
            (norm_path,),
        ).fetchone()
        if row is None:
            row = conn.execute(
                "SELECT path, lufs, gain_db FROM tracks WHERE path = ? COLLATE NOCASE",
                (norm_path,),
            ).fetchone()
        if row is None:
            return None
        return {
            "path": row["path"],
            "lufs": row["lufs"],
            "gain_db": row["gain_db"],
        }

    def get_tracks_missing_loudness(
        self,
        limit: Optional[int] = None,
        force: bool = False,
    ) -> List[Dict[str, Any]]:
        """Retourne les pistes sans mesure LUFS (ou toutes les pistes si force=True)."""
        conn = self.get_connection()
        params: List[Any] = []
        if force:
            sql = (
                "SELECT path, title, artist, album, folder_path, lufs, gain_db "
                "FROM tracks ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, path"
            )
        else:
            sql = (
                "SELECT path, title, artist, album, folder_path, lufs, gain_db "
                "FROM tracks WHERE lufs IS NULL "
                "ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, path"
            )
        if limit is not None:
            sql += " LIMIT ?"
            params.append(int(limit))
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]

    def get_loudness_stats(self) -> Dict[str, int]:
        """Retourne les compteurs d'analyse LUFS (total, analyzed, pending)."""
        conn = self.get_connection()
        row = conn.execute(
            "SELECT COUNT(*) AS total, SUM(CASE WHEN lufs IS NOT NULL THEN 1 ELSE 0 END) AS analyzed FROM tracks"
        ).fetchone()
        total = int(row["total"] or 0) if row else 0
        analyzed = int(row["analyzed"] or 0) if row else 0
        return {
            "total": total,
            "analyzed": analyzed,
            "pending": max(0, total - analyzed),
        }

    def get_all_loudness_entries(self) -> Dict[str, Dict[str, float]]:
        """Retourne un dictionnaire {path: {'lufs': ..., 'gain_db': ...}} pour les pistes analysées."""
        conn = self.get_connection()
        rows = conn.execute(
            "SELECT path, lufs, gain_db FROM tracks WHERE lufs IS NOT NULL"
        ).fetchall()
        out: Dict[str, Dict[str, float]] = {}
        for r in rows:
            entry: Dict[str, float] = {"lufs": float(r["lufs"])}
            if r["gain_db"] is not None:
                entry["gain_db"] = float(r["gain_db"])
            out[str(r["path"])] = entry
        return out

    # ------------------------------------------------------------------
    # Opérations Docteur de bibliothèque (audio_hash & diagnostic — v8.0)
    # ------------------------------------------------------------------

    def update_track_hash(self, path: Path | str, audio_hash: Optional[str]) -> bool:
        """Met à jour l'empreinte SHA-256 (`audio_hash`) d'une piste dans SQLite."""
        norm_path = normalize_db_path(path)
        if not norm_path:
            return False
        hash_val = str(audio_hash).strip() if audio_hash else None

        def _op(conn: sqlite3.Connection) -> bool:
            cur = conn.execute(
                "UPDATE tracks SET audio_hash = ? WHERE path = ?",
                (hash_val, norm_path),
            )
            if cur.rowcount and cur.rowcount > 0:
                return True
            cur2 = conn.execute(
                "UPDATE tracks SET audio_hash = ? WHERE path = ? COLLATE NOCASE",
                (hash_val, norm_path),
            )
            return bool(cur2.rowcount and cur2.rowcount > 0)

        return bool(self._run_write_tx(_op))

    def update_track_hashes_batch(self, pairs: Sequence[Tuple[Path | str, Optional[str]]]) -> int:
        """Met à jour en lot les empreintes `audio_hash` dans une transaction unique."""
        normalized: List[Tuple[Optional[str], str]] = []
        for raw_path, raw_hash in pairs:
            norm_path = normalize_db_path(raw_path)
            if not norm_path:
                continue
            hash_val = str(raw_hash).strip() if raw_hash else None
            normalized.append((hash_val, norm_path))
        if not normalized:
            return 0

        def _op(conn: sqlite3.Connection) -> int:
            updated = 0
            for hash_val, norm_path in normalized:
                cur = conn.execute(
                    "UPDATE tracks SET audio_hash = ? WHERE path = ?",
                    (hash_val, norm_path),
                )
                if cur.rowcount and cur.rowcount > 0:
                    updated += cur.rowcount
                else:
                    cur2 = conn.execute(
                        "UPDATE tracks SET audio_hash = ? WHERE path = ? COLLATE NOCASE",
                        (hash_val, norm_path),
                    )
                    if cur2.rowcount and cur2.rowcount > 0:
                        updated += cur2.rowcount
            return updated

        return int(self._run_write_tx(_op))

    def get_tracks_for_doctor(self) -> List[Dict[str, Any]]:
        """Retourne toutes les pistes avec leurs champs techniques utiles au Docteur de bibliothèque."""
        conn = self.get_connection()
        rows = conn.execute(
            """
            SELECT path, title, artist, album, album_artist, genre, year,
                   track_number, disc_number, duration, bitrate, sample_rate,
                   file_size, mtime, folder_path, cover_path, lufs, gain_db,
                   audio_hash, extra_json
            FROM tracks
            ORDER BY folder_path COLLATE NOCASE, path COLLATE NOCASE
            """
        ).fetchall()
        return [_row_to_track_dict(r) for r in rows]

    def delete_tracks_by_paths(self, paths: Sequence[Path | str]) -> int:
        """Supprime explicitement une liste de pistes par leur chemin normalisé."""
        norm_paths = [normalize_db_path(p) for p in paths if normalize_db_path(p)]
        if not norm_paths:
            return 0

        def _op(conn: sqlite3.Connection) -> int:
            deleted = 0
            for i in range(0, len(norm_paths), 500):
                chunk = norm_paths[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                cur = conn.execute(
                    f"DELETE FROM tracks WHERE path IN ({placeholders})",
                    chunk,
                )
                deleted += cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
            return deleted

        return int(self._run_write_tx(_op))

    # ------------------------------------------------------------------
    # Opérations Profils USB (usb_profiles — v8.0)
    # ------------------------------------------------------------------

    @staticmethod
    def _row_to_usb_profile_dict(row: sqlite3.Row) -> Dict[str, Any]:
        raw_cfg = row["config_json"]
        parsed_cfg: Dict[str, Any] = {}
        if isinstance(raw_cfg, str) and raw_cfg.strip():
            try:
                loaded = json.loads(raw_cfg)
                if isinstance(loaded, dict):
                    parsed_cfg = loaded
            except Exception:
                parsed_cfg = {}
        return {
            "id": str(row["id"]),
            "name": str(row["name"]),
            "config": parsed_cfg,
            "last_sync_at": row["last_sync_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_usb_profiles(self) -> List[Dict[str, Any]]:
        """Retourne tous les profils USB triés par dernière modification décroissante."""
        conn = self.get_connection()
        rows = conn.execute(
            "SELECT id, name, config_json, last_sync_at, created_at, updated_at "
            "FROM usb_profiles ORDER BY updated_at DESC, name COLLATE NOCASE"
        ).fetchall()
        return [self._row_to_usb_profile_dict(r) for r in rows]

    def get_usb_profile(self, profile_id: str) -> Optional[Dict[str, Any]]:
        """Retourne un profil USB par son identifiant, ou None s'il n'existe pas."""
        pid = str(profile_id or "").strip()
        if not pid:
            return None
        conn = self.get_connection()
        row = conn.execute(
            "SELECT id, name, config_json, last_sync_at, created_at, updated_at "
            "FROM usb_profiles WHERE id = ?",
            (pid,),
        ).fetchone()
        return self._row_to_usb_profile_dict(row) if row is not None else None

    def upsert_usb_profile(
        self,
        profile_id: Optional[str],
        name: str,
        config_dict: Dict[str, Any],
        last_sync_at: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Crée ou met à jour un profil USB nommé dans SQLite."""
        import uuid

        clean_name = str(name or "").strip()[:120]
        if not clean_name:
            raise ValueError("Le nom du profil USB ne peut pas être vide.")
        pid = str(profile_id or "").strip() or f"usb_{uuid.uuid4().hex[:12]}"
        cfg_json = json.dumps(config_dict if isinstance(config_dict, dict) else {}, ensure_ascii=False)
        now_ts = time.time()

        def _op(conn: sqlite3.Connection) -> None:
            conn.execute(
                """
                INSERT INTO usb_profiles (id, name, config_json, last_sync_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    config_json = excluded.config_json,
                    last_sync_at = COALESCE(excluded.last_sync_at, usb_profiles.last_sync_at),
                    updated_at = excluded.updated_at
                """,
                (pid, clean_name, cfg_json, last_sync_at, now_ts, now_ts),
            )

        self._run_write_tx(_op)
        saved = self.get_usb_profile(pid)
        assert saved is not None
        return saved

    def update_usb_profile_sync_time(self, profile_id: str, iso_timestamp: Optional[str] = None) -> bool:
        """Met à jour l'horodatage de dernière synchronisation d'un profil USB."""
        from datetime import datetime, timezone

        pid = str(profile_id or "").strip()
        if not pid:
            return False
        ts_val = iso_timestamp or datetime.now(timezone.utc).isoformat(timespec="seconds")
        now_ts = time.time()

        def _op(conn: sqlite3.Connection) -> bool:
            cur = conn.execute(
                "UPDATE usb_profiles SET last_sync_at = ?, updated_at = ? WHERE id = ?",
                (ts_val, now_ts, pid),
            )
            return bool(cur.rowcount and cur.rowcount > 0)

        return bool(self._run_write_tx(_op))

    def delete_usb_profile(self, profile_id: str) -> bool:
        """Supprime un profil USB de SQLite."""
        pid = str(profile_id or "").strip()
        if not pid:
            return False

        def _op(conn: sqlite3.Connection) -> bool:
            cur = conn.execute("DELETE FROM usb_profiles WHERE id = ?", (pid,))
            return bool(cur.rowcount and cur.rowcount > 0)

        return bool(self._run_write_tx(_op))

    # ------------------------------------------------------------------
    # Opérations Albums & Synchronisation atomique Bibliothèque
    # ------------------------------------------------------------------

    def _prepare_album_tuple(self, item: Dict[str, Any]) -> Optional[Tuple[Any, ...]]:
        raw_key = item.get("album_key") or item.get("folder_path") or item.get("path")
        album_key = normalize_db_path(raw_key)
        if not album_key:
            return None

        folder_path = normalize_db_path(item.get("folder_path") or item.get("path") or album_key)
        extra_json = _merge_extra_json(item, _ALBUM_CORE_SET)

        return (
            album_key,
            _safe_str(item.get("name") or item.get("album"), "") or "",
            _safe_str(item.get("artist"), "") or "",
            _safe_str(item.get("year"), None),
            _safe_str(item.get("genre"), None),
            folder_path,
            _safe_str(item.get("cover_path") or item.get("cover_file"), None),
            _safe_int(item.get("track_count")) or 0,
            _safe_float(item.get("total_duration")) or 0.0,
            extra_json,
        )

    def upsert_albums_batch(self, albums: Sequence[Dict[str, Any]]) -> int:
        """Insère ou met à jour un lot d'albums en une transaction."""
        rows: List[Tuple[Any, ...]] = []
        for item in albums:
            if not isinstance(item, dict):
                continue
            tup = self._prepare_album_tuple(item)
            if tup is not None:
                rows.append(tup)
        if not rows:
            return 0

        sql = """
            INSERT INTO albums (
                album_key, name, artist, year, genre,
                folder_path, cover_path, track_count, total_duration, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(album_key) DO UPDATE SET
                name = excluded.name,
                artist = excluded.artist,
                year = excluded.year,
                genre = excluded.genre,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                track_count = excluded.track_count,
                total_duration = excluded.total_duration,
                extra_json = excluded.extra_json
        """

        def _op(conn: sqlite3.Connection) -> int:
            conn.executemany(sql, rows)
            return len(rows)

        return int(self._run_write_tx(_op))

    def get_all_albums(self) -> List[Dict[str, Any]]:
        """Retourne tous les albums indexés dans SQLite."""
        conn = self.get_connection()
        rows = conn.execute(
            "SELECT * FROM albums ORDER BY artist COLLATE NOCASE, name COLLATE NOCASE"
        ).fetchall()
        return [_row_to_album_dict(r) for r in rows]

    def sync_library_snapshot(
        self,
        albums: Sequence[Dict[str, Any]],
        tracks: Sequence[Dict[str, Any]],
        scanned_at: Optional[float] = None,
    ) -> Dict[str, int]:
        """
        Persiste un instantané complet de la bibliothèque (albums + pistes)
        dans une unique transaction atomique SQLite :
        - Upsert batch des albums et pistes (préservant lufs/gain_db/audio_hash)
        - Suppression des albums et pistes disparus
        - Mise à jour de app_meta['last_scanned_at']
        """
        album_rows: List[Tuple[Any, ...]] = []
        valid_album_keys = set()
        for alb in albums:
            if isinstance(alb, dict):
                tup = self._prepare_album_tuple(alb)
                if tup is not None:
                    album_rows.append(tup)
                    valid_album_keys.add(tup[0])

        track_rows: List[Tuple[Any, ...]] = []
        valid_track_paths = set()
        for tr in tracks:
            if isinstance(tr, dict):
                tup = self._prepare_track_tuple(tr)
                if tup is not None:
                    track_rows.append(tup)
                    valid_track_paths.add(tup[0])

        album_upsert_sql = """
            INSERT INTO albums (
                album_key, name, artist, year, genre,
                folder_path, cover_path, track_count, total_duration, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(album_key) DO UPDATE SET
                name = excluded.name,
                artist = excluded.artist,
                year = excluded.year,
                genre = excluded.genre,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                track_count = excluded.track_count,
                total_duration = excluded.total_duration,
                extra_json = excluded.extra_json
        """

        track_upsert_sql = """
            INSERT INTO tracks (
                path, title, artist, album, album_artist, genre, year,
                track_number, disc_number, disc_total, duration, bitrate, sample_rate,
                file_size, mtime, folder_path, cover_path,
                lufs, gain_db, audio_hash, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                album_artist = excluded.album_artist,
                genre = excluded.genre,
                year = excluded.year,
                track_number = excluded.track_number,
                disc_number = excluded.disc_number,
                disc_total = excluded.disc_total,
                duration = excluded.duration,
                bitrate = excluded.bitrate,
                sample_rate = excluded.sample_rate,
                file_size = excluded.file_size,
                mtime = excluded.mtime,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                lufs = COALESCE(excluded.lufs, tracks.lufs),
                gain_db = COALESCE(excluded.gain_db, tracks.gain_db),
                audio_hash = COALESCE(excluded.audio_hash, tracks.audio_hash),
                extra_json = excluded.extra_json
        """

        def _op(conn: sqlite3.Connection) -> Dict[str, int]:
            if album_rows:
                conn.executemany(album_upsert_sql, album_rows)
            if track_rows:
                conn.executemany(track_upsert_sql, track_rows)

            existing_albums = [r["album_key"] for r in conn.execute("SELECT album_key FROM albums").fetchall()]
            stale_albums = [k for k in existing_albums if k not in valid_album_keys]
            for i in range(0, len(stale_albums), 500):
                chunk = stale_albums[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM albums WHERE album_key IN ({placeholders})", chunk)

            existing_tracks = [r["path"] for r in conn.execute("SELECT path FROM tracks").fetchall()]
            stale_tracks = [p for p in existing_tracks if p not in valid_track_paths]
            for i in range(0, len(stale_tracks), 500):
                chunk = stale_tracks[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM tracks WHERE path IN ({placeholders})", chunk)

            now_ts = time.time()
            if scanned_at is not None:
                conn.execute(
                    """
                    INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                    """,
                    ("last_scanned_at", str(scanned_at), now_ts),
                )

            return {
                "albums_upserted": len(album_rows),
                "tracks_upserted": len(track_rows),
                "albums_deleted": len(stale_albums),
                "tracks_deleted": len(stale_tracks),
            }

        return self._run_write_tx(_op)

    def upsert_single_album_with_tracks(
        self,
        album_item: Dict[str, Any],
        track_items: Sequence[Dict[str, Any]],
    ) -> None:
        """Met à jour de façon incrémentale un album et ses pistes en une transaction."""
        alb_tup = self._prepare_album_tuple(album_item)
        if alb_tup is None:
            return
        folder_norm = alb_tup[5]

        tr_tups: List[Tuple[Any, ...]] = []
        valid_paths = set()
        for tr in track_items:
            if isinstance(tr, dict):
                tup = self._prepare_track_tuple(tr)
                if tup is not None:
                    tr_tups.append(tup)
                    valid_paths.add(tup[0])

        album_upsert_sql = """
            INSERT INTO albums (
                album_key, name, artist, year, genre,
                folder_path, cover_path, track_count, total_duration, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(album_key) DO UPDATE SET
                name = excluded.name,
                artist = excluded.artist,
                year = excluded.year,
                genre = excluded.genre,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                track_count = excluded.track_count,
                total_duration = excluded.total_duration,
                extra_json = excluded.extra_json
        """

        track_upsert_sql = """
            INSERT INTO tracks (
                path, title, artist, album, album_artist, genre, year,
                track_number, disc_number, disc_total, duration, bitrate, sample_rate,
                file_size, mtime, folder_path, cover_path,
                lufs, gain_db, audio_hash, extra_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                album_artist = excluded.album_artist,
                genre = excluded.genre,
                year = excluded.year,
                track_number = excluded.track_number,
                disc_number = excluded.disc_number,
                disc_total = excluded.disc_total,
                duration = excluded.duration,
                bitrate = excluded.bitrate,
                sample_rate = excluded.sample_rate,
                file_size = excluded.file_size,
                mtime = excluded.mtime,
                folder_path = excluded.folder_path,
                cover_path = excluded.cover_path,
                lufs = COALESCE(excluded.lufs, tracks.lufs),
                gain_db = COALESCE(excluded.gain_db, tracks.gain_db),
                audio_hash = COALESCE(excluded.audio_hash, tracks.audio_hash),
                extra_json = excluded.extra_json
        """

        def _op(conn: sqlite3.Connection) -> None:
            conn.execute(album_upsert_sql, alb_tup)
            if tr_tups:
                conn.executemany(track_upsert_sql, tr_tups)
            existing = [
                r["path"]
                for r in conn.execute("SELECT path FROM tracks WHERE folder_path = ?", (folder_norm,)).fetchall()
            ]
            stale = [p for p in existing if p not in valid_paths]
            for i in range(0, len(stale), 500):
                chunk = stale[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM tracks WHERE path IN ({placeholders})", chunk)

        self._run_write_tx(_op)

    # ------------------------------------------------------------------
    # Cache Paroles & Offsets Individuels Persistants (lyrics_offset_ms)
    # ------------------------------------------------------------------

    @staticmethod
    def clamp_lyrics_offset_ms(offset_ms: Any) -> int:
        try:
            val = int(round(float(offset_ms)))
        except (ValueError, TypeError):
            val = 0
        return max(-15000, min(15000, val))

    def get_lyrics_cache(self, track_key: str) -> Optional[Dict[str, Any]]:
        clean_key = str(track_key or "").strip()
        if not clean_key:
            return None
        conn = self.get_connection()
        row = conn.execute(
            """
            SELECT track_key, path, artist, title, album, duration,
                   status, synced, source, lines_json, plain_text, updated_at
            FROM lyrics_cache WHERE track_key = ?
            """,
            (clean_key,),
        ).fetchone()
        if row is None:
            return None
        try:
            lines = json.loads(row["lines_json"] or "[]")
            if not isinstance(lines, list):
                lines = []
        except Exception:
            lines = []
        status = str(row["status"] or "not_found")
        return {
            "track_key": str(row["track_key"]),
            "path": str(row["path"] or ""),
            "artist": str(row["artist"] or ""),
            "title": str(row["title"] or ""),
            "album": str(row["album"] or ""),
            "duration": float(row["duration"] or 0.0),
            "status": status,
            "found": status == "found",
            "instrumental": status == "instrumental",
            "synced": bool(row["synced"]),
            "source": str(row["source"] or "none"),
            "lines": lines,
            "plain_text": str(row["plain_text"] or ""),
            "updated_at": float(row["updated_at"] or 0.0),
            "cached": True,
        }

    def set_lyrics_cache(self, track_key: str, entry: Dict[str, Any]) -> None:
        clean_key = str(track_key or "").strip()
        if not clean_key or not isinstance(entry, dict):
            return
        status = str(entry.get("status") or ("found" if entry.get("found") else ("instrumental" if entry.get("instrumental") else "not_found")))
        if status not in ("found", "instrumental", "not_found"):
            status = "not_found"
        lines = entry.get("lines") if isinstance(entry.get("lines"), list) else []
        try:
            lines_json = json.dumps(lines, ensure_ascii=False, separators=(",", ":"))
        except Exception:
            lines_json = "[]"
        now_ts = time.time()
        params = (
            clean_key,
            normalize_db_path(entry.get("path")) if entry.get("path") else "",
            str(entry.get("artist") or "")[:300],
            str(entry.get("title") or "")[:300],
            str(entry.get("album") or "")[:300],
            float(entry.get("duration") or 0.0),
            status,
            1 if entry.get("synced") else 0,
            str(entry.get("source") or "none")[:64],
            lines_json,
            str(entry.get("plain_text") or ""),
            now_ts,
        )

        def _op(conn: sqlite3.Connection) -> None:
            conn.execute(
                """
                INSERT INTO lyrics_cache (
                    track_key, path, artist, title, album, duration,
                    status, synced, source, lines_json, plain_text, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(track_key) DO UPDATE SET
                    path = excluded.path,
                    artist = excluded.artist,
                    title = excluded.title,
                    album = excluded.album,
                    duration = excluded.duration,
                    status = excluded.status,
                    synced = excluded.synced,
                    source = excluded.source,
                    lines_json = excluded.lines_json,
                    plain_text = excluded.plain_text,
                    updated_at = excluded.updated_at
                """,
                params,
            )

        self._run_write_tx(_op)

    def delete_lyrics_cache(self, track_key: str) -> bool:
        clean_key = str(track_key or "").strip()
        if not clean_key:
            return False

        def _op(conn: sqlite3.Connection) -> bool:
            cur = conn.execute("DELETE FROM lyrics_cache WHERE track_key = ?", (clean_key,))
            return cur.rowcount > 0

        return bool(self._run_write_tx(_op))

    def clear_lyrics_cache(self) -> int:
        def _op(conn: sqlite3.Connection) -> int:
            cur = conn.execute("DELETE FROM lyrics_cache")
            return int(cur.rowcount or 0)

        return int(self._run_write_tx(_op))

    def get_lyrics_cache_stats(self) -> Dict[str, int]:
        conn = self.get_connection()
        row = conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'found' THEN 1 ELSE 0 END) AS found_cnt,
                SUM(CASE WHEN status = 'instrumental' THEN 1 ELSE 0 END) AS inst_cnt,
                SUM(CASE WHEN status = 'not_found' THEN 1 ELSE 0 END) AS nf_cnt
            FROM lyrics_cache
            """
        ).fetchone()
        off_tracks = conn.execute(
            "SELECT COUNT(*) AS cnt FROM tracks WHERE COALESCE(lyrics_offset_ms, 0) != 0"
        ).fetchone()
        off_extra = conn.execute(
            "SELECT COUNT(*) AS cnt FROM lyrics_offsets WHERE COALESCE(offset_ms, 0) != 0"
        ).fetchone()
        total = int((row["total"] if row else 0) or 0)
        found_cnt = int((row["found_cnt"] if row else 0) or 0)
        inst_cnt = int((row["inst_cnt"] if row else 0) or 0)
        nf_cnt = int((row["nf_cnt"] if row else 0) or 0)
        return {
            "total": total,
            "count": found_cnt,
            "found": found_cnt,
            "instrumental": inst_cnt,
            "not_found": nf_cnt,
            "offsets_count": max(
                int((off_tracks["cnt"] if off_tracks else 0) or 0),
                int((off_extra["cnt"] if off_extra else 0) or 0),
            ),
        }

    def get_track_lyrics_offset(self, track_key: str = "", path: str = "") -> int:
        conn = self.get_connection()
        norm_path = normalize_db_path(path) if path else ""
        if norm_path:
            row = conn.execute(
                "SELECT lyrics_offset_ms FROM tracks WHERE path = ?",
                (norm_path,),
            ).fetchone()
            if row is None:
                row = conn.execute(
                    "SELECT lyrics_offset_ms FROM tracks WHERE path = ? COLLATE NOCASE",
                    (norm_path,),
                ).fetchone()
            if row is not None and row["lyrics_offset_ms"] is not None:
                return int(row["lyrics_offset_ms"])
        clean_key = str(track_key or "").strip()
        if clean_key:
            row2 = conn.execute(
                "SELECT offset_ms FROM lyrics_offsets WHERE track_key = ?",
                (clean_key,),
            ).fetchone()
            if row2 is not None and row2["offset_ms"] is not None:
                return int(row2["offset_ms"])
        return 0

    def set_track_lyrics_offset(self, track_key: str, offset_ms: Any, path: str = "") -> int:
        clamped = self.clamp_lyrics_offset_ms(offset_ms)
        clean_key = str(track_key or "").strip()
        norm_path = normalize_db_path(path) if path else ""
        now_ts = time.time()

        def _op(conn: sqlite3.Connection) -> int:
            if norm_path:
                cur = conn.execute(
                    "UPDATE tracks SET lyrics_offset_ms = ? WHERE path = ?",
                    (clamped, norm_path),
                )
                if cur.rowcount == 0:
                    conn.execute(
                        "UPDATE tracks SET lyrics_offset_ms = ? WHERE path = ? COLLATE NOCASE",
                        (clamped, norm_path),
                    )
            if clean_key:
                if clamped == 0:
                    conn.execute("DELETE FROM lyrics_offsets WHERE track_key = ?", (clean_key,))
                else:
                    conn.execute(
                        """
                        INSERT INTO lyrics_offsets (track_key, path, offset_ms, updated_at)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(track_key) DO UPDATE SET
                            path = excluded.path,
                            offset_ms = excluded.offset_ms,
                            updated_at = excluded.updated_at
                        """,
                        (clean_key, norm_path, clamped, now_ts),
                    )
            return clamped

        return int(self._run_write_tx(_op))

    def reset_all_lyrics_offsets(self) -> int:
        def _op(conn: sqlite3.Connection) -> int:
            c1 = conn.execute("UPDATE tracks SET lyrics_offset_ms = 0 WHERE COALESCE(lyrics_offset_ms, 0) != 0")
            c2 = conn.execute("DELETE FROM lyrics_offsets")
            return max(int(c1.rowcount or 0), int(c2.rowcount or 0))

        return int(self._run_write_tx(_op))

    def delete_album_and_tracks(self, folder_path: Path | str) -> int:
        """Supprime un album et toutes ses pistes associées dans SQLite."""
        norm_key = normalize_db_path(folder_path)
        if not norm_key:
            return 0

        def _op(conn: sqlite3.Connection) -> int:
            cur_tr = conn.execute("DELETE FROM tracks WHERE folder_path = ?", (norm_key,))
            cur_alb = conn.execute(
                "DELETE FROM albums WHERE album_key = ? OR folder_path = ?",
                (norm_key, norm_key),
            )
            return (cur_tr.rowcount or 0) + (cur_alb.rowcount or 0)

        return int(self._run_write_tx(_op))

    # ------------------------------------------------------------------
    # Métadonnées applicatives, statistiques et réinitialisation
    # ------------------------------------------------------------------

    def set_meta(self, key: str, value: Any) -> None:
        val_str = None if value is None else str(value)
        now_ts = time.time()

        def _op(conn: sqlite3.Connection) -> None:
            conn.execute(
                """
                INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                """,
                (str(key), val_str, now_ts),
            )

        self._run_write_tx(_op)

    def get_meta(self, key: str, default: Optional[str] = None) -> Optional[str]:
        conn = self.get_connection()
        row = conn.execute("SELECT value FROM app_meta WHERE key = ?", (str(key),)).fetchone()
        if row is None or row["value"] is None:
            return default
        return str(row["value"])

    def get_db_stats(self) -> Dict[str, Any]:
        """Retourne les métriques et l'état de santé de la base SQLite."""
        conn = self.get_connection()
        ver_row = conn.execute("PRAGMA user_version").fetchone()
        jm_row = conn.execute("PRAGMA journal_mode").fetchone()
        tracks_count = int(conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0])
        albums_count = int(conn.execute("SELECT COUNT(*) FROM albums").fetchone()[0])
        profiles_count = int(conn.execute("SELECT COUNT(*) FROM usb_profiles").fetchone()[0])
        last_scanned_raw = self.get_meta("last_scanned_at")
        last_scanned: Optional[float] = None
        if last_scanned_raw is not None:
            try:
                last_scanned = float(last_scanned_raw)
            except ValueError:
                last_scanned = None

        file_size = 0
        try:
            if self.db_path.is_file():
                file_size = self.db_path.stat().st_size
        except OSError:
            pass

        with self._conn_lock:
            active_conns = len(self._connections)

        return {
            "db_path": str(self.db_path),
            "exists": self.db_path.is_file(),
            "file_size_bytes": file_size,
            "schema_version": int(ver_row[0]) if ver_row else 0,
            "journal_mode": str(jm_row[0]).lower() if jm_row else "",
            "tracks_count": tracks_count,
            "albums_count": albums_count,
            "usb_profiles_count": profiles_count,
            "last_scanned_at": last_scanned,
            "recovered_from_corruption": self.recovered_from_corruption,
            "active_connections": active_conns,
        }

    def reset_db(self) -> None:
        """Vide toutes les tables utilisateur de la base SQLite tout en conservant le schéma."""
        def _op(conn: sqlite3.Connection) -> None:
            conn.execute("DELETE FROM tracks")
            conn.execute("DELETE FROM albums")
            conn.execute("DELETE FROM usb_profiles")
            conn.execute("DELETE FROM app_meta")
            conn.execute("DELETE FROM lyrics_cache")
            conn.execute("DELETE FROM lyrics_offsets")

        self._run_write_tx(_op)


# ------------------------------------------------------------------
# Instance singleton par défaut & API fonctionnelle de commodité
# ------------------------------------------------------------------

_default_db: Optional[SoundStashDB] = None
_default_db_lock = threading.Lock()


def get_db(db_path: Optional[Path | str] = None) -> SoundStashDB:
    """
    Retourne l'instance SQLite par défaut (ou crée une instance isolée si db_path
    est explicitement fourni et diffère du singleton).
    """
    global _default_db
    if db_path is not None:
        target = Path(db_path)
        with _default_db_lock:
            if _default_db is not None and _default_db.db_path.resolve() == target.resolve():
                return _default_db
        return SoundStashDB(target)

    with _default_db_lock:
        if _default_db is None:
            _default_db = SoundStashDB(get_default_db_path())
        return _default_db


def upsert_tracks_batch(tracks: Sequence[Dict[str, Any]], db: Optional[SoundStashDB] = None) -> int:
    return (db or get_db()).upsert_tracks_batch(tracks)


def delete_missing_tracks(
    valid_paths: Iterable[Path | str],
    folder_path: Optional[Path | str] = None,
    db: Optional[SoundStashDB] = None,
) -> int:
    return (db or get_db()).delete_missing_tracks(valid_paths, folder_path=folder_path)


def get_all_tracks(
    limit: Optional[int] = None,
    offset: int = 0,
    folder_path: Optional[Path | str] = None,
    db: Optional[SoundStashDB] = None,
) -> List[Dict[str, Any]]:
    return (db or get_db()).get_all_tracks(limit=limit, offset=offset, folder_path=folder_path)


def search_tracks_sql(
    query: str = "",
    artist: Optional[str] = None,
    album: Optional[str] = None,
    genre: Optional[str] = None,
    title: Optional[str] = None,
    folder_path: Optional[Path | str] = None,
    limit: int = 200,
    offset: int = 0,
    db: Optional[SoundStashDB] = None,
) -> List[Dict[str, Any]]:
    return (db or get_db()).search_tracks_sql(
        query=query,
        artist=artist,
        album=album,
        genre=genre,
        title=title,
        folder_path=folder_path,
        limit=limit,
        offset=offset,
    )


def get_db_stats(db: Optional[SoundStashDB] = None) -> Dict[str, Any]:
    return (db or get_db()).get_db_stats()


def update_track_loudness(
    path: Path | str,
    lufs: Optional[float],
    gain_db: Optional[float],
    db: Optional[SoundStashDB] = None,
) -> bool:
    return (db or get_db()).update_track_loudness(path, lufs, gain_db)


def get_track_loudness(
    path: Path | str,
    db: Optional[SoundStashDB] = None,
) -> Optional[Dict[str, Any]]:
    return (db or get_db()).get_track_loudness(path)


def get_tracks_missing_loudness(
    limit: Optional[int] = None,
    force: bool = False,
    db: Optional[SoundStashDB] = None,
) -> List[Dict[str, Any]]:
    return (db or get_db()).get_tracks_missing_loudness(limit=limit, force=force)


def get_loudness_stats(db: Optional[SoundStashDB] = None) -> Dict[str, int]:
    return (db or get_db()).get_loudness_stats()


def get_all_loudness_entries(db: Optional[SoundStashDB] = None) -> Dict[str, Dict[str, float]]:
    return (db or get_db()).get_all_loudness_entries()


def update_track_hash(
    path: Path | str,
    audio_hash: Optional[str],
    db: Optional[SoundStashDB] = None,
) -> bool:
    return (db or get_db()).update_track_hash(path, audio_hash)


def update_track_hashes_batch(
    pairs: Sequence[Tuple[Path | str, Optional[str]]],
    db: Optional[SoundStashDB] = None,
) -> int:
    return (db or get_db()).update_track_hashes_batch(pairs)


def get_tracks_for_doctor(db: Optional[SoundStashDB] = None) -> List[Dict[str, Any]]:
    return (db or get_db()).get_tracks_for_doctor()


def delete_tracks_by_paths(
    paths: Sequence[Path | str],
    db: Optional[SoundStashDB] = None,
) -> int:
    return (db or get_db()).delete_tracks_by_paths(paths)


def list_usb_profiles(db: Optional[SoundStashDB] = None) -> List[Dict[str, Any]]:
    return (db or get_db()).list_usb_profiles()


def get_usb_profile(profile_id: str, db: Optional[SoundStashDB] = None) -> Optional[Dict[str, Any]]:
    return (db or get_db()).get_usb_profile(profile_id)


def upsert_usb_profile(
    profile_id: Optional[str],
    name: str,
    config_dict: Dict[str, Any],
    last_sync_at: Optional[Any] = None,
    db: Optional[SoundStashDB] = None,
) -> Dict[str, Any]:
    return (db or get_db()).upsert_usb_profile(
        profile_id=profile_id,
        name=name,
        config_dict=config_dict,
        last_sync_at=last_sync_at,
    )


def update_usb_profile_sync_time(
    profile_id: str,
    iso_timestamp: Optional[str] = None,
    db: Optional[SoundStashDB] = None,
) -> bool:
    return (db or get_db()).update_usb_profile_sync_time(profile_id, iso_timestamp=iso_timestamp)


def delete_usb_profile(profile_id: str, db: Optional[SoundStashDB] = None) -> bool:
    return (db or get_db()).delete_usb_profile(profile_id)


def reset_db(db: Optional[SoundStashDB] = None) -> None:
    (db or get_db()).reset_db()


def close_all_connections(db: Optional[SoundStashDB] = None) -> None:
    """
    Ferme proprement les connexions SQLite (checkpoint WAL TRUNCATE inclus).
    Si `db` est None, ferme toutes les instances SoundStashDB actives connues.
    """
    if db is not None:
        db.close_all_connections()
        return

    with _REGISTRY_LOCK:
        instances = list(_ACTIVE_DB_INSTANCES)
    for inst in instances:
        try:
            inst.close_all_connections()
        except Exception:
            pass
