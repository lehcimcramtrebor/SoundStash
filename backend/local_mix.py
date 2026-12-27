"""
Moteur de recommandation hors-ligne « Mix local » pour SoundStash.
- 100 % standard library Python + modules internes (zéro dépendance lourde, zéro appel réseau).
- 3 profils nommés : faithful (Fidèle), balanced (Équilibré), rediscovery (Redécouverte).
- Déterministe et testable (injection optionnelle de rng / rng_seed / albums / stats_cache / now_ts).
- Repli progressif sur 4 paliers (jamais de boucle infinie, sortie propre si tout est épuisé).
- Explication structurée `reason` par piste pour l'info-bulle i18n côté interface.
"""

from __future__ import annotations

import math
import random
import re
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from backend.deps import _build_cover_url
from backend.genre_service import _normalize_genre_name
from backend.library_indexer import (
    DISC_SUBFOLDER_RE,
    clean_genre_str,
    extract_base_title,
    library_indexer,
    normalize_text,
    parse_duration_to_seconds,
)
from backend.logger import get_logger
from backend.playback_stats import playback_stats

logger = get_logger(__name__)

# Extensions audio strictes (exclut les vidéos mp4/mkv/webm)
LOCAL_MIX_AUDIO_EXTS: Set[str] = {
    ".m4a", ".mp3", ".flac", ".opus", ".ogg", ".aac", ".wav", ".wma",
}

GENERIC_ARTISTS: Set[str] = {
    "", "artiste inconnu", "unknown artist", "unknown", "various artists",
    "artistes divers", "na", "n/a", "compilation",
}

EXCLUDED_FOLDER_MARKERS: Tuple[str, ...] = (
    "_hors_analyse", "\\concerts\\", "/concerts/", "[concert]",
)

STUDIO_MIN_DURATION_SEC = 45
STUDIO_MAX_DURATION_SEC = 900  # 15 min
TOP_K_CANDIDATES = 18

GENRE_SPLIT_RE = re.compile(r"[/,;+|•]+")
YEAR_RE = re.compile(r"\b(19\d\d|20\d\d)\b")

# Table extensible de 12 familles musicales (termes normalisés sans accent, en minuscules)
GENRE_FAMILIES: Dict[str, Set[str]] = {
    "electronic": {
        "musique electronique", "electronic", "electronica", "electro", "house",
        "deep house", "tech house", "techno", "minimal", "trance", "psytrance",
        "synthwave", "retrowave", "vaporwave", "synthpop", "edm", "dance",
        "disco", "eurodance", "drum and bass", "dnb", "jungle", "dubstep",
        "downtempo", "ambient", "chillout", "chill", "idm", "trip hop", "triphop",
        "breakbeat", "french touch", "garage", "lo fi", "lofi",
    },
    "rock": {
        "rock", "classic rock", "alternative", "alternatif", "indie", "indie rock",
        "rock alternatif", "hard rock", "punk", "punk rock", "post punk", "grunge",
        "progressive rock", "rock progressif", "psychedelic", "psychedelique",
        "garage rock", "blues rock", "soft rock", "pop rock", "britpop", "new wave",
        "shoegaze", "rockabilly", "surf", "rock and roll", "rock & roll", "alternrock",
        "emo", "post rock",
    },
    "metal": {
        "metal", "heavy metal", "thrash metal", "death metal", "black metal",
        "power metal", "doom metal", "progressive metal", "nu metal", "metalcore",
        "hardcore", "industrial", "gothic", "symphonic metal", "stoner",
    },
    "pop": {
        "pop", "dance pop", "electropop", "indie pop", "teen pop", "art pop",
        "dream pop", "chamber pop", "k pop", "j pop", "euro pop", "top 40",
        "adult contemporary", "mainstream pop", "pop urbaine",
    },
    "chanson": {
        "variete francaise", "chanson francaise", "chanson", "french pop",
        "variete", "francophone", "cabaret", "yeye",
    },
    "hiphop": {
        "hip hop rap", "hip hop", "rap", "rap francais", "french rap", "trap",
        "old school", "boom bap", "gangsta", "drill", "grime", "conscious rap",
        "urban", "urbain",
    },
    "rnb_soul_funk": {
        "r b soul", "r&b soul", "rnb", "r&b", "soul", "neo soul", "funk",
        "groove", "motown", "gospel", "quiet storm", "boogie", "p funk",
    },
    "jazz_blues": {
        "jazz", "smooth jazz", "bebop", "swing", "vocal jazz", "cool jazz",
        "free jazz", "fusion", "acid jazz", "jazz funk", "bossa nova", "blues",
        "delta blues", "electric blues", "ragtime", "big band",
    },
    "classical": {
        "classique", "classical", "musique classique", "baroque", "opera",
        "symphonique", "symphonic", "orchestral", "chamber", "musique de chambre",
        "piano solo", "romantic", "choral", "contemporary classical",
    },
    "soundtrack": {
        "bande originale", "soundtrack", "soundtracks", "ost", "film", "cinema",
        "score", "film score", "tv", "video game", "jeux video", "chiptune",
        "game", "musical", "comedie musicale", "anime",
    },
    "folk_country": {
        "folk", "country", "americana", "bluegrass", "acoustic", "acoustique",
        "unplugged", "singer songwriter", "celtic", "celtique", "indie folk",
        "pop folk", "alt country", "chanson acoustique",
    },
    "world_reggae_latin": {
        "musiques du monde", "world", "world music", "reggae", "dub", "ska",
        "dancehall", "latin", "latino", "salsa", "cumbia", "reggaeton",
        "afrobeat", "afropop", "rai", "flamenco", "fado", "ethnic", "tribal",
        "samba", "bachata", "zouglou", "zouk", "kompa", "oriental",
    },
}

RELATED_FAMILIES: Dict[str, Set[str]] = {
    "electronic": {"pop", "hiphop", "rnb_soul_funk", "soundtrack"},
    "rock": {"metal", "pop", "folk_country", "jazz_blues"},
    "metal": {"rock", "soundtrack"},
    "pop": {"chanson", "electronic", "rnb_soul_funk", "rock", "folk_country"},
    "chanson": {"pop", "folk_country", "jazz_blues"},
    "hiphop": {"rnb_soul_funk", "electronic", "pop"},
    "rnb_soul_funk": {"hiphop", "jazz_blues", "pop", "electronic"},
    "jazz_blues": {"rnb_soul_funk", "classical", "chanson", "folk_country", "world_reggae_latin"},
    "classical": {"soundtrack", "jazz_blues"},
    "soundtrack": {"classical", "electronic", "rock", "metal"},
    "folk_country": {"rock", "chanson", "pop", "world_reggae_latin", "jazz_blues"},
    "world_reggae_latin": {"jazz_blues", "pop", "folk_country", "rnb_soul_funk"},
}

MIX_PROFILES: Dict[str, Dict[str, Any]] = {
    "faithful": {
        "id": "faithful",
        "label_key": "localMix.profile.faithful",
        "desc_key": "localMix.profile.faithfulDesc",
        "year_window": 4,
        "duration_ratio_min": 0.45,
        "duration_ratio_max": 2.2,
        "weights": {
            "genre": 50.0,
            "year": 25.0,
            "duration": 12.0,
            "variety": 8.0,
            "stats": 5.0,
        },
    },
    "balanced": {
        "id": "balanced",
        "label_key": "localMix.profile.balanced",
        "desc_key": "localMix.profile.balancedDesc",
        "year_window": 10,
        "duration_ratio_min": 0.30,
        "duration_ratio_max": 3.0,
        "weights": {
            "genre": 38.0,
            "year": 18.0,
            "duration": 10.0,
            "variety": 20.0,
            "stats": 14.0,
        },
    },
    "rediscovery": {
        "id": "rediscovery",
        "label_key": "localMix.profile.rediscovery",
        "desc_key": "localMix.profile.rediscoveryDesc",
        "year_window": 15,
        "duration_ratio_min": 0.25,
        "duration_ratio_max": 3.5,
        "weights": {
            "genre": 28.0,
            "year": 8.0,
            "duration": 6.0,
            "variety": 14.0,
            "stats": 44.0,
        },
    },
}


def get_mix_profiles_public() -> List[Dict[str, Any]]:
    """Retourne la définition publique des 3 profils pour l'interface."""
    return [
        {
            "id": p["id"],
            "label_key": p["label_key"],
            "desc_key": p["desc_key"],
            "year_window": p["year_window"],
        }
        for p in (MIX_PROFILES["faithful"], MIX_PROFILES["balanced"], MIX_PROFILES["rediscovery"])
    ]


def _norm_path(raw: Optional[str]) -> str:
    if not raw:
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    try:
        return str(Path(s).resolve()).replace("\\", "/").lower().rstrip("/")
    except Exception:
        return s.replace("\\", "/").lower().rstrip("/")


def _parse_year(val: Any) -> Optional[int]:
    if val is None:
        return None
    if isinstance(val, int) and 1900 <= val <= 2099:
        return val
    m = YEAR_RE.search(str(val))
    return int(m.group(1)) if m else None


def _is_generic_artist(norm_artist: str) -> bool:
    return not norm_artist or norm_artist in GENERIC_ARTISTS


def _format_duration_str(seconds: Optional[int]) -> str:
    if not seconds or seconds <= 0:
        return "--:--"
    m, s = divmod(int(seconds), 60)
    if m >= 60:
        h, m = divmod(m, 60)
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def _extract_genre_tokens(raw_genre: Optional[str]) -> List[Tuple[str, str]]:
    """Retourne une liste [(libelle_normalise, clef_normalisee_sans_accent)] sans appel réseau."""
    if not raw_genre:
        return []
    tokens: List[Tuple[str, str]] = []
    seen: Set[str] = set()
    for part in GENRE_SPLIT_RE.split(str(raw_genre)):
        cleaned = clean_genre_str(part)
        if not cleaned:
            continue
        mapped = _normalize_genre_name(cleaned) or cleaned
        key = normalize_text(mapped)
        if not key or key in seen:
            continue
        seen.add(key)
        tokens.append((mapped, key))
    return tokens


def _lookup_family(genre_key: str) -> Optional[str]:
    if not genre_key:
        return None
    for fam, members in GENRE_FAMILIES.items():
        if genre_key in members:
            return fam
    # Correspondance souple par mot-clé inclus (ex: "french indie rock" -> "rock")
    for fam, members in GENRE_FAMILIES.items():
        for m in members:
            if len(m) >= 4 and m in genre_key:
                return fam
    return None


def compute_genre_relation(seed_genre: Optional[str], cand_genre: Optional[str]) -> Tuple[str, str, str]:
    """
    Compare deux étiquettes de genre (hors-ligne).
    Retourne (relation, family_key, matched_label) avec relation dans :
    'exact' | 'family' | 'related' | 'unknown' | 'mismatch'.
    """
    seed_tokens = _extract_genre_tokens(seed_genre)
    cand_tokens = _extract_genre_tokens(cand_genre)

    if not seed_tokens:
        if not cand_tokens:
            return ("unknown", "", "")
        c_label, c_key = cand_tokens[0]
        return ("unknown", _lookup_family(c_key) or "", c_label)
    if not cand_tokens:
        return ("unknown", "", "")

    cand_keys = {k: lbl for lbl, k in cand_tokens}
    for s_lbl, s_key in seed_tokens:
        if s_key in cand_keys:
            return ("exact", _lookup_family(s_key) or "", cand_keys[s_key])

    seed_fams = [_lookup_family(k) for _, k in seed_tokens]
    seed_fam_set = {f for f in seed_fams if f}
    for c_lbl, c_key in cand_tokens:
        c_fam = _lookup_family(c_key)
        if c_fam and c_fam in seed_fam_set:
            return ("family", c_fam, c_lbl)

    for c_lbl, c_key in cand_tokens:
        c_fam = _lookup_family(c_key)
        if not c_fam:
            continue
        for s_fam in seed_fam_set:
            if c_fam in RELATED_FAMILIES.get(s_fam, set()):
                return ("related", c_fam, c_lbl)

    return ("mismatch", _lookup_family(cand_tokens[0][1]) or "", cand_tokens[0][0])


def _year_score(seed_year: Optional[int], cand_year: Optional[int], window: int) -> Tuple[float, Optional[int]]:
    if seed_year is None or cand_year is None:
        return (0.55, None)
    diff = abs(seed_year - cand_year)
    if diff == 0:
        return (1.0, 0)
    if diff <= max(2, window // 3):
        return (0.95 - (diff * 0.03), diff)
    if diff <= window:
        ratio = diff / float(max(1, window))
        return (max(0.25, 1.0 - ratio * 0.72), diff)
    # Décroissance douce au-delà de la fenêtre
    extra = diff - window
    return (max(0.05, 0.25 * math.exp(-extra / 12.0)), diff)


def _duration_score(
    seed_dur: Optional[int],
    cand_dur: Optional[int],
    profile_cfg: Dict[str, Any],
) -> Tuple[float, bool]:
    """Retourne (score [0..1], passes_strict_guard)."""
    if cand_dur is None or cand_dur <= 0:
        return (0.55, True)

    seed_is_studio = (seed_dur is None or seed_dur <= 0 or (STUDIO_MIN_DURATION_SEC <= seed_dur <= STUDIO_MAX_DURATION_SEC))
    if seed_is_studio:
        if cand_dur < STUDIO_MIN_DURATION_SEC or cand_dur > STUDIO_MAX_DURATION_SEC:
            return (0.05, False)

    if seed_dur and seed_dur > 0:
        ratio = cand_dur / float(seed_dur)
        r_min = profile_cfg["duration_ratio_min"]
        r_max = profile_cfg["duration_ratio_max"]
        passes_ratio = (r_min <= ratio <= r_max)
        dist = abs(math.log(max(0.1, ratio)))
        score = max(0.1, math.exp(-dist * 1.15))
        return (score, passes_ratio)

    return (0.75, True)


def _stats_score(
    entry: Optional[Dict[str, Any]],
    profile_id: str,
    now_ts: float,
) -> Tuple[float, str, int, Optional[int]]:
    """
    Exploite uniquement les champs réellement persistés par PlaybackStatsManager :
    `play_count` et `last_played` (timestamp Unix).
    Retourne (score [0..1], play_signal, play_count, days_since_last_play).
    """
    if not entry:
        play_count = 0
        days_since: Optional[int] = None
    else:
        try:
            play_count = max(0, int(entry.get("play_count") or 0))
        except (TypeError, ValueError):
            play_count = 0
        last_played = entry.get("last_played")
        days_since = None
        if last_played is not None and last_played != "":
            try:
                days_since = max(0, int((now_ts - float(last_played)) / 86400.0))
            except (TypeError, ValueError):
                days_since = None

    if profile_id == "rediscovery":
        if play_count == 0:
            return (1.0, "unplayed", 0, None)
        if days_since is not None and days_since >= 60:
            return (0.88, "long_ago", play_count, days_since)
        if play_count <= 2 and (days_since is None or days_since >= 14):
            return (0.68, "rare", play_count, days_since)
        if days_since is not None and days_since >= 21:
            return (0.50, "long_ago", play_count, days_since)
        return (0.12, "normal", play_count, days_since)

    # faithful / balanced : bonus modéré aux titres appréciés (sans favoriser un titre écouté il y a 10 min)
    if play_count >= 5 and (days_since is None or days_since >= 1):
        score = min(1.0, math.log1p(play_count) / math.log1p(12))
        return (score, "favorite", play_count, days_since)
    if play_count >= 2:
        score = min(0.85, 0.45 + 0.4 * (math.log1p(play_count) / math.log1p(10)))
        if days_since == 0:
            score *= 0.65
        return (score, "normal", play_count, days_since)
    if play_count == 0:
        return (0.45 if profile_id == "balanced" else 0.50, "unplayed", 0, None)
    return (0.42, "normal", play_count, days_since)


def _resolve_track_filepath(
    alb_path_str: str,
    filename: str,
    disc_dirs_cache: Dict[str, List[Path]],
    check_exists: bool,
) -> Optional[str]:
    if not alb_path_str or not filename:
        return None
    if not check_exists:
        return str(Path(alb_path_str) / filename)

    alb_p = Path(alb_path_str)
    direct = alb_p / filename
    if direct.is_file():
        return str(direct)

    # Multi-CD : sous-dossiers CD1, Disc 2, etc.
    disc_dirs = disc_dirs_cache.get(alb_path_str)
    if disc_dirs is None:
        disc_dirs = []
        try:
            if alb_p.is_dir():
                for child in alb_p.iterdir():
                    if child.is_dir() and DISC_SUBFOLDER_RE.match(child.name):
                        disc_dirs.append(child)
        except Exception:
            pass
        disc_dirs_cache[alb_path_str] = disc_dirs

    for d in disc_dirs:
        sub = d / filename
        if sub.is_file():
            return str(sub)
    return None


def _get_field(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _pick_primary_reason_code(
    profile_id: str,
    genre_rel: str,
    year_diff: Optional[int],
    play_signal: str,
    used_tier: int,
) -> str:
    if used_tier >= 3:
        return "fallback"
    if profile_id == "rediscovery":
        if play_signal == "unplayed":
            return "rediscovery_unplayed"
        if play_signal == "long_ago":
            return "rediscovery_long_ago"
        if play_signal == "rare":
            return "rediscovery_rare"
    if used_tier == 2 and genre_rel in ("mismatch", "unknown"):
        return "fallback"
    if genre_rel == "exact":
        return "genre_exact"
    if genre_rel == "family":
        return "genre_family"
    if genre_rel == "related":
        return "genre_related"
    if play_signal == "favorite":
        return "appreciated"
    if year_diff is not None and year_diff <= 5:
        return "era_close"
    return "fallback"


def _weighted_choice_top_k(
    scored_items: List[Tuple[float, Dict[str, Any]]],
    rng: random.Random,
    top_k: int = TOP_K_CANDIDATES,
) -> Dict[str, Any]:
    pool = scored_items[:top_k]
    if len(pool) == 1:
        return pool[0][1]
    weights = [max(0.05, s) ** 2 for s, _ in pool]
    return rng.choices([it for _, it in pool], weights=weights, k=1)[0]


def _normalize_seed_info(seed_track: Optional[dict], seed_path: str, candidates: List[Dict[str, Any]]) -> Dict[str, Any]:
    st = seed_track or {}
    raw_path = str(st.get("filepath") or st.get("path") or seed_path or "").strip()
    norm_p = _norm_path(raw_path)

    matched = None
    if norm_p:
        for c in candidates:
            if c["norm_path"] == norm_p:
                matched = c
                break

    title = str(st.get("title") or (matched["title"] if matched else "")).strip()
    artist = str(st.get("artist") or (matched["artist"] if matched else "")).strip()
    album = str(st.get("album") or st.get("album_title") or (matched["album"] if matched else "")).strip()
    album_path = str(st.get("album_path") or (matched["album_path"] if matched else "")).strip()
    genre = str(st.get("genre") or (matched["genre"] if matched else "")).strip()
    year = _parse_year(st.get("year")) or (matched["year"] if matched else None)
    dur = parse_duration_to_seconds(st.get("duration_seconds") or st.get("duration"))
    if (not dur or dur <= 0) and matched:
        dur = matched["duration_sec"]

    return {
        "norm_path": norm_p,
        "title": title,
        "artist": artist,
        "norm_artist": normalize_text(artist),
        "base_title": extract_base_title(title) or normalize_text(title),
        "album": album,
        "norm_album_path": _norm_path(album_path),
        "genre": genre,
        "year": year,
        "duration_sec": dur,
    }


def recommend_local_mix(
    seed_track: Optional[dict] = None,
    seed_path: str = "",
    profile: str = "balanced",
    count: int = 5,
    exclude_ids: Optional[Sequence[str]] = None,
    recent_artists: Optional[Sequence[str]] = None,
    allow_same_album: bool = False,
    same_decade_only: bool = False,
    artist_window: int = 5,
    rng: Optional[random.Random] = None,
    rng_seed: Optional[int] = None,
    albums: Optional[Sequence[Any]] = None,
    stats_cache: Optional[Dict[str, Dict[str, Any]]] = None,
    now_ts: Optional[float] = None,
    check_files_exist: bool = True,
) -> Dict[str, Any]:
    """
    Génère un lot ordonné de recommandations audio locales 100 % hors-ligne.
    """
    profile_id = str(profile or "balanced").strip().lower()
    if profile_id not in MIX_PROFILES:
        profile_id = "balanced"
    profile_cfg = MIX_PROFILES[profile_id]
    weights = profile_cfg["weights"]

    try:
        target_count = max(1, min(25, int(count or 5)))
    except (TypeError, ValueError):
        target_count = 5
    try:
        window = max(0, min(15, int(artist_window if artist_window is not None else 5)))
    except (TypeError, ValueError):
        window = 5
    effective_now = float(now_ts if now_ts is not None else time.time())
    effective_rng = rng if rng is not None else random.Random(rng_seed)

    # 1. Source d'albums & statistiques
    if albums is None:
        all_albums = library_indexer.get_all_albums()
        # Si certains albums ont des fichiers mais aucune piste indexée en mémoire, indexer à la volée
        if any(getattr(a, "track_count", 0) > 0 and not getattr(a, "tracks", None) for a in all_albums):
            try:
                library_indexer.ensure_tracks_indexed(force=False)
                all_albums = library_indexer.get_all_albums()
            except Exception as exc:
                logger.warning(f"[LocalMix] Indexation à la volée ignorée : {exc}")
    else:
        all_albums = list(albums)

    if stats_cache is None:
        effective_stats = getattr(playback_stats, "_cache", {}) or {}
    else:
        effective_stats = stats_cache

    # Normalisation index stats (au cas où un dict de test utilise des chemins non résolus)
    norm_stats: Dict[str, Dict[str, Any]] = {}
    for k, v in effective_stats.items():
        if isinstance(v, dict):
            norm_stats[_norm_path(v.get("path") or k)] = v

    # 2. Collecte plate de tous les candidats audio locaux valides (dédoublonnés par chemin)
    disc_dirs_cache: Dict[str, List[Path]] = {}
    seen_cand_paths: Set[str] = set()
    candidates: List[Dict[str, Any]] = []

    for alb in all_albums:
        alb_path_str = str(_get_field(alb, "path", "") or "").strip()
        if not alb_path_str:
            continue
        low_alb_path = alb_path_str.replace("\\", "/").lower()
        if any(marker.replace("\\", "/") in low_alb_path for marker in EXCLUDED_FOLDER_MARKERS):
            continue

        alb_artist = str(_get_field(alb, "artist", "") or "").strip()
        alb_title = str(_get_field(alb, "album", "") or _get_field(alb, "title", "") or "").strip()
        alb_genre = str(_get_field(alb, "genre", "") or "").strip()
        alb_year = _parse_year(_get_field(alb, "year"))
        alb_cover_file = _get_field(alb, "cover_file")
        alb_mtime = _get_field(alb, "mtime")
        cover_url = _build_cover_url(alb_path_str, alb_cover_file, alb_mtime)
        raw_tracks = _get_field(alb, "tracks", []) or []

        for trk in raw_tracks:
            filename = str(_get_field(trk, "filename", "") or "").strip()
            explicit_fp = str(_get_field(trk, "filepath", "") or _get_field(trk, "path", "") or "").strip()
            if explicit_fp:
                ext = Path(explicit_fp).suffix.lower()
                if ext not in LOCAL_MIX_AUDIO_EXTS:
                    continue
                if check_files_exist and not Path(explicit_fp).is_file():
                    continue
                resolved_fp = explicit_fp
            else:
                if not filename:
                    continue
                ext = Path(filename).suffix.lower()
                if ext not in LOCAL_MIX_AUDIO_EXTS:
                    continue
                resolved_fp = _resolve_track_filepath(alb_path_str, filename, disc_dirs_cache, check_files_exist)
                if not resolved_fp:
                    continue

            low_fp = resolved_fp.replace("\\", "/").lower()
            if any(marker.replace("\\", "/") in low_fp for marker in EXCLUDED_FOLDER_MARKERS):
                continue

            norm_fp = _norm_path(resolved_fp)
            if not norm_fp or norm_fp in seen_cand_paths:
                continue
            seen_cand_paths.add(norm_fp)
            t_title = str(_get_field(trk, "title", "") or Path(resolved_fp).stem).strip()
            t_artist = str(_get_field(trk, "artist", "") or alb_artist or "Artiste inconnu").strip()
            t_genre = str(_get_field(trk, "genre", "") or alb_genre).strip()
            t_year = _parse_year(_get_field(trk, "year")) or alb_year
            dur_sec = _get_field(trk, "duration_sec")
            if dur_sec is None:
                dur_sec = parse_duration_to_seconds(_get_field(trk, "duration_seconds") or _get_field(trk, "duration"))
            dur_str = str(_get_field(trk, "duration_str", "") or _get_field(trk, "duration", "") or "").strip()
            if not dur_str and dur_sec:
                dur_str = _format_duration_str(dur_sec)
            bitrate = _get_field(trk, "bitrate_kbps") or _get_field(trk, "bitrate") or 0

            norm_art = normalize_text(t_artist)
            base_tit = str(_get_field(trk, "base_title", "") or extract_base_title(t_title) or normalize_text(t_title))

            candidates.append({
                "path": resolved_fp,
                "norm_path": norm_fp,
                "title": t_title,
                "artist": t_artist,
                "norm_artist": norm_art,
                "base_title": base_tit,
                "album": alb_title,
                "album_path": alb_path_str,
                "norm_album_path": _norm_path(alb_path_str),
                "genre": t_genre,
                "year": t_year,
                "duration_sec": int(dur_sec) if dur_sec else None,
                "duration": dur_str or "--:--",
                "format": ext.lstrip(".").upper() or "M4A",
                "bitrate": int(bitrate) if isinstance(bitrate, (int, float)) else 0,
                "cover_url": cover_url,
                "stream_url": f"/api/audio/stream-local?path={urllib.parse.quote(resolved_fp)}",
                "stats": norm_stats.get(norm_fp),
            })

    # 3. Normalisation de la graine, exclusions et fenêtre d'artistes récents
    seed = _normalize_seed_info(seed_track, seed_path, candidates)
    excluded_paths: Set[str] = set()
    for raw_ex in (exclude_ids or []):
        np = _norm_path(raw_ex)
        if np:
            excluded_paths.add(np)
    if seed["norm_path"]:
        excluded_paths.add(seed["norm_path"])

    seen_signatures: Set[Tuple[str, str]] = set()
    if seed["base_title"]:
        seed_sig_art = "" if _is_generic_artist(seed["norm_artist"]) else seed["norm_artist"]
        seen_signatures.add((seed_sig_art, seed["base_title"]))

    recent_norm_artists: List[str] = []
    for raw_art in (recent_artists or []):
        na = normalize_text(str(raw_art or ""))
        if na and not _is_generic_artist(na):
            recent_norm_artists.append(na)
    if seed["norm_artist"] and not _is_generic_artist(seed["norm_artist"]):
        if not recent_norm_artists or recent_norm_artists[-1] != seed["norm_artist"]:
            recent_norm_artists.append(seed["norm_artist"])

    seed_has_genre = bool(_extract_genre_tokens(seed["genre"]))
    seed_decade = (seed["year"] // 10) if seed["year"] is not None else None
    year_window = profile_cfg["year_window"]

    # 4. Sélection progressive avec 4 paliers de repli (jamais bloquant / jamais infini)
    selected: List[Dict[str, Any]] = []
    max_tier_used = 0
    exhausted = False

    # Pré-calcul des attributs invariants par candidat pour la graine active
    enriched: List[Dict[str, Any]] = []
    for c in candidates:
        genre_rel, fam_key, matched_lbl = compute_genre_relation(seed["genre"], c["genre"])
        y_score, y_diff = _year_score(seed["year"], c["year"], year_window)
        d_score, d_strict_ok = _duration_score(seed["duration_sec"], c["duration_sec"], profile_cfg)
        s_score, play_signal, play_count, days_since = _stats_score(c["stats"], profile_id, effective_now)
        is_same_album = bool(seed["norm_album_path"] and c["norm_album_path"] == seed["norm_album_path"])

        if genre_rel == "exact":
            g_score = 1.0
        elif genre_rel == "family":
            g_score = 0.74 if profile_id == "balanced" else (0.82 if profile_id == "rediscovery" else 0.30)
        elif genre_rel == "related":
            g_score = 0.48 if profile_id == "rediscovery" else (0.40 if profile_id == "balanced" else 0.15)
        elif genre_rel == "unknown":
            g_score = 0.45 if not seed_has_genre else 0.22
        else:
            g_score = 0.05

        enriched.append({
            "cand": c,
            "genre_rel": genre_rel,
            "family": fam_key,
            "matched_genre": matched_lbl or c["genre"],
            "g_score": g_score,
            "y_score": y_score,
            "y_diff": y_diff,
            "d_score": d_score,
            "d_strict_ok": d_strict_ok,
            "s_score": s_score,
            "play_signal": play_signal,
            "play_count": play_count,
            "days_since": days_since,
            "is_same_album": is_same_album,
        })

    for _ in range(target_count):
        recent_slice = recent_norm_artists[-window:] if window > 0 else []
        recent_artist_set = set(recent_slice)

        chosen_entry: Optional[Dict[str, Any]] = None
        chosen_score = 0.0
        chosen_tier = 0

        for tier in (0, 1, 2, 3):
            scored_tier: List[Tuple[float, Dict[str, Any]]] = []
            for e in enriched:
                c = e["cand"]
                if c["norm_path"] in excluded_paths:
                    continue
                sig_art = "" if _is_generic_artist(c["norm_artist"]) else c["norm_artist"]
                sig = (sig_art, c["base_title"])
                if c["base_title"] and sig in seen_signatures:
                    continue

                # Même album interdit aux paliers 0..2 sauf si autorisé explicitement
                if not allow_same_album and tier < 3 and e["is_same_album"]:
                    continue

                # Plafond artiste aux paliers 0..2 (max 1 occurrence sur la fenêtre des `window` derniers)
                if tier < 3 and window > 0 and not _is_generic_artist(c["norm_artist"]):
                    if c["norm_artist"] in recent_artist_set:
                        continue

                # Contrainte décennie (paliers 0..1)
                if same_decade_only and tier < 2 and seed_decade is not None:
                    if c["year"] is None or (c["year"] // 10) != seed_decade:
                        continue

                # Contrainte stricte de durée (palier 0 uniquement)
                if tier == 0 and not e["d_strict_ok"]:
                    continue

                # Contrainte de genre selon profil & palier
                if tier <= 1 and seed_has_genre:
                    if profile_id == "faithful":
                        if e["genre_rel"] != "exact":
                            continue
                    elif profile_id == "balanced":
                        if e["genre_rel"] not in ("exact", "family"):
                            continue
                    else:  # rediscovery
                        if e["genre_rel"] not in ("exact", "family", "related"):
                            continue

                # Contrainte de fenêtre d'année (palier 0 uniquement)
                if tier == 0 and seed["year"] is not None and c["year"] is not None:
                    if profile_id == "faithful" and e["y_diff"] is not None and e["y_diff"] > year_window:
                        continue
                    if profile_id == "balanced" and e["y_diff"] is not None and e["y_diff"] > year_window + 5:
                        continue

                # Score de variété artiste (bonus si artiste absent de la fenêtre)
                v_score = 1.0 if (not c["norm_artist"] or c["norm_artist"] not in recent_artist_set) else 0.15
                if e["is_same_album"]:
                    v_score *= 0.35

                total_score = (
                    weights["genre"] * e["g_score"]
                    + weights["year"] * e["y_score"]
                    + weights["duration"] * e["d_score"]
                    + weights["variety"] * v_score
                    + weights["stats"] * e["s_score"]
                )
                scored_tier.append((total_score, e))

            if scored_tier:
                scored_tier.sort(key=lambda item: item[0], reverse=True)
                chosen_entry = _weighted_choice_top_k(scored_tier, effective_rng, TOP_K_CANDIDATES)
                # Retrouver le score du candidat tiré
                for sc, item in scored_tier[:TOP_K_CANDIDATES]:
                    if item is chosen_entry:
                        chosen_score = sc
                        break
                chosen_tier = tier
                break

        if chosen_entry is None:
            exhausted = True
            break

        c = chosen_entry["cand"]
        excluded_paths.add(c["norm_path"])
        if c["base_title"]:
            sig_art = "" if _is_generic_artist(c["norm_artist"]) else c["norm_artist"]
            seen_signatures.add((sig_art, c["base_title"]))
        if c["norm_artist"] and not _is_generic_artist(c["norm_artist"]):
            recent_norm_artists.append(c["norm_artist"])

        if chosen_tier > max_tier_used:
            max_tier_used = chosen_tier

        reason_code = _pick_primary_reason_code(
            profile_id,
            chosen_entry["genre_rel"],
            chosen_entry["y_diff"],
            chosen_entry["play_signal"],
            chosen_tier,
        )
        reason = {
            "code": reason_code,
            "genre_match": chosen_entry["genre_rel"],
            "genre": chosen_entry["matched_genre"] or "",
            "family": chosen_entry["family"] or "",
            "year": c["year"],
            "year_diff": chosen_entry["y_diff"],
            "play_signal": chosen_entry["play_signal"],
            "play_count": chosen_entry["play_count"],
            "days_since_last_play": chosen_entry["days_since"],
            "fallback_tier": chosen_tier,
            "score": round(chosen_score, 1),
        }

        selected.append({
            "id": f"mix:{c['norm_path']}",
            "type": "audio",
            "title": c["title"],
            "artist": c["artist"],
            "album": c["album"],
            "album_path": c["album_path"],
            "genre": c["genre"],
            "year": str(c["year"]) if c["year"] is not None else "",
            "duration": c["duration"],
            "duration_seconds": c["duration_sec"] or 0,
            "format": c["format"],
            "bitrate": c["bitrate"],
            "path": c["path"],
            "filepath": c["path"],
            "cover_url": c["cover_url"],
            "stream_url": c["stream_url"],
            "autoMix": True,
            "autoMixReason": reason,
            "reason": reason,
        })

    return {
        "success": True,
        "profile": profile_id,
        "tracks": selected,
        "count": len(selected),
        "exhausted": exhausted,
        "max_fallback_tier": max_tier_used,
        "total_candidates_scanned": len(candidates),
    }
