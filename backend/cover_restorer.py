"""
Module de restauration des jaquettes d'albums avec la Règle d'Or (Hauteur 100% intégrale).
Stratégie d'excellence multi-niveaux :
1. Recherche prioritaire de la VÉRITABLE pochette d'album studio officielle HD (1200x1200px)
   via l'API officielle des discographies (iTunes / Apple Music) puis Deezer.
2. Repli automatique sur la miniature originale YouTube HD avec cascade anti-404.
3. Validation stricte de l'image (taille > 0, magic bytes JPEG/PNG/WebP, intégrité Pillow)
   et écriture atomique de cover.jpg (.cover.jpg.tmp + os.replace avec retry Windows).
4. Réinjection dans les tags audio de toutes les pistes via kid3-cli.
"""

import io
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from difflib import SequenceMatcher
from pathlib import Path
from typing import Optional, Dict, Any, List, Tuple

from PIL import Image

from backend.config import config, YT_DLP_PATH, KID3_CLI_PATH, DEFAULT_EXPORT_DIR
from backend.tagger import AUDIO_EXTENSIONS, get_album_info, embed_cover_with_kid3
from backend.library_indexer import DISC_SUBFOLDER_RE, library_indexer
from backend.logger import get_logger

logger = get_logger(__name__)

# État global de la tâche de restauration
_restore_lock = threading.Lock()
_restore_thread: Optional[threading.Thread] = None
_restore_stop_event = threading.Event()
_itunes_rate_limited_until: float = 0.0

_restore_state: Dict[str, Any] = {
    "running": False,
    "current": 0,
    "total": 0,
    "album": "",
    "repaired": 0,
    "failed": 0,
    "percent": 0.0,
    "done": False,
    "error": None
}

_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"


def get_restoration_status() -> Dict[str, Any]:
    with _restore_lock:
        return dict(_restore_state)


def cancel_restoration():
    global _restore_stop_event
    _restore_stop_event.set()


def _atomic_replace_with_retry(src: Path, dst: Path, retries: int = 5) -> None:
    """Remplacement atomique avec court retry Windows (PermissionError / WinError 5, 32)."""
    for attempt in range(retries):
        try:
            os.replace(src, dst)
            return
        except OSError as e:
            winerr = getattr(e, "winerror", None)
            if attempt < retries - 1 and (isinstance(e, PermissionError) or winerr in (5, 32, 33)):
                time.sleep(0.06 * (attempt + 1))
                continue
            raise


def _has_valid_image_magic(data: bytes) -> bool:
    """Vérifie les octets magiques JPEG, PNG ou WebP."""
    if not data or len(data) < 12:
        return False
    if data.startswith(b"\xff\xd8\xff"):  # JPEG
        return True
    if data.startswith(b"\x89PNG\r\n\x1a\n"):  # PNG
        return True
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":  # WebP
        return True
    return False


def is_valid_image_bytes(data: bytes, min_bytes: int = 64) -> bool:
    """
    Valide qu'un payload téléchargé est bien une image JPEG/PNG/WebP réelle et décodable
    (rejette les pages HTML 200, les fichiers 0 octet et les flux tronqués/corrompus).
    """
    if not isinstance(data, (bytes, bytearray)) or len(data) < min_bytes:
        return False
    if not _has_valid_image_magic(bytes(data[:16])):
        return False
    try:
        with Image.open(io.BytesIO(data)) as im:
            im.verify()
        with Image.open(io.BytesIO(data)) as im:
            w, h = im.size
            return w > 0 and h > 0
    except Exception:
        return False


def _http_get_bytes(url: str, timeout: float = 10.0) -> Tuple[Optional[bytes], int]:
    """
    Télécharge une ressource HTTP avec timeout explicite et gestion propre
    du mode hors-ligne et des rate-limits (403/429) sans jamais lever d'exception fatale.
    Retourne (bytes_ou_None, status_code_ou_0).
    """
    if not url or not str(url).strip().startswith(("http://", "https://")):
        return None, 0
    try:
        req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200) or 200
            if status != 200:
                return None, status
            return resp.read(), status
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            logger.warning(f"Rate-limit HTTP {e.code} sur {url}")
        else:
            logger.debug(f"HTTP {e.code} sur {url}")
        return None, e.code
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        logger.debug(f"Erreur réseau/timeout sur {url}: {e}")
        return None, 0
    except Exception as e:
        logger.debug(f"Erreur inattendue HTTP sur {url}: {e}")
        return None, 0


def _clean_for_match(text: Optional[str]) -> str:
    """Nettoie une chaîne pour la comparaison floue de titres et artistes."""
    if not text:
        return ""
    s = re.sub(r'[\(\[][^\)\]]*(?:deluxe|remaster|anniversary|expanded|edition|version|reissue|bonus|live|ost|soundtrack)[^\)\]]*[\)\]]', '', text, flags=re.IGNORECASE)
    s = re.sub(r'[^\w\s]', ' ', s)
    return ' '.join(s.lower().split())


def fetch_official_album_cover(artist_name: str, album_name: str) -> Optional[str]:
    """
    Interroge l'API iTunes (Apple Music) puis l'API Deezer pour obtenir l'authentique pochette CD studio
    officielle en haute résolution native 1:1 (1000x1000px à 1400x1400px).
    Gère proprement les timeouts, coupures réseau et rate-limits 403/429.
    """
    global _itunes_rate_limited_until

    clean_alb = _clean_for_match(album_name)
    clean_art = _clean_for_match(artist_name)
    if not clean_alb and not clean_art:
        return None

    art_norm = re.sub(r'[^\w\s\-\'\&]', ' ', artist_name).strip() if artist_name else ""
    alb_norm = re.sub(r'[\uff1a\:]', ' ', album_name).strip() if album_name else ""
    query_primary = f"{art_norm} {alb_norm}".strip()
    if not query_primary:
        query_primary = clean_alb

    # 1. ITUNES / APPLE MUSIC (skip temporaire si rate-limité récemment)
    if time.monotonic() >= _itunes_rate_limited_until:
        for country in ["FR", "US"]:
            url = f"https://itunes.apple.com/search?term={urllib.parse.quote(query_primary)}&entity=album&country={country}&limit=5"
            raw, status = _http_get_bytes(url, timeout=6.0)
            if status in (403, 429):
                _itunes_rate_limited_until = time.monotonic() + 30.0
                break
            if raw:
                try:
                    data = json.loads(raw.decode("utf-8", errors="ignore"))
                    for r in data.get("results", []):
                        col = r.get("collectionName", "")
                        art = r.get("artistName", "")
                        c_col = _clean_for_match(col)
                        c_art = _clean_for_match(art)
                        score_alb = SequenceMatcher(None, clean_alb, c_col).ratio() if clean_alb else 0.0
                        score_art = SequenceMatcher(None, clean_art, c_art).ratio() if clean_art else 0.0

                        match_alb = (score_alb >= 0.40 or clean_alb in c_col or c_col in clean_alb)
                        match_art = (not clean_art or score_art >= 0.35 or clean_art in c_art or c_art in clean_art)

                        if match_alb and match_art:
                            art_url = r.get("artworkUrl100", "")
                            if art_url:
                                return art_url.replace("100x100bb", "1200x1200bb")
                except Exception:
                    pass
            time.sleep(0.08)

    # 2. DEEZER API (Secours officiel haute qualité 1000x1000px)
    url = f"https://api.deezer.com/search/album?q={urllib.parse.quote(query_primary)}&limit=5"
    raw, status = _http_get_bytes(url, timeout=6.0)
    if raw:
        try:
            data = json.loads(raw.decode("utf-8", errors="ignore"))
            for r in data.get("data", []):
                col = r.get("title", "")
                art = r.get("artist", {}).get("name", "")
                c_col = _clean_for_match(col)
                c_art = _clean_for_match(art)
                score_alb = SequenceMatcher(None, clean_alb, c_col).ratio() if clean_alb else 0.0
                score_art = SequenceMatcher(None, clean_art, c_art).ratio() if clean_art else 0.0

                match_alb = (score_alb >= 0.40 or clean_alb in c_col or c_col in clean_alb)
                match_art = (not clean_art or score_art >= 0.35 or clean_art in c_art or c_art in clean_art)

                if match_alb and match_art:
                    cov_url = r.get("cover_xl") or r.get("cover_big")
                    if cov_url:
                        return cov_url
        except Exception:
            pass

    return None


def fetch_youtube_thumbnail(query: str, album_path: Path) -> Optional[Path]:
    """
    Repli YouTube : télécharge la miniature originale avec validation stricte
    d'en-tête image (JPEG/PNG/WebP) et écriture temporaire propre.
    """
    yt_dlp_bin = str(YT_DLP_PATH)
    if not Path(yt_dlp_bin).exists():
        yt_dlp_bin = "yt-dlp"

    temp_thumb = album_path / "_temp_restore_thumb.jpg"
    search_queries = [f"{query} Topic", query]

    for sq in search_queries:
        try:
            cmd = [yt_dlp_bin, f"ytsearch1:{sq}", "--dump-json", "--no-warnings", "--skip-download"]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
            if res.returncode != 0 or not res.stdout.strip():
                continue

            data = json.loads(res.stdout.splitlines()[0])
            thumbnails = data.get("thumbnails", [])

            candidate_urls = []
            for t in reversed(thumbnails):
                u = t.get("url", "")
                if u and (".jpg" in u or ".jpeg" in u) and u not in candidate_urls:
                    candidate_urls.append(u)

            main_thumb = data.get("thumbnail")
            if main_thumb and main_thumb not in candidate_urls:
                candidate_urls.append(main_thumb)

            for t in reversed(thumbnails):
                u = t.get("url", "")
                if u and u not in candidate_urls:
                    candidate_urls.append(u)

            for u in candidate_urls:
                content, _ = _http_get_bytes(u, timeout=12.0)
                if content and is_valid_image_bytes(content):
                    with open(temp_thumb, "wb") as out_file:
                        out_file.write(content)
                        out_file.flush()
                        os.fsync(out_file.fileno())
                    return temp_thumb
        except Exception as e:
            logger.debug(f"Erreur recherche YouTube pour {sq}: {e}")

    return None


def repair_album_cover(album_path: Path | str) -> bool:
    """
    Restaure la pochette officielle de l'album :
    1. Tente d'abord l'authentique pochette CD studio 1:1 HD officielle via iTunes ou Deezer.
    2. Repli sur YouTube (Topic puis vidéo) avec la règle d'or 100% hauteur.
    3. Valide strictement l'image (en-tête JPEG/PNG/WebP + décodage Pillow) puis écrit
       cover.jpg de manière atomique (.cover.jpg.tmp + os.replace).
    4. Réinjecte la jaquette dans toutes les pistes de l'album via kid3-cli.
    """
    p = Path(album_path)
    if not p.is_dir():
        return False

    cov = p / "cover.jpg"
    tmp_cov = p / ".cover.jpg.tmp"
    temp_thumb = p / "_temp_restore_thumb.jpg"

    audio_files = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
    for d in p.iterdir():
        if d.is_dir() and DISC_SUBFOLDER_RE.match(d.name):
            audio_files.extend([f for f in d.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])

    if not audio_files:
        return False

    album_name = p.name
    parent_name = p.parent.name
    artist_name = parent_name if parent_name.lower() not in {
        "mes albums", "music", "musique", "_imports", "downloads", "temp", "albums"
    } else ""

    try:
        info = get_album_info(p)
        if info:
            if info.get("album_name") and not str(info.get("album_name")).startswith("Album"):
                album_name = str(info["album_name"]).strip()
            if info.get("album_artist") and not str(info.get("album_artist")).startswith("Artiste"):
                artist_name = str(info["album_artist"]).strip()
    except Exception:
        pass

    query = f"{artist_name} {album_name}".strip() or p.name
    is_official_studio = False

    try:
        # 1. ÉTAPE PRIORITAIRE : Pochette Officielle Studio CD (iTunes HD ou Deezer)
        official_url = fetch_official_album_cover(artist_name, album_name)
        if official_url:
            content, _ = _http_get_bytes(official_url, timeout=12.0)
            if content and is_valid_image_bytes(content):
                with open(temp_thumb, "wb") as out_file:
                    out_file.write(content)
                    out_file.flush()
                    os.fsync(out_file.fileno())
                is_official_studio = True
                logger.info(f"Pochette officielle studio trouvée pour : {artist_name} - {album_name}")
            elif content is not None:
                logger.warning(f"Image officielle invalide/corrompue rejetée pour {query}")

        # 2. ÉTAPE SECONDAIRE : Repli sur YouTube si la pochette officielle n'est pas disponible/valide
        if not is_official_studio or not temp_thumb.exists():
            logger.info(f"Recherche pochette YouTube HD pour : {query}...")
            thumb_file = fetch_youtube_thumbnail(query, p)
            if not thumb_file or not thumb_file.exists():
                logger.warning(f"Impossible de trouver une jaquette valide pour {query}")
                return False

        # 3. Application stricte de la RÈGLE D'OR + écriture atomique (.cover.jpg.tmp -> cover.jpg)
        with Image.open(temp_thumb) as im:
            w, h = im.size
            if w <= 0 or h <= 0:
                raise ValueError("Dimensions d'image invalides")
            if w > h:
                cx = (w - h) // 2
                sq = im.crop((cx, 0, cx + h, h))
            elif h > w:
                sq = im.resize((h, h), Image.Resampling.LANCZOS)
            else:
                sq = im.copy()

            if sq.mode in ("RGBA", "LA", "P"):
                sq = sq.convert("RGB")

            with open(tmp_cov, "wb") as f_cov:
                sq.save(f_cov, "JPEG", quality=95)
                f_cov.flush()
                os.fsync(f_cov.fileno())

        if not tmp_cov.is_file() or tmp_cov.stat().st_size <= 0 or not is_valid_image_bytes(tmp_cov.read_bytes()):
            raise ValueError("Fichier cover.jpg temporaire invalide après encodage JPEG")

        _atomic_replace_with_retry(tmp_cov, cov)

        # 4. Injection dans les tags des pistes avec kid3-cli
        if audio_files:
            embed_cover_with_kid3(audio_files, cov, timeout=40)

        marker = p / ".cover_normalized"
        try:
            marker.touch()
        except Exception:
            pass

        label_type = "Officielle Studio 1:1" if is_official_studio else "YouTube HD 1:1"
        logger.info(f"Pochette restaurée [{label_type}] pour {p.name} (écriture atomique vérifiée)")
        return True

    except Exception as e:
        logger.warning(f"Erreur traitement jaquette pour {p.name}: {e}")
        return False
    finally:
        for leftover in (temp_thumb, tmp_cov):
            try:
                if leftover.exists():
                    leftover.unlink()
            except OSError:
                pass


def _run_restore_all(target_dir: Path, broadcast_fn=None):
    global _restore_state, _restore_stop_event

    pct = 0.0
    try:
        album_dirs: List[Path] = []
        for root, dirs, files in os.walk(str(target_dir)):
            if _restore_stop_event.is_set():
                break
            p_root = Path(root)
            if (p_root.name.startswith(".") and not p_root.name.startswith("..")) or p_root.name.lower() in {"_imports", ".cache", "cache"}:
                dirs.clear()
                continue
            has_audio = any(Path(f).suffix.lower() in AUDIO_EXTENSIONS for f in files)
            if has_audio:
                album_dirs.append(p_root)

        total = len(album_dirs)
        with _restore_lock:
            _restore_state.update({
                "running": True,
                "current": 0,
                "total": total,
                "album": "",
                "repaired": 0,
                "failed": 0,
                "percent": 0.0,
                "done": False,
                "error": None
            })
            snapshot = dict(_restore_state)

        if broadcast_fn:
            try:
                broadcast_fn({"type": "covers_restore_progress", **snapshot})
            except Exception:
                pass

        repaired = 0
        failed = 0

        for i, a_dir in enumerate(album_dirs, 1):
            if _restore_stop_event.is_set():
                logger.info("Restauration des jaquettes interrompue par l'utilisateur.")
                break

            album_label = f"{a_dir.parent.name} / {a_dir.name}"
            pct = round((i / max(1, total)) * 100, 1)

            with _restore_lock:
                _restore_state.update({
                    "current": i,
                    "album": album_label,
                    "percent": pct
                })
                snapshot = dict(_restore_state)

            if broadcast_fn:
                try:
                    broadcast_fn({"type": "covers_restore_progress", **snapshot})
                except Exception:
                    pass

            try:
                ok = repair_album_cover(a_dir)
            except Exception as e:
                logger.warning(f"Exception isolée restauration pochette {a_dir.name}: {e}")
                ok = False

            if ok:
                repaired += 1
            else:
                failed += 1

            with _restore_lock:
                _restore_state.update({
                    "repaired": repaired,
                    "failed": failed
                })

            time.sleep(0.1)
    except Exception as e:
        logger.error(f"Erreur fatale dans _run_restore_all: {e}")
        with _restore_lock:
            _restore_state["error"] = str(e)
    finally:
        with _restore_lock:
            _restore_state.update({
                "running": False,
                "done": True,
                "percent": 100.0 if not _restore_stop_event.is_set() else pct
            })
            final_snapshot = dict(_restore_state)

        if broadcast_fn:
            try:
                broadcast_fn({"type": "covers_restore_completed", **final_snapshot})
            except Exception:
                pass

        try:
            library_indexer._save_to_cache()
        except Exception:
            pass


def start_restoration_task(target_dir: Optional[Path | str] = None, broadcast_fn=None) -> Dict[str, Any]:
    global _restore_thread, _restore_stop_event

    with _restore_lock:
        if _restore_state["running"]:
            return {"status": "already_running", **_restore_state}

        _restore_stop_event.clear()
        _restore_state.update({
            "running": True,
            "current": 0,
            "total": 0,
            "album": "",
            "repaired": 0,
            "failed": 0,
            "percent": 0.0,
            "done": False,
            "error": None
        })

    lib_path = Path(target_dir) if target_dir else (
        Path(config.library_dir) if config.library_dir else (
            Path(config.export_dir) if config.export_dir else Path(DEFAULT_EXPORT_DIR)
        )
    )

    if not lib_path.exists() or not lib_path.is_dir():
        with _restore_lock:
            _restore_state.update({"running": False, "error": f"Dossier introuvable : {lib_path}"})
        return {"status": "error", "message": f"Dossier introuvable : {lib_path}"}

    _restore_thread = threading.Thread(
        target=_run_restore_all,
        args=(lib_path, broadcast_fn),
        daemon=True,
        name="CoversRestorationThread"
    )
    _restore_thread.start()

    return {"status": "started", "total_estimated": len(library_indexer.albums)}
