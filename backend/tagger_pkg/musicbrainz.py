"""Client MusicBrainz synchrone : caches, rate-limit 1 req/s, crédits d'artistes par piste, année de sortie originale."""
import json
import re
import time
import urllib.parse
import urllib.request
from typing import Optional, Dict, Tuple
from backend.tagger_pkg.common import logger
from backend.tagger_pkg.text_utils import escape_lucene_phrase, escape_lucene_query, extract_core_album_title, is_empty_or_na


# Cache MusicBrainz : (album_lower, artist_lower) -> {position_str: artist_credit}
_MB_TRACK_ARTISTS_CACHE: Dict[Tuple[str, str], Optional[Dict[str, str]]] = {}

_MB_TRACKS_CACHE: Dict[Tuple[str, str], Optional[Dict[int, Dict[str, str]]]] = {}

# MusicBrainz exige ce format : AppName/version (email) — sans email, les requêtes sont rejetées
_MB_HEADERS = {"User-Agent": "SoundStash/4.0.2 (soundstash@helmicretro.local)"}

_LAST_MB_REQUEST_TIME = 0


def fetch_musicbrainz_track_artists_sync(
    album: str,
    artist: str,
    expected_track_count: Optional[int] = None
) -> Optional[Dict[str, str]]:
    """
    Interroge MusicBrainz pour récupérer les crédits d'artistes et les durées par position de piste
    d'un album donné. Retourne un dict {position_str: artist_credit} ou None si pas trouvé.
    Les résultats sont mis en cache pour éviter les appels redondants.
    Intègre une recherche multicandidats tolérante aux OST, compilations et inversions de titres.
    """
    if is_empty_or_na(album) or is_empty_or_na(artist):
        return None
    cache_key = (album.lower().strip(), artist.lower().strip())
    if cache_key in _MB_TRACK_ARTISTS_CACHE:
        return _MB_TRACK_ARTISTS_CACHE[cache_key]

    logger.info(f"MusicBrainz lookup : '{album}' / '{artist}' (pistes attendues: {expected_track_count})")
    try:
        def mb_get(url: str):
            """Effectue un GET MusicBrainz avec retry sur 503 (rate limit)."""
            global _LAST_MB_REQUEST_TIME
            for attempt in range(2):
                elapsed = time.time() - _LAST_MB_REQUEST_TIME
                if elapsed < 1.1:
                    time.sleep(1.1 - elapsed)
                
                req = urllib.request.Request(url, headers=_MB_HEADERS)
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        _LAST_MB_REQUEST_TIME = time.time()
                        return json.loads(resp.read().decode("utf-8", errors="ignore"))
                except urllib.error.HTTPError as e:
                    _LAST_MB_REQUEST_TIME = time.time()
                    if e.code == 503 and attempt == 0:
                        logger.warning(f"MusicBrainz 503 rate-limit, retry dans 1.5s ({url[:60]})")
                        time.sleep(1.5)
                        _LAST_MB_REQUEST_TIME = time.time()
                    else:
                        raise
            return {}

        core_title, is_ost = extract_core_album_title(album)
        is_va = artist.lower() in {"various artists", "various", "artiste inconnu", "divers artistes", "soundtrack", "ost"} or is_ost
        q_album = escape_lucene_phrase(album)
        q_artist = escape_lucene_phrase(artist)
        q_core = escape_lucene_phrase(core_title) if core_title else ""

        # Stratégie multicandidats pour maximiser les chances de correspondance exacte
        query_candidates = []
        if not is_va:
            query_candidates.append(f'release:"{q_album}" AND artist:"{q_artist}"')
        
        if is_va:
            query_candidates.append(f'release:"{q_album}" AND (artist:"Various Artists" OR soundtrack)')
            query_candidates.append(f'release:"{q_album}"')
        else:
            query_candidates.append(f'release:"{q_album}"')

        if core_title and core_title.lower() != album.lower():
            if is_va:
                query_candidates.append(f'release:"{q_core}" AND (artist:"Various Artists" OR soundtrack)')
                query_candidates.append(f'release:({escape_lucene_query(core_title)}) AND soundtrack')
                query_candidates.append(f'release:"{q_core}"')
            else:
                query_candidates.append(f'release:"{q_core}" AND artist:"{q_artist}"')
                query_candidates.append(f'release:"{q_core}"')

        # Fallback par termes de recherche Lucene sans contrainte de guillemets stricts
        target_text = core_title if core_title else album
        target_clean = re.sub(r'[^\w\s]', ' ', target_text).strip()
        if target_clean:
            if is_va:
                query_candidates.append(f'release:({escape_lucene_query(target_clean)}) AND (soundtrack OR "Various Artists")')
            else:
                query_candidates.append(f'release:({escape_lucene_query(target_clean)}) AND artist:({escape_lucene_query(artist)})')

        releases = []
        for q_str in query_candidates:
            q_enc = urllib.parse.quote(q_str)
            search_url = f"https://musicbrainz.org/ws/2/release/?query={q_enc}&fmt=json&limit=5"
            data = mb_get(search_url)
            cur_releases = data.get("releases", [])
            if cur_releases:
                releases = cur_releases
                logger.info(f"MusicBrainz : release(s) trouvée(s) avec la requête '{q_str}'")
                break

        if not releases:
            logger.info(f"MusicBrainz : aucune release trouvée pour '{album}' / '{artist}'")
            _MB_TRACK_ARTISTS_CACHE[cache_key] = None
            _MB_TRACKS_CACHE[cache_key] = None
            return None

        if expected_track_count and expected_track_count > 0:
            best = sorted(
                releases,
                key=lambda x: (
                    -x.get("score", 0),
                    abs((x.get("track-count") or 0) - expected_track_count)
                )
            )[0]
        else:
            best = max(releases, key=lambda x: x.get("score", 0))

        release_id = best["id"]
        logger.info(f"MusicBrainz : release retenue '{best.get('title')}' (id={release_id}, score={best.get('score')}, pistes={best.get('track-count')})")

        time.sleep(1.1)
        detail_url = f"https://musicbrainz.org/ws/2/release/{release_id}?inc=recordings+artist-credits&fmt=json"
        detail = mb_get(detail_url)

        track_credits: Dict[str, str] = {}
        all_tracks_info: Dict[int, Dict[str, str]] = {}
        position_offset = 0
        for medium in detail.get("media", []):
            for track in medium.get("tracks", []):
                pos = track.get("position", 0) + position_offset
                rec = track.get("recording", {})
                track_title = track.get("title") or rec.get("title", "")
                credits = rec.get("artist-credit", []) or track.get("artist-credit", [])
                artist_str = ""
                for c in credits:
                    if isinstance(c, dict):
                        name = c.get("name") or c.get("artist", {}).get("name", "")
                        artist_str += name + c.get("joinphrase", "")
                if artist_str:
                    track_credits[str(pos)] = artist_str.strip()

                # Extraction de la durée originale
                length_ms = track.get("length") or rec.get("length")
                dur_str = ""
                if length_ms and isinstance(length_ms, (int, float)) and length_ms > 0:
                    total_sec = round(length_ms / 1000)
                    if total_sec >= 3600:
                        dur_str = f"{total_sec // 3600}:{(total_sec % 3600) // 60:02d}:{total_sec % 60:02d}"
                    else:
                        dur_str = f"{total_sec // 60}:{total_sec % 60:02d}"

                if pos > 0 and track_title:
                    all_tracks_info[pos] = {
                        "title": track_title.strip(),
                        "artist": artist_str.strip() if artist_str else artist,
                        "duration": dur_str
                    }
            position_offset += medium.get("track-count", 0)

        feat_tracks = {k: v for k, v in track_credits.items() if v.lower() != artist.lower()}
        if feat_tracks:
            logger.info(f"MusicBrainz : {len(feat_tracks)} piste(s) avec feat. détecté(s) : " +
                       ", ".join(f"#{k}={v}" for k, v in sorted(feat_tracks.items(), key=lambda x: int(x[0]))))
        else:
            logger.info(f"MusicBrainz : {len(track_credits)} pistes, aucun feat. différent de l'artiste album")

        result = track_credits if track_credits else None
        _MB_TRACK_ARTISTS_CACHE[cache_key] = result
        _MB_TRACKS_CACHE[cache_key] = all_tracks_info if all_tracks_info else None
        return result
    except Exception as e:
        logger.warning(f"MusicBrainz erreur pour '{album}' / '{artist}' : {e}")
        _MB_TRACK_ARTISTS_CACHE[cache_key] = None
        _MB_TRACKS_CACHE[cache_key] = None
        return None


def fetch_musicbrainz_release_tracks_sync(
    album: str,
    artist: str,
    expected_track_count: Optional[int] = None
) -> Optional[Dict[int, Dict[str, str]]]:
    """
    Retourne un dictionnaire {position_num: {'title': str, 'artist': str, 'duration': str}} pour un album donné via MusicBrainz.
    """
    if is_empty_or_na(album) or is_empty_or_na(artist):
        return None
    cache_key = (album.lower().strip(), artist.lower().strip())
    if cache_key in _MB_TRACKS_CACHE and _MB_TRACKS_CACHE[cache_key] is not None:
        return _MB_TRACKS_CACHE[cache_key]
    fetch_musicbrainz_track_artists_sync(album, artist, expected_track_count=expected_track_count)
    return _MB_TRACKS_CACHE.get(cache_key)


def detect_original_release_year(album_title: str, artist: Optional[str] = None) -> Optional[str]:
    """
    Détecte l'année officielle originale de sortie d'un album studio via MusicBrainz release-group et iTunes API.
    Contourne les années de réédition/upload YouTube erronées en cherchant la véritable première parution.
    """
    clean_alb = (album_title or "").strip()
    clean_art = (artist or "").strip()
    if not clean_alb:
        return None

    # Nettoyer les suffixes courants : [Album], [Deluxe Edition], (Remastered), etc.
    core_alb = re.sub(r'[\(\[\{](?:remaster(?:ed)?|deluxe|expanded|anniversary|bonus|explicit|edition|version|reissue|live)[\)\]\}]', '', clean_alb, flags=re.IGNORECASE).strip()
    core_alb = re.sub(r'\s*\[(album|playlist|single|rip|concert|video)\]\s*', '', core_alb, flags=re.IGNORECASE).strip()
    if not core_alb:
        core_alb = clean_alb

    # 1. Tentative prioritaire MusicBrainz release-group (oriente vers la véritable première sortie historique de l'album)
    try:
        global _LAST_MB_REQUEST_TIME
        safe_alb = core_alb.replace('"', '').strip()
        art_candidates = []
        if clean_art and clean_art.lower() not in {"various artists", "artiste inconnu", "unknown"}:
            art_candidates.append(clean_art.replace('"', '').strip())
            # Gestion des variantes courantes (ex: "-M- Matthieu Chedid" -> "-M-", "Matthieu Chedid")
            if "-M-" in clean_art:
                art_candidates.append("-M-")
                art_candidates.append(clean_art.replace("-M-", "").strip())
            elif " / " in clean_art:
                art_candidates.append(clean_art.split(" / ")[0].strip())
            elif " & " in clean_art:
                art_candidates.append(clean_art.split(" & ")[0].strip())
        else:
            art_candidates.append(None)

        for cand_art in art_candidates:
            query_parts = [f'releasegroup:"{safe_alb}"']
            if cand_art:
                query_parts.append(f'artist:"{cand_art}"')
            mb_query = " AND ".join(query_parts)
            mb_url = f"https://musicbrainz.org/ws/2/release-group/?query={urllib.parse.quote(mb_query)}&fmt=json&limit=3"

            # Respect strict du rate limit MusicBrainz (1 req/sec max)
            elapsed = time.time() - _LAST_MB_REQUEST_TIME
            if elapsed < 1.1:
                time.sleep(1.1 - elapsed)

            req = urllib.request.Request(mb_url, headers=_MB_HEADERS)
            try:
                with urllib.request.urlopen(req, timeout=5) as res:
                    _LAST_MB_REQUEST_TIME = time.time()
                    data = json.loads(res.read().decode("utf-8", errors="ignore"))
                    for rg in data.get("release-groups", []):
                        frd = rg.get("first-release-date") or ""
                        if len(frd) >= 4 and frd[:4].isdigit():
                            y = frd[:4]
                            if 1920 <= int(y) <= 2099:
                                return y
            except urllib.error.HTTPError as e:
                _LAST_MB_REQUEST_TIME = time.time()
                if e.code == 503:
                    time.sleep(1.2)
                else:
                    break
            except Exception:
                break
    except Exception as e:
        logger.debug(f"[Detect Year] Erreur MusicBrainz: {e}")

    # 2. Repli rapide via iTunes Search API si MusicBrainz n'a rien trouvé
    try:
        search_terms = []
        if clean_art and clean_art.lower() not in {"various artists", "artiste inconnu", "unknown"}:
            search_terms.append(f"{clean_art} {core_alb}")
            if "-M-" in clean_art:
                search_terms.append(f"Matthieu Chedid {core_alb}")
        search_terms.append(core_alb)

        for st in search_terms[:2]:
            itunes_url = f"https://itunes.apple.com/search?term={urllib.parse.quote(st)}&entity=album&limit=5"
            req = urllib.request.Request(itunes_url, headers={"User-Agent": "SoundStash/4.2.3"})
            with urllib.request.urlopen(req, timeout=4) as res:
                data = json.loads(res.read().decode("utf-8", errors="ignore"))
                results = data.get("results", [])
                years_found = []
                for item in results:
                    rel_date = item.get("releaseDate") or ""
                    if len(rel_date) >= 4:
                        y = rel_date[:4]
                        if y.isdigit() and 1920 <= int(y) <= 2099:
                            years_found.append(int(y))
                if years_found:
                    return str(min(years_found))
    except Exception as e:
        logger.debug(f"[Detect Year] Erreur iTunes: {e}")

    return None
