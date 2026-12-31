"""Asynchronous MusicBrainz DiscID lookup and Cover Art Archive downloader.

Provides:
- ``lookup_discid_musicbrainz``: queries MusicBrainz WS/2 by exact DiscID with
  fuzzy TOC fallback, global 1.1 s rate-limiting, automatic multi-disc
  ``disc_number`` / ``total_discs`` detection, and clean offline fallback.
- ``fetch_cd_cover_artwork``: downloads front cover via Cover Art Archive
  (release -> release-group -> SoundStash ``fetch_official_album_cover`` fallback)
  with Pillow validation and RGB JPEG normalization.
"""

from __future__ import annotations

import asyncio
import io
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

import httpx
from PIL import Image

from backend.config import APP_VERSION
from backend.genre_service import detect_genre_sync
from backend.library_indexer import clean_genre_str
from backend.logger import get_logger
from backend.tagger_pkg.text_utils import clean_artist_name, strip_feat_from_artist

logger = get_logger(__name__)

MUSICBRAINZ_BASE_URL = "https://musicbrainz.org/ws/2"
CAA_BASE_URL = "https://coverartarchive.org"
USER_AGENT = f"SoundStash/{APP_VERSION} (https://github.com/soundstash)"
MB_RATE_LIMIT_SECONDS = 1.1
COVER_PREVIEW_CACHE_MAX_ENTRIES = 64

_MB_RATE_LOCK = asyncio.Lock()
_MB_LAST_REQUEST_TS = 0.0
_COVER_PREVIEW_CACHE: OrderedDict[tuple[str, str, str, str], bytes] = OrderedDict()


async def _respect_mb_rate_limit() -> None:
    """Enforce global 1.1 s minimum spacing between MusicBrainz API requests."""
    global _MB_LAST_REQUEST_TS
    async with _MB_RATE_LOCK:
        now = time.monotonic()
        wait_s = MB_RATE_LIMIT_SECONDS - (now - _MB_LAST_REQUEST_TS)
        if wait_s > 0:
            await asyncio.sleep(wait_s)
        _MB_LAST_REQUEST_TS = time.monotonic()


def _format_artist_credit(artist_credit: list[dict[str, Any]] | None) -> str:
    if not artist_credit or not isinstance(artist_credit, list):
        return ""
    parts: list[str] = []
    for item in artist_credit:
        if not isinstance(item, dict):
            continue
        name = item.get("name") or (item.get("artist") or {}).get("name") or ""
        joinphrase = item.get("joinphrase") or ""
        if name:
            parts.append(str(name))
        if joinphrase:
            parts.append(str(joinphrase))
    return "".join(parts).strip()


def _extract_year(date_str: str | None) -> str:
    if not date_str:
        return ""
    s = str(date_str).strip()
    if len(s) >= 4 and s[:4].isdigit():
        return s[:4]
    return ""


def _extract_mb_genre(release: dict[str, Any], rg: dict[str, Any]) -> str:
    """Extract highest-count genre/tag from MusicBrainz release or release-group."""
    for container in (rg, release):
        if not isinstance(container, dict):
            continue
        for key in ("genres", "tags"):
            items = container.get(key)
            if not isinstance(items, list) or not items:
                continue
            ranked = sorted(
                (it for it in items if isinstance(it, dict) and it.get("name")),
                key=lambda it: int(it.get("count") or 0),
                reverse=True,
            )
            for item in ranked:
                cleaned = clean_genre_str(str(item.get("name") or ""))
                if cleaned:
                    return cleaned
    return ""


def _resolve_album_artist_rule(raw_album_artist: str, track_artists: list[str]) -> str:
    """Align album artist with SoundStash downloaded-album rules (uniformize.py).

    - Strips 'feat.' from studio album artist while preserving per-track artist credits.
    - Promotes to 'Various Artists' when > 30% of tracks have a distinct artist.
    """
    alb_art = clean_artist_name(raw_album_artist or "")
    if alb_art and alb_art not in {"Various Artists", "Artiste inconnu"}:
        alb_art = clean_artist_name(strip_feat_from_artist(alb_art))
    if not alb_art:
        alb_art = "Artiste inconnu"

    if alb_art not in {"Various Artists", "Artiste inconnu"} and track_artists:
        valid = [a.strip().lower() for a in track_artists if a and a.strip()]
        if valid:
            main_low = alb_art.lower()
            different = sum(1 for a in valid if main_low not in a and a not in main_low)
            if (different / len(valid)) > 0.30:
                alb_art = "Various Artists"
    return alb_art


def _parse_mb_release(
    release: dict[str, Any],
    disc_id: str,
    expected_track_count: int | None = None,
) -> dict[str, Any]:
    """Normalize a single MusicBrainz release JSON object into SoundStash format."""
    release_mbid = str(release.get("id") or "")
    rg = release.get("release-group") or {}
    release_group_mbid = str(rg.get("id") or "")
    title = str(release.get("title") or "").strip()
    raw_artist = _format_artist_credit(release.get("artist-credit"))
    year = _extract_year(release.get("date") or rg.get("first-release-date"))
    country = str(release.get("country") or "").strip()
    genre = _extract_mb_genre(release, rg)

    media_list = release.get("media") or []
    total_discs = max(1, len(media_list))
    selected_medium: dict[str, Any] | None = None
    disc_number = 1

    # 1. Exact DiscID match on medium.discs
    for idx, medium in enumerate(media_list):
        if not isinstance(medium, dict):
            continue
        discs = medium.get("discs") or []
        if any(isinstance(d, dict) and d.get("id") == disc_id for d in discs):
            selected_medium = medium
            disc_number = int(medium.get("position") or (idx + 1))
            break

    # 2. Fallback match by track count (for fuzzy TOC lookups)
    if selected_medium is None and expected_track_count is not None:
        for idx, medium in enumerate(media_list):
            if not isinstance(medium, dict):
                continue
            m_tracks = medium.get("tracks") or []
            m_count = int(medium.get("track-count") or len(m_tracks))
            if m_count == expected_track_count:
                selected_medium = medium
                disc_number = int(medium.get("position") or (idx + 1))
                break

    # 3. Default to first medium
    if selected_medium is None and media_list:
        first_m = media_list[0]
        if isinstance(first_m, dict):
            selected_medium = first_m
            disc_number = int(first_m.get("position") or 1)

    parsed_tracks: list[dict[str, Any]] = []
    if selected_medium:
        for t_idx, trk in enumerate(selected_medium.get("tracks") or [], start=1):
            if not isinstance(trk, dict):
                continue
            rec = trk.get("recording") or {}
            t_num_raw = trk.get("position") or trk.get("number") or t_idx
            try:
                t_num = int(str(t_num_raw).strip())
            except ValueError:
                t_num = t_idx
            t_title = str(trk.get("title") or rec.get("title") or f"Track {t_num:02d}").strip()
            t_artist = (
                _format_artist_credit(trk.get("artist-credit"))
                or _format_artist_credit(rec.get("artist-credit"))
                or raw_artist
            )
            t_artist = clean_artist_name(t_artist) if t_artist else ""
            length_ms = trk.get("length") or rec.get("length")
            parsed_tracks.append(
                {
                    "number": t_num,
                    "title": t_title,
                    "artist": t_artist,
                    "duration_ms": int(length_ms) if isinstance(length_ms, (int, float)) else None,
                }
            )

    artist = _resolve_album_artist_rule(raw_artist, [t["artist"] for t in parsed_tracks])
    cover_url = f"{CAA_BASE_URL}/release/{release_mbid}/front-500" if release_mbid else ""
    return {
        "release_mbid": release_mbid,
        "release_group_mbid": release_group_mbid,
        "title": title,
        "artist": artist,
        "year": year,
        "genre": genre,
        "country": country,
        "disc_number": disc_number,
        "total_discs": total_discs,
        "cover_url": cover_url,
        "tracks": parsed_tracks,
    }


async def lookup_discid_musicbrainz(
    disc_id: str,
    toc_string: str | None = None,
    expected_track_count: int | None = None,
    timeout_sec: float = 8.0,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Query MusicBrainz WS/2 by DiscID with fuzzy TOC fallback and offline resilience.

    Never raises on network/offline errors; returns a structured dict with
    ``found``, ``match_type``, ``offline``, and ``releases``.
    """
    if not disc_id:
        return {
            "found": False,
            "match_type": "none",
            "offline": False,
            "releases": [],
        }

    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    params: dict[str, str] = {
        "inc": "artists recordings release-groups",
        "fmt": "json",
    }
    if toc_string:
        params["toc"] = toc_string

    url = f"{MUSICBRAINZ_BASE_URL}/discid/{disc_id}"
    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(
        headers=headers,
        timeout=httpx.Timeout(timeout_sec),
        follow_redirects=True,
    )

    max_attempts = 3
    retry_delays = (1.5, 3.0)
    try:
        resp: httpx.Response | None = None
        for attempt in range(max_attempts):
            await _respect_mb_rate_limit()
            try:
                resp = await client.get(url, params=params, headers=headers)
            except httpx.TimeoutException:
                if attempt < max_attempts - 1:
                    await asyncio.sleep(retry_delays[min(attempt, len(retry_delays) - 1)])
                    continue
                raise

            if resp.status_code == 404:
                return {
                    "found": False,
                    "match_type": "none",
                    "offline": False,
                    "releases": [],
                }
            if resp.status_code in (429, 503) and attempt < max_attempts - 1:
                retry_after = resp.headers.get("Retry-After")
                wait_s = retry_delays[min(attempt, len(retry_delays) - 1)]
                if retry_after:
                    try:
                        wait_s = max(wait_s, min(float(retry_after), 10.0))
                    except ValueError:
                        pass
                logger.warning(
                    f"MusicBrainz HTTP {resp.status_code} for {disc_id}, retry {attempt + 1}/{max_attempts - 1} in {wait_s:.1f}s"
                )
                await asyncio.sleep(wait_s)
                continue
            resp.raise_for_status()
            break

        assert resp is not None
        payload = resp.json()

        raw_releases = payload.get("releases") or []
        if not isinstance(raw_releases, list):
            raw_releases = []

        # Exact match returns top-level 'id' == disc_id; fuzzy TOC returns release-list without matching disc id
        match_type = "exact" if payload.get("id") == disc_id else "fuzzy"
        releases = [
            _parse_mb_release(rel, disc_id=disc_id, expected_track_count=expected_track_count)
            for rel in raw_releases
            if isinstance(rel, dict)
        ]

        # Resolve genre via existing SoundStash genre_service if MB release had no genre
        if releases and not releases[0].get("genre"):
            first_rel = releases[0]
            if first_rel.get("artist") and first_rel.get("title"):
                try:
                    resolved_genre = await asyncio.wait_for(
                        asyncio.to_thread(
                            detect_genre_sync,
                            first_rel["artist"],
                            first_rel["title"],
                            True,
                        ),
                        timeout=3.0,
                    )
                    cleaned_genre = clean_genre_str(resolved_genre) or ""
                    if cleaned_genre:
                        for rel in releases:
                            if not rel.get("genre"):
                                rel["genre"] = cleaned_genre
                except Exception:
                    pass

        return {
            "found": len(releases) > 0,
            "match_type": match_type if releases else "none",
            "offline": False,
            "releases": releases,
        }
    except (httpx.HTTPError, OSError, ValueError) as exc:
        logger.warning(f"MusicBrainz lookup offline/unavailable for {disc_id}: {exc}")
        return {
            "found": False,
            "match_type": "offline",
            "offline": True,
            "releases": [],
            "error": str(exc),
        }
    finally:
        if owns_client:
            await client.aclose()


def _validate_and_encode_cover_jpeg(raw_bytes: bytes) -> bytes | None:
    """Validate image bytes using Pillow (>= 100x100) and return clean RGB JPEG bytes."""
    if not raw_bytes or len(raw_bytes) < 512:
        return None
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img_check:
            img_check.verify()
        with Image.open(io.BytesIO(raw_bytes)) as img:
            w, h = img.size
            if w < 100 or h < 100:
                return None
            rgb = img.convert("RGB")
            out_buf = io.BytesIO()
            rgb.save(out_buf, format="JPEG", quality=92, optimize=True)
            encoded = out_buf.getvalue()
            return encoded if encoded else None
    except Exception as exc:
        logger.debug(f"Cover validation failed: {exc}")
        return None


def _validate_and_save_cover_bytes(raw_bytes: bytes, dest_path: Path) -> bool:
    """Validate image bytes using Pillow and save as clean RGB JPEG."""
    encoded = _validate_and_encode_cover_jpeg(raw_bytes)
    if not encoded:
        return False
    try:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        with open(dest_path, "wb") as fh:
            fh.write(encoded)
        return dest_path.is_file() and dest_path.stat().st_size > 0
    except Exception as exc:
        logger.debug(f"Cover save failed: {exc}")
        return False


async def _fetch_cover_jpeg_bytes(
    *,
    release_mbid: str | None = None,
    release_group_mbid: str | None = None,
    artist: str = "",
    album: str = "",
    direct_url: str | None = None,
    size_suffix: str = "front-1200",
    timeout_sec: float = 10.0,
    http_client: httpx.AsyncClient | None = None,
) -> bytes | None:
    """Shared cover art resolution helper (CAA release -> CAA release-group -> direct_url -> iTunes/Deezer)."""
    rel_id = (release_mbid or "").strip()
    rg_id = (release_group_mbid or "").strip()
    art = (artist or "").strip()
    alb = (album or "").strip()

    candidate_urls: list[str] = []
    if rel_id:
        candidate_urls.append(f"{CAA_BASE_URL}/release/{rel_id}/{size_suffix}")
    if rg_id:
        candidate_urls.append(f"{CAA_BASE_URL}/release-group/{rg_id}/{size_suffix}")
    if direct_url and direct_url not in candidate_urls:
        candidate_urls.append(direct_url)

    headers = {"User-Agent": USER_AGENT}
    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(
        headers=headers,
        timeout=httpx.Timeout(timeout_sec),
        follow_redirects=True,
    )

    try:
        for url in candidate_urls:
            try:
                resp = await client.get(url, headers=headers)
                if resp.status_code == 200 and resp.content:
                    encoded = _validate_and_encode_cover_jpeg(resp.content)
                    if encoded:
                        return encoded
            except (httpx.HTTPError, OSError) as exc:
                logger.debug(f"CAA fetch failed for {url}: {exc}")

        # Fallback: existing SoundStash official album cover fetcher (iTunes / Deezer)
        if art and alb:
            try:
                from backend.cover_restorer import fetch_official_album_cover

                fallback_url = await asyncio.to_thread(
                    fetch_official_album_cover, art, alb
                )
                if fallback_url:
                    resp = await client.get(fallback_url, headers=headers)
                    if resp.status_code == 200 and resp.content:
                        encoded = _validate_and_encode_cover_jpeg(resp.content)
                        if encoded:
                            return encoded
            except Exception as exc:
                logger.debug(f"Fallback cover fetch failed for {art} - {alb}: {exc}")

        return None
    finally:
        if owns_client:
            await client.aclose()


def clear_cd_cover_preview_cache() -> None:
    """Clear the positive-only in-memory CD cover preview cache."""
    _COVER_PREVIEW_CACHE.clear()


async def resolve_cd_cover_preview_bytes(
    release_mbid: str = "",
    release_group_mbid: str = "",
    artist: str = "",
    album: str = "",
    force_refresh: bool = False,
    timeout_sec: float = 6.5,
    http_client: httpx.AsyncClient | None = None,
) -> bytes | None:
    """Resolve and validate CD cover preview bytes in RAM (positive-only LRU cache, max 64)."""
    rel_id = (release_mbid or "").strip()
    rg_id = (release_group_mbid or "").strip()
    art = (artist or "").strip()
    alb = (album or "").strip()
    if not (rel_id or rg_id or (art and alb)):
        return None

    cache_key = (rel_id, rg_id, art.lower(), alb.lower())
    if not force_refresh and cache_key in _COVER_PREVIEW_CACHE:
        _COVER_PREVIEW_CACHE.move_to_end(cache_key)
        return _COVER_PREVIEW_CACHE[cache_key]

    jpeg_bytes = await _fetch_cover_jpeg_bytes(
        release_mbid=rel_id or None,
        release_group_mbid=rg_id or None,
        artist=art,
        album=alb,
        direct_url=None,
        size_suffix="front-500",
        timeout_sec=timeout_sec,
        http_client=http_client,
    )
    if jpeg_bytes:
        _COVER_PREVIEW_CACHE[cache_key] = jpeg_bytes
        _COVER_PREVIEW_CACHE.move_to_end(cache_key)
        while len(_COVER_PREVIEW_CACHE) > COVER_PREVIEW_CACHE_MAX_ENTRIES:
            _COVER_PREVIEW_CACHE.popitem(last=False)
        return jpeg_bytes

    # Never cache negative results (404/429/5xx/timeout)
    return None


async def fetch_cd_cover_artwork(
    dest_path: Path | str,
    release_mbid: str | None = None,
    release_group_mbid: str | None = None,
    artist: str = "",
    album: str = "",
    direct_url: str | None = None,
    timeout_sec: float = 10.0,
    http_client: httpx.AsyncClient | None = None,
) -> bool:
    """Download and Pillow-validate album cover art into ``dest_path``.

    Resolution order:
    1. Cover Art Archive ``release/{release_mbid}/front-1200``
    2. Cover Art Archive ``release-group/{release_group_mbid}/front-1200``
    3. Optional explicit ``direct_url``
    4. Fallback via ``backend.cover_restorer.fetch_official_album_cover``
    """
    dest = Path(dest_path)
    jpeg_bytes = await _fetch_cover_jpeg_bytes(
        release_mbid=release_mbid,
        release_group_mbid=release_group_mbid,
        artist=artist,
        album=album,
        direct_url=direct_url,
        size_suffix="front-1200",
        timeout_sec=timeout_sec,
        http_client=http_client,
    )
    if not jpeg_bytes:
        return False
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        with open(dest, "wb") as fh:
            fh.write(jpeg_bytes)
        return dest.is_file() and dest.stat().st_size > 0
    except Exception as exc:
        logger.debug(f"Cover write failed for {dest}: {exc}")
        return False
