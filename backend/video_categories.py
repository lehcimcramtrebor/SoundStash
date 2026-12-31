"""Classification centralisée des catégories vidéo SoundStash (clip / concert / spectacle).

Ordre de priorité strict :
1. Surcharge manuelle explicite (paramètre manual_type ou fichiers .type / .album_type).
2. Sous-dossier parent physique explicite (Concerts prioritaire sur les mots-clés du nom).
3. Mots-clés dans le nom / titre (Spectacles puis Concerts).
4. Repli par durée (conserve 'concert' par défaut sur les vidéos longues sans indice spectacle).
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Iterable, Optional

VALID_VIDEO_TYPES = frozenset({"clip", "concert", "spectacle"})
VALID_MEDIA_CATEGORIES = frozenset(
    {"album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"}
)

CONCERT_SUBFOLDER_NAMES = frozenset({"concerts", "concert", "live", "lives"})
SPECTACLE_SUBFOLDER_NAMES = frozenset(
    {"spectacles", "spectacle", "stand-up", "standup", "humour", "theatre", "théâtre"}
)

SPECTACLE_KEYWORDS_RE = re.compile(
    r"\b(one[- ]man[- ]show|one[- ]woman[- ]show|stand[- ]?up|spectacle|humour|sketch|th[ée][âa]tre|gala)\b",
    re.IGNORECASE,
)

CONCERT_KEYWORDS_RE = re.compile(
    r"\b(concert|live|tour|festival|show|session|recital|acoustique|unplugged|en\s+public|in\s+concert|full\s+concert|concert\s+complet|live\s+at|live\s+in|live\s+tour|festival\s+live|en\s+concert)\b",
    re.IGNORECASE,
)

INDEX_CONCERT_KEYWORDS_RE = re.compile(
    r"\b(concert|full\s+concert|concert\s+complet|festival|tour|recital|unplugged)\b",
    re.IGNORECASE,
)


def normalize_manual_video_type(raw: Optional[str]) -> Optional[str]:
    """Normalise un marqueur manuel vers 'clip' | 'concert' | 'spectacle' (ou None)."""
    if not raw:
        return None
    val = str(raw).strip().lower()
    if val in ("clip", "video"):
        return "clip"
    if val == "concert":
        return "concert"
    if val == "spectacle":
        return "spectacle"
    return None


def read_manual_video_type(path: Optional[Path]) -> Optional[str]:
    """Lit les fichiers marqueurs manuels (.type / .album_type) pour une vidéo ou son dossier."""
    if path is None:
        return None
    candidates: list[Path] = []
    if path.is_file() or path.suffix:
        candidates.extend(
            [
                path.with_suffix(".type"),
                path.parent / (path.name + ".type"),
                path.parent / ".album_type",
            ]
        )
    else:
        candidates.append(path / ".album_type")

    for cand in candidates:
        try:
            if cand.exists() and cand.is_file():
                norm = normalize_manual_video_type(cand.read_text(encoding="utf-8"))
                if norm:
                    return norm
        except Exception:
            continue
    return None


def parse_duration_seconds(dur: Any) -> float:
    """Convertit une durée numérique ou chaîne ('MM:SS' / 'H:MM:SS') en secondes."""
    if isinstance(dur, (int, float)):
        return max(0.0, float(dur))
    if isinstance(dur, str) and dur.strip():
        parts = [int(p) for p in dur.strip().split(":") if p.isdigit()]
        if len(parts) == 3:
            return float(parts[0] * 3600 + parts[1] * 60 + parts[2])
        if len(parts) == 2:
            return float(parts[0] * 60 + parts[1])
        if len(parts) == 1:
            return float(parts[0])
    return 0.0


def classify_video_category(
    *,
    path: Optional[Path] = None,
    parent_parts: Optional[Iterable[str]] = None,
    text: str = "",
    duration_sec: float = 0.0,
    manual_type: Optional[str] = None,
    mode: str = "index",
) -> str:
    """Classifie une vidéo en 'clip', 'concert' ou 'spectacle' selon l'ordre de priorité strict."""
    # 1. Surcharge manuelle explicite
    eff_manual = normalize_manual_video_type(manual_type)
    if eff_manual is None and path is not None:
        eff_manual = read_manual_video_type(path)
    if eff_manual is not None:
        return eff_manual

    # 2. Sous-dossier parent physique explicite (Concerts prioritaire sur les mots-clés du nom)
    parts_iter: Iterable[str]
    if parent_parts is not None:
        parts_iter = parent_parts
    elif path is not None:
        parts_iter = path.parent.parts if (path.is_file() or path.suffix) else path.parts
    else:
        parts_iter = ()

    lowered_parts = [str(p).strip().lower() for p in parts_iter if str(p).strip()]
    if any(p in CONCERT_SUBFOLDER_NAMES for p in lowered_parts):
        return "concert"
    if any(p in SPECTACLE_SUBFOLDER_NAMES for p in lowered_parts):
        return "spectacle"

    # 3. Mots-clés dans le nom / titre (Spectacles d'abord, puis Concerts)
    search_text = (text or "").strip()
    if not search_text and path is not None:
        search_text = path.stem

    if search_text and "[concert]" in search_text.lower():
        return "concert"
    if search_text and "[spectacle]" in search_text.lower():
        return "spectacle"

    if search_text and SPECTACLE_KEYWORDS_RE.search(search_text):
        return "spectacle"

    concert_re = INDEX_CONCERT_KEYWORDS_RE if mode == "index" else CONCERT_KEYWORDS_RE
    has_concert_kw = bool(search_text and concert_re.search(search_text))
    if has_concert_kw:
        return "concert"

    # 4. Repli par durée (conserve 'concert' par défaut sur les vidéos longues)
    dur = max(0.0, float(duration_sec or 0.0))
    if mode == "index":
        if dur >= 1500.0 or (dur >= 900.0 and has_concert_kw):
            return "concert"
    else:
        if dur >= 600.0:
            return "concert"

    return "clip"


def video_subfolder_for_category(category: str) -> Optional[str]:
    """Retourne le sous-dossier physique dédié sous <Artiste>/ ('Concerts', 'Spectacles' ou None)."""
    cat = normalize_manual_video_type(category) or "clip"
    if cat == "concert":
        return "Concerts"
    if cat == "spectacle":
        return "Spectacles"
    return None


def video_album_tag_for_category(category: str) -> str:
    """Retourne le tag album sobre écrit par tag_video_file selon la catégorie vidéo."""
    cat = normalize_manual_video_type(category) or "clip"
    if cat == "concert":
        return "Concerts"
    if cat == "spectacle":
        return "Spectacles"
    return "Clips Vidéos"
