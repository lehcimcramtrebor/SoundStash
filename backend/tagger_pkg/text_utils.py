"""Normalisation de texte : artistes, titres, noms de dossiers, classification d'albums, échappement Lucene."""
import re
from pathlib import Path
from typing import Optional, Tuple


def escape_lucene_phrase(value: str) -> str:
    """Échappe les guillemets et antislashs dans une chaîne destinée à être placée entre guillemets dans Lucene."""
    if not value:
        return ""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def escape_lucene_query(value: str) -> str:
    """Échappe les opérateurs et caractères réservés Lucene pour une clause non guillemetée."""
    if not value:
        return ""
    return re.sub(r'([+\-!(){}\[\]^"~*?:\\/]|&&|\|\|)', r'\\\1', value)


def is_empty_or_na(val: Optional[str]) -> bool:
    """Vérifie si une chaîne de métadonnées est vide ou équivalente à 'NA'."""
    if not val:
        return True
    v = str(val).strip().upper()
    return v in {
        "NA", "N/A", "NONE", "UNKNOWN", "UNKNOWN ARTIST", "UNKNOWN ALBUM",
        "INCONNU", "ARTISTE INCONNU", "ALBUM INCONNU", "UNDEFINED", "NULL"
    }


def is_generic_or_empty_genre(genre: Optional[str]) -> bool:
    """Vérifie si un tag de genre est vide, invalide ou un placeholder générique tel que 'Music'."""
    if not genre:
        return True
    if is_empty_or_na(genre):
        return True
    g = str(genre).strip().lower()
    return g in {
        "music", "musique", "sound", "audio", "other", "autre",
        "inconnu", "unknown", "non classé", "non classe", "genre", "undefined"
    }


def is_playlist_url(url: str) -> bool:
    """Détermine si une URL correspond à une playlist (et non à un album officiel studio OLAK/MPREb_)."""
    if not url:
        return False
    u = url.upper()
    if "OLAK" in u or "MPREB_" in u:
        return False
    m = re.search(r"[?&]list=([^&]+)", url, re.IGNORECASE)
    if m:
        list_id = m.group(1).upper()
        if list_id.startswith("OLAK"):
            return False
        # Si c'est une lecture individuelle (watch?v=) accompagnée d'une radio auto-générée (list=RD... ou list=UL...),
        # l'utilisateur écoute un morceau unique et le lecteur enchaîne : ce n'est PAS une playlist voulue.
        if ("WATCH?V=" in u or "WATCH/" in u) and (list_id.startswith("RD") or list_id.startswith("UL")):
            return False
        return True


def classify_album_type(
    title: str = "",
    path: str = "",
    track_count: int = 0,
    is_concert: bool = False,
    is_spectacle: bool = False,
    is_playlist: bool = False,
    is_video: bool = False
) -> str:
    """
    Détermine de manière robuste et déterministe le type d'un album ou regroupement :
    - 'album' (Album Studio officiel)
    - 'single' (Single / EP, 1 à 3 pistes ou tag explicite [Single])
    - 'rip' (Rips Audio vidéo, conteneur Singles & Rips)
    - 'video' (Clips et Vidéos musicales autonomes)
    - 'playlist' (Playlist)
    - 'concert' (Concert & Live)
    - 'spectacle' (Spectacle, humour, stand-up, théâtre, gala)
    """
    # 1. Choix manuel forcé enregistré dans le fichier ou le dossier
    if path:
        try:
            p_obj = Path(path)
            if p_obj.is_file():
                type_file_single = p_obj.with_suffix(".type")
                if type_file_single.exists():
                    forced = type_file_single.read_text(encoding="utf-8").strip().lower()
                    if forced in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
                        return "video" if forced == "clip" else forced
                p_dir = p_obj.parent
            else:
                p_dir = p_obj
            type_file = p_dir / ".album_type"
            if type_file.exists():
                forced = type_file.read_text(encoding="utf-8").strip().lower()
                if forced in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
                    return "video" if forced == "clip" else forced
        except Exception:
            pass

    if is_spectacle:
        return "spectacle"

    if is_concert:
        return "concert"

    t = (title or "").lower()
    p = (path or "").lower()

    # 2. Playlists
    if is_playlist or "[playlist]" in t or "[playlist]" in p or "playlist" in t:
        return "playlist"

    # 3. Clips & Vidéos musicales
    if is_video or "[vidéo]" in p or "[video]" in p or "[clip]" in p or "[vidéo]" in t or "[video]" in t or "[clip]" in t:
        return "video"

    # 4. Rips audio
    if (
        "singles & rips" in t
        or "singles & rips" in p
        or "singles et rips" in t
        or "singles et rips" in p
        or "[rip]" in t
        or "[audio rip]" in t
        or "extrait vidéo" in t
        or "extrait video" in t
    ):
        return "rip"

    # 5. Bouclier absolu : un album avec plus de 3 titres ne peut JAMAIS être un single
    # (ex: "Singles Collection", "The Singles", compilations de singles)
    if track_count > 3:
        return "album"

    # 6. Tag explicite entre crochets [Single] ou [single]
    if "[single]" in t or "[single]" in p:
        return "single"

    # 7. Format court naturel (1 à 3 pistes)
    if 0 < track_count <= 3:
        return "single"

    return "album"


# Expressions régulières pour nettoyer les titres pollués YouTube
NOISE_PATTERNS = [
    r"\s*[\(\[](?:(?:official\s+)?(?:(?:hd|4k|hq|uhd)\s+)?(?:music\s+video|video|audio|lyric\s+video|visualizer|mv|track|clip|vid[ée]o)(?:[,\s]+(?:remaster(?:ed)?|hd|4k|hq|\d+p))*)[)\]]",
    r"\s*[\(\[](?:clip(?:\s+officiel)?|vid[ée]o(?:\s+officielle)?|audio(?:\s+officiel)?)(?:[,\s]+(?:remaster(?:ed)?|hd|4k|hq|\d+p))*[)\]]",
    r"\s*[\(\[](?:(?:4k|1080p|720p|hd|hdr|uhd|hq|full\s*hd)[\s,]+)?(?:paroles|lyrics|visualizer|remaster(?:ed)?(?:\s+\d{4})?)(?:[,\s]+(?:60fps|\d+fps|hdr))*[)\]]",
    r"\s*[\(\[](?:(?:4k|1080p|720p|hd|hdr|uhd|hq|full\s*hd)(?:[,\s]+(?:60fps|\d+fps|hdr))*|\d+fps)[)\]]",
    r"\s*[\(\[](?:(?:official\s+)?live\s+(?:video|clip|session|stream)|video\s+live)[)\]]",
    r"\s*[\(\[](?:high\s+quality|hq)[\)\]]",
    r"\s*[\(\[](?:ft\.|feat\.)\s*(?:\[[^\]]*\]|\([^\)]*\)|[^)\]])*[)\]]",
    r"\s*[\(\[](?:avec)\s*(?:\[[^\]]*\]|\([^\)]*\)|[^)\]])*[)\]]",
    r"\s*[\(\[](?:officiel|official)[\)\]]",
    r"^\s*-\s*",
    r"\s*-\s*$",
    r"\s{2,}"
]


def clean_artist_name(artist: Optional[str]) -> str:
    """
    Nettoie un nom d'artiste en éliminant les suffixes auto-générés par YouTube
    tels que ' - Topic', ' - Thème', ' - Theme', ' (Topic)' ainsi que les mentions
    parasites de chaînes officielles telles que ' [Officiel]', ' (Officiel)', ' Officiel',
    ' [Official]', ' - Official', ' VEVO', etc.
    Ex: 'Les Ogres de Barback [Officiel]' -> 'Les Ogres de Barback'
        'Renaud - Thème' -> 'Renaud'
    """
    if not artist:
        return ""
    s = str(artist).strip()
    cleaned = re.sub(
        r"\s*(?:[\-–—:\/]\s*|[\(\[])\s*(?:topic|th[eè]me|theme|officiel|official|clip\s+officiel|cha[iî]ne\s+officielle|official\s+channel)\s*[\)\]]?\s*$",
        "",
        s,
        flags=re.IGNORECASE
    ).strip()
    cleaned = re.sub(
        r"\s+(?:officiel|official|topic|th[eè]me|theme)\s*$",
        "",
        cleaned,
        flags=re.IGNORECASE
    ).strip()
    cleaned = re.sub(r"\s+vevo\s*$", "", cleaned, flags=re.IGNORECASE).strip()
    if cleaned.lower().endswith("vevo") and len(cleaned) > 5 and not cleaned.lower().startswith("vevo"):
        cleaned = cleaned[:-4].strip()
    return cleaned if cleaned else s


def extract_artist_and_title(raw_title: str, existing_artist: str = "", uploader: str = "") -> tuple[str, str]:
    """
    Extrait et nettoie l'artiste et le titre depuis le nom brut d'une vidéo YouTube.
    Ex: 'Renaud - Toujours debout (Clip officiel)' -> ('Renaud', 'Toujours debout')
    """
    cleaned_raw = raw_title.strip()
    # Enlever un éventuel numéro de piste initial '01 - ' ou '01 ' (ne pas écraser les titres commençant par un nombre comme '500 connards' ou '1984')
    m_num = re.match(r"^(?:0[1-9]|[1-9]\d?)\s*[-_.]\s*(.+)$|^(?:0[1-9])\s+(?![0-9])(.+)$", cleaned_raw)
    if m_num:
        cleaned_raw = (m_num.group(1) or m_num.group(2)).strip()

    # Nettoyer les parasites YouTube du titre
    cleaned_title = clean_track_title(cleaned_raw, preserve_feat=True)

    # Assainir systématiquement existing_artist et uploader de tout suffixe Topic/Thème/Officiel
    clean_exist = clean_artist_name(existing_artist)
    clean_up = clean_artist_name(uploader)

    # Rechercher un séparateur Artiste - Titre (ou –, —, :)
    sep_match = re.match(r"^(.+?)\s+[\-–—:]\s+(.+)$", cleaned_title)
    if sep_match:
        cand_artist = clean_artist_name(sep_match.group(1).strip())
        cand_title = sep_match.group(2).strip()
        if cand_artist and cand_title:
            is_uploader_only = bool(clean_exist and clean_up and clean_exist.lower() == clean_up.lower())
            if is_empty_or_na(clean_exist) or is_uploader_only or clean_exist.lower() in cand_artist.lower() or cand_artist.lower() in clean_exist.lower():
                artist = cand_artist if (is_empty_or_na(clean_exist) or is_uploader_only) else clean_exist
                return clean_artist_name(artist), clean_track_title(cand_title, preserve_feat=True)

    artist = clean_exist if not is_empty_or_na(clean_exist) else ""
    if not artist and clean_up and not is_empty_or_na(clean_up):
        artist = clean_up

    if not artist:
        artist = "Artiste inconnu"

    return clean_artist_name(artist), cleaned_title


def clean_track_title(title: str, preserve_feat: bool = True) -> str:
    """Nettoie le titre d'une piste de toutes les mentions parasites typiques de YouTube."""
    cleaned = title.strip()
    
    fm = re.search(r"[\(\[](?:ft\.|feat\.)\s*((?:\[[^\]]*\]|\([^\)]*\)|[^)\]])+)[)\]]", cleaned, re.IGNORECASE)
    am = re.search(r"[\(\[](?:avec)\s+((?:\[[^\]]*\]|\([^\)]*\)|[^)\]])+)[)\]]", cleaned, re.IGNORECASE)
    feat_artist = fm.group(1).strip() if fm else (am.group(1).strip() if am else "")

    if feat_artist:
        clean_cand = re.sub(r"[\[\(\]\)\-_]", "", feat_artist).strip().lower()
        if clean_cand in {"officiel", "official", "topic", "thème", "theme", "clip", "video", "vidéo", "audio", "vevo"}:
            feat_artist = ""

    feat_str = f" (feat. {feat_artist})" if feat_artist and preserve_feat else ""

    for pattern in NOISE_PATTERNS:
        cleaned = re.sub(pattern, "", cleaned, flags=re.IGNORECASE)
    
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    cleaned = re.sub(r"^[\s\-–—]+|[\s\-–—]+$", "", cleaned).strip()

    if feat_str and feat_str.lower() not in cleaned.lower():
        cleaned += feat_str
        
    return cleaned


# Alias pour compatibilité
clean_title = clean_track_title


def parse_track_filename(filename: str) -> tuple[Optional[int], str]:
    """Tente d'extraire le numéro de piste et le titre depuis le nom de fichier."""
    stem = Path(filename).stem
    match = re.match(r"^(\d{1,3})[\s\.\-_]+(.+)$", stem)
    if match:
        try:
            return int(match.group(1)), match.group(2).strip()
        except ValueError:
            pass
    return None, stem


def sanitize_folder_name(name: str) -> str:
    """Remplace les caractères interdits pour les dossiers Windows."""
    sanitized = re.sub(r'[\\/*?:"<>|]', "_", name).strip().rstrip('.')
    _WINDOWS_RESERVED = {'CON', 'PRN', 'AUX', 'NUL'} | {f'COM{i}' for i in range(1,10)} | {f'LPT{i}' for i in range(1,10)}
    if sanitized.upper() in _WINDOWS_RESERVED:
        sanitized = f"_{sanitized}"
    return sanitized if sanitized else "Inconnu"


# Séparateurs de collaboration dans un nom d'artiste d'album.
# On n'utilise que feat./ft./featuring/avec/with car & et , peuvent faire
# partie du nom officiel d'un groupe (Simon & Garfunkel, Earth Wind & Fire…).
# Le pattern exige un espace AVANT le mot-clé pour éviter les faux positifs
# dans des syllabes (ex : « Daft » contient « ft »).
_FEAT_PATTERN = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring|avec|with)\s+\S.+$",
    flags=re.IGNORECASE
)

# Mots-clés indiquant qu'un album est une compilation multi-artistes
_COMPILATION_KEYWORDS = re.compile(
    r"\b(?:compilation|greatest\s+hits?|best\s+of|anthologie|collection|"
    r"les?\s+plus\s+belles?|les?\s+meilleur|100\s+|vol(?:ume)?\.?\s*\d|"
    r"playlist|mix)\b",
    flags=re.IGNORECASE
)

# Mots-clés de nettoyage pour bandes originales et compilations (OST / Soundtracks)
_SOUNDTRACK_NOISE_PATTERN = re.compile(
    r'\b(original\s+motion\s+picture\s+soundtrack|music\s+from\s+the\s+motion\s+picture|original\s+soundtrack|bande\s+originale\s+du\s+film|bande\s+originale|motion\s+picture\s+soundtrack|original\s+score|soundtrack|b\.o\.?|ost|score)\b',
    re.IGNORECASE
)


def extract_core_album_title(album: str) -> Tuple[str, bool]:
    """
    Extrait le titre fondamental d'un album en nettoyant les mentions de BO / OST.
    Ex: 'Original Motion Picture Soundtrack OVER THE TOP' -> ('OVER THE TOP', True)
    """
    if not album:
        return "", False
    is_ost = bool(_SOUNDTRACK_NOISE_PATTERN.search(album))
    cleaned = _SOUNDTRACK_NOISE_PATTERN.sub("", album)
    cleaned = re.sub(r'[\(\)\[\]\:\-_]+', ' ', cleaned).strip()
    cleaned = re.sub(r'\s+', ' ', cleaned)
    return cleaned, is_ost


def strip_feat_from_artist(artist: str) -> str:
    """
    Retire toute mention de collaboration (feat., ft., &, avec...) du nom d'artiste
    d'ALBUM pour ne conserver que l'artiste principal.
    Exemple : 'Renaud feat. Axelle Red' -> 'Renaud'
              'Stromae & Lorde'          -> 'Stromae'
    NE PAS utiliser sur le tag 'artist' d'une piste individuelle.
    """
    if not artist:
        return artist
    cleaned = _FEAT_PATTERN.sub("", artist).strip()
    # Sécurité : si le nettoyage a tout effacé, retourner l'original
    return cleaned if cleaned else artist


def extract_4digit_year(val: str) -> str:
    """Extrait strictement une année valide sur 4 chiffres (YYYY) entre 1900 et 2099."""
    if not val:
        return ""
    val_str = str(val).strip()
    # Recherche 19xx ou 20xx
    m = re.search(r'\b(19\d\d|20\d\d)\b', val_str)
    if m:
        return m.group(1)
    # Format YYYYMMDD ou YYYY-MM-DD commençant par 19xx ou 20xx
    m2 = re.match(r'^(19\d\d|20\d\d)', val_str)
    if m2:
        return m2.group(1)
    return ""


def format_title_with_origin(
    title: str,
    orig_album: Optional[str] = None,
    is_video: bool = False
) -> str:
    """
    Formate le titre pour un single, rip ou titre de playlist :
    - Piste issue d'un album studio : Titre (Nom Album Origine)
    - Piste extraite d'une vidéo/clip ou sans album : Titre [AUDIO RIP]
    - Single officiel autonome : Titre [Single]
    
    Nettoie intelligemment les doublons et préserve le titre sans répétitions.
    """
    if not title:
        return ""

    clean_t = title.strip()

    # Nettoyer les mentions éventuelles en fin de titre comme [RIP], [AUDIO RIP], [Single], [Extrait Vidéo], [Vidéo]
    existing_badge_match = re.search(r'\s*\[(AUDIO\s*RIP|RIP|Single|Extrait\s*Vid[eé]o|Vid[eé]o)\]\s*$', clean_t, flags=re.IGNORECASE)
    existing_badge = None
    if existing_badge_match:
        existing_badge = existing_badge_match.group(1).upper()
        clean_t = clean_t[:existing_badge_match.start()].strip()

    # Si c'est une vidéo complète (MP4), ne pas forcer de badge audio rip
    if is_video:
        return clean_t

    # Analyse de l'album d'origine
    clean_orig = orig_album.strip() if orig_album and not is_empty_or_na(orig_album) else None

    # Filtrer les albums génériques ou invalides
    if clean_orig:
        lower_orig = clean_orig.lower()
        if lower_orig in {
            "singles & rips", "singles and rips", "singles", "extrait vidéo",
            "extrait video", "na", "n/a", "unknown", "unknown album",
            "inconnu", "audio rip", "rip"
        }:
            clean_orig = None

    # Si le titre se termine déjà par un nom d'album entre parenthèses (ex: "Les bobos (Rouge Sang)"), ne pas rajouter [AUDIO RIP]
    has_parenthesized_album = bool(re.search(r'\([^\)]+\)$', clean_t))
    if has_parenthesized_album and (not existing_badge or existing_badge == "AUDIO RIP"):
        return clean_t

    # Déterminer la mention appropriée
    if clean_orig:
        # Est-ce un single officiel autonome ? (ex: "Titre - Single", "Single", ou l'album a le même nom que le titre)
        is_single_release = (
            clean_orig.lower().endswith(" - single") or
            clean_orig.lower() == "single" or
            re.sub(r'\s*-\s*Single$', '', clean_orig, flags=re.IGNORECASE).strip().lower() == clean_t.lower() or
            (existing_badge and "SINGLE" in existing_badge)
        )
        if is_single_release:
            suffix = "[Single]"
        else:
            # Vrai album studio : on met (Nom Album)
            orig_parenthesized = f"({clean_orig})"
            if clean_t.endswith(orig_parenthesized) or f"({clean_orig.lower()})" in clean_t.lower():
                return clean_t
            suffix = orig_parenthesized
    else:
        # Aucun album d'origine trouvé ou extrait d'un clip/vidéo
        if existing_badge and "SINGLE" in existing_badge:
            suffix = "[Single]"
        elif has_parenthesized_album:
            return clean_t
        else:
            suffix = "[AUDIO RIP]"

    # Si le titre finit déjà par ce suffixe, ne pas dupliquer
    if clean_t.endswith(suffix):
        return clean_t

    return f"{clean_t} {suffix}"
