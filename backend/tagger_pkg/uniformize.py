"""Uniformisation complète d'un album (tags, noms de fichiers/dossiers, MusicBrainz, pochette)."""
import json
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path
from typing import Optional, Dict
from backend.config import KID3_CLI_PATH, config
from backend.genre_service import detect_genre_sync
from backend.library_indexer import DISC_SUBFOLDER_RE, normalize_text
from backend.tagger_pkg.common import logger
from backend.tagger_pkg.fs_utils import _rename_dir_case_safe, check_writable_media_files, safe_rmtree
from backend.tagger_pkg.text_utils import classify_album_type, clean_artist_name, clean_track_title, extract_4digit_year, extract_artist_and_title, format_title_with_origin, is_empty_or_na, is_generic_or_empty_genre, sanitize_folder_name, strip_feat_from_artist
from backend.tagger_pkg.musicbrainz import detect_original_release_year, fetch_musicbrainz_track_artists_sync
from backend.tagger_pkg.audio_metadata import _kid3_escape
from backend.tagger_pkg.album_info import clear_editor_draft, extract_track_num, get_album_info, invalidate_album_cache


def uniformize_album(
    album_dir: Path | str,
    custom_album: Optional[str] = None,
    custom_artist: Optional[str] = None,
    custom_year: Optional[str] = None,
    custom_genre: Optional[str] = None,
    rename_files: bool = True,
    naming_pattern: str = "{track:02d} {title}",
    clean_titles: bool = True,
    custom_tracks: Optional[list] = None,
    is_playlist: Optional[bool] = None,
    origin_album: Optional[str] = None,
    custom_album_type: Optional[str] = None,
    clear_type_override: bool = False,
    allow_dedup: bool = False,
    manual_edit: bool = False,
    multi_disc: Optional[bool] = None
) -> dict:
    """Applique le retaggage uniforme sur toutes les pistes d'un album ou d'une playlist via kid3-cli."""
    if not album_dir or not str(album_dir).strip():
        return {"success": False, "message": "Chemin d'album invalide ou vide."}
    p = Path(album_dir)
    if not p.exists():
        return {"success": False, "message": "Dossier ou fichier introuvable."}
    is_single_file_mode = p.is_file()
    album_dir = p.parent if is_single_file_mode else p

    info = get_album_info(p)
    tracks = info.get("tracks", [])
    if not tracks:
        return {"success": False, "message": "Aucun fichier média trouvé dans le dossier."}

    # Vérification stricte de verrouillage Windows avant tout appel à kid3-cli
    # (kid3-cli retourne un code 0 silencieux si un fichier est verrouillé en lecture sous Windows).
    locked_files = check_writable_media_files([Path(t["filepath"]) for t in tracks if t.get("filepath")])
    if locked_files:
        logger.warning(
            f"FILE_LOCKED lors de uniformize_album sur '{album_dir}' : {locked_files}"
        )
        return {
            "success": False,
            "error_code": "FILE_LOCKED",
            "locked": True,
            "locked_files": locked_files,
            "message": (
                f"Impossible d'enregistrer les tags : le fichier « {locked_files[0]} » est temporairement "
                "verrouillé par la pré-écoute Windows ou une autre application."
            ),
        }

    # ── Déduplication sécurisée (UNIQUEMENT post-téléchargement si allow_dedup=True et pas de custom_tracks) ──
    # yt-dlp peut exceptionnellement télécharger deux fois le même flux en cas d'anomalie réseau.
    # RÈGLE ABSOLUE DE SÉCURITÉ :
    # - En mode retag/édition (custom_tracks présent ou allow_dedup=False), AUCUN fichier n'est JAMAIS supprimé automatiquement !
    # - Si les pistes ont des numéros différents (ex: piste 7 vs piste 20), ce sont deux pistes distinctes de l'album !
    # - Deux morceaux homonymes (ex: version live + version acoustique sur un même album) ne sont JAMAIS des doublons !
    dedup_warnings = []
    tracks_to_remove = []

    if allow_dedup and custom_tracks is None:
        _GENERIC_ARTISTS = {"na", "n/a", "various artists", "artiste inconnu", ""}

        def _artist_quality(t: dict) -> int:
            """Score de qualité de l'artiste (plus élevé = meilleur)."""
            a = (t.get("artist") or "").strip().lower()
            if a in _GENERIC_ARTISTS:
                return 0
            if a.endswith("- topic") or a.endswith("-topic"):
                return 1
            return 2

        _ACCENT_MAP = str.maketrans("àâäéèêëîïôùûüç", "aaaeeeeiioouuc")

        def _normalize_title(title: str) -> str:
            """Normalise un titre : minuscules, sans accents, sans ponctuation, espaces uniques."""
            t = (title or "").lower().translate(_ACCENT_MAP)
            t = re.sub(r"[^\w\s]", " ", t)
            t = re.sub(r"\s+", " ", t).strip()
            return t

        def _file_size(t: dict) -> int:
            """Retourne la taille du fichier audio en bytes (0 si inaccessible)."""
            try:
                return Path(t["filepath"]).stat().st_size
            except Exception:
                return 0

        def _title_similarity(a: str, b: str) -> float:
            """Ratio de mots communs entre deux titres normalisés (0.0 – 1.0)."""
            wa = set(_normalize_title(a).split())
            wb = set(_normalize_title(b).split())
            if not wa or not wb:
                return 0.0
            return len(wa & wb) / max(len(wa), len(wb))

        def _is_duplicate(t1: dict, t2: dict) -> bool:
            """Retourne True UNIQUEMENT si t1 et t2 sont d'incontestables doublons techniques de téléchargement."""
            # Garde-fou 1 : Si les deux pistes ont des numéros de piste valides et distincts,
            # ce sont deux pistes différentes de l'album (ex: piste 07 vs piste 20).
            num1 = extract_track_num(t1)
            num2 = extract_track_num(t2)
            if num1 is not None and num2 is not None and num1 != num2:
                return False

            s1, s2 = _file_size(t1), _file_size(t2)
            if s1 <= 0 or s2 <= 0:
                return False

            # Doublon certain : taille de fichier identique au byte près
            if s1 == s2:
                # Même numéro de piste explicite : c'est le même fichier audio
                if num1 is not None and num2 is not None and num1 == num2:
                    logger.info(f"Doublon exact par numéro et taille : '{t1.get('title')}' == '{t2.get('title')}' ({s1} bytes)")
                    return True
                norm1 = _normalize_title(t1.get("title", ""))
                norm2 = _normalize_title(t2.get("title", ""))
                sim = _title_similarity(t1.get("title", ""), t2.get("title", ""))
                if (norm1 and norm1 == norm2) or sim >= 0.70 or (norm1 and norm1 in norm2) or (norm2 and norm2 in norm1):
                    logger.info(f"Doublon par taille exacte et titre similaire : '{t1.get('title')}' == '{t2.get('title')}' ({s1} bytes)")
                    return True

            return False

        # Comparer chaque paire de pistes
        n = len(tracks)
        removed_set = set()
        for i in range(n):
            if i in removed_set:
                continue
            for j in range(i + 1, n):
                if j in removed_set:
                    continue
                if _is_duplicate(tracks[i], tracks[j]):
                    if _artist_quality(tracks[j]) > _artist_quality(tracks[i]):
                        removed_set.add(i)
                        break
                    else:
                        removed_set.add(j)

        tracks_to_remove = [tracks[k] for k in removed_set]

        if tracks_to_remove:
            removed_titles = []
            for dup in tracks_to_remove:
                dup_path = Path(dup["filepath"])
                removed_titles.append(dup_path.name)
                logger.warning(
                    f"Doublon supprimé : '{dup_path.name}' "
                    f"(artiste='{dup.get('artist')}', taille={_file_size(dup):,} bytes, qualité={_artist_quality(dup)})"
                )
                try:
                    dup_path.unlink(missing_ok=True)
                except Exception as e:
                    logger.error(f"Impossible de supprimer le doublon {dup_path.name}: {e}")
            dedup_warnings.append(
                f"Doublon(s) supprimé(s) automatiquement : {', '.join(removed_titles)}"
            )
            logger.warning(f"Déduplication : {len(tracks_to_remove)} doublon(s) supprimé(s) dans '{album_dir.name}'")
            # Rechargement pour recalculer les numéros de pistes
            info = get_album_info(album_dir)
            tracks = info.get("tracks", [])

    eff_cat = (custom_album_type or "").strip().lower()
    if eff_cat == "playlist":
        is_playlist = True
    elif eff_cat in ("album", "single", "rip", "concert", "spectacle", "video", "clip"):
        is_playlist = False
    elif is_playlist is None:
        is_playlist = info.get("is_playlist", False)

    has_video = any(Path(t["filepath"]).suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"} for t in tracks)
    is_video_category = has_video or eff_cat in ("video", "clip", "spectacle")

    explicit_real_album_in_manual = bool(
        manual_edit
        and custom_album
        and not is_empty_or_na(custom_album)
        and custom_album.strip().lower() != "singles & rips"
    )
    if eff_cat == "rip":
        is_single = not is_playlist and not is_video_category and len(tracks) == 1
    elif eff_cat in ("album", "concert", "spectacle") or (manual_edit and (eff_cat == "single" or explicit_real_album_in_manual)):
        is_single = False
    else:
        is_single = len(tracks) == 1 and not is_playlist and not is_video_category

    # Pour un single, on mémorise l'album natif extrait par yt-dlp AVANT de l'écraser par "Singles & Rips"
    # afin de pouvoir le mentionner comme album d'origine dans le titre et le tag 'original album'.
    native_album_name = info["album_name"]

    if is_video_category:
        from backend.video_categories import classify_video_category, video_album_tag_for_category
        if eff_cat in ("concert", "spectacle", "clip", "video"):
            _vid_cat_for_tag = "clip" if eff_cat == "video" else eff_cat
        elif clear_type_override:
            _vid_cat_for_tag = classify_video_category(
                path=None,
                parent_parts=p.parent.parts if is_single_file_mode else p.parts,
                text=p.stem,
                mode="export",
            )
        else:
            _vid_cat_for_tag = classify_video_category(path=p, text=p.stem, mode="export")
        default_vid_album = video_album_tag_for_category(_vid_cat_for_tag)
        raw_cust_alb = custom_album.strip() if custom_album and not is_empty_or_na(custom_album) else ""
        if raw_cust_alb and raw_cust_alb not in {"Vidéos", "Singles & Rips", "Extrait Vidéo", "Extrait Video"}:
            final_album = raw_cust_alb
        else:
            final_album = default_vid_album
    elif eff_cat == "rip":
        final_album = "Singles & Rips"
    else:
        final_album = custom_album.strip() if custom_album and not is_empty_or_na(custom_album) else info["album_name"]
        if is_empty_or_na(final_album) or (is_single and final_album in {"Extrait Vidéo", "Extrait Video"}):
            final_album = "Singles & Rips" if is_single else info["album_name"]
            if is_empty_or_na(final_album):
                final_album = "Playlist" if is_playlist else "Singles & Rips"

        # Si c'est un single en mode auto (ou conteneur rip) et que l'album résolu n'est PAS déjà "Singles & Rips",
        # forcer le conteneur "Singles & Rips" et conserver l'album studio comme album d'origine.
        _is_singles_rips = final_album.lower() == "singles & rips"
        if is_single and not _is_singles_rips:
            if not origin_album and not is_empty_or_na(final_album):
                origin_album = final_album
            final_album = "Singles & Rips"

    if is_playlist:
        if not re.search(r'\s*\[playlist\]\s*$', final_album, flags=re.IGNORECASE):
            final_album = f"{final_album} [Playlist]"
    else:
        # Nettoyage rigoureux de tout suffixe [Playlist] résiduel si ce n'est pas une playlist
        final_album = re.sub(r'\s*\[(Playlist|Mix|Compilation)\]\s*$', '', final_album, flags=re.IGNORECASE).strip()

    final_artist = custom_artist.strip() if custom_artist and not is_empty_or_na(custom_artist) else info["album_artist"]
    final_artist = clean_artist_name(final_artist)
    # ── Pour les playlists sans custom_artist, le album_artist des tags est souvent le
    # nom du channel YouTube de la première piste (ex: "Ferris Durandochine") et non un
    # vrai artiste d'album. On analyse la diversité d'artistes parmi les pistes.
    if is_playlist and (not custom_artist or is_empty_or_na(custom_artist)):
        piste_artist_set = {
            clean_artist_name(t.get("artist") or "").strip().lower()
            for t in tracks
            if not is_empty_or_na(t.get("artist"))
        }
        # Retirer les noms génériques qui ne comptent pas
        piste_artist_set -= {"na", "n/a", "various artists", "artiste inconnu", ""}
        if len(piste_artist_set) == 1:
            # Toutes les pistes ont le même artiste → l'utiliser
            final_artist = clean_artist_name(next((t.get("artist") or "").strip() for t in tracks if not is_empty_or_na(t.get("artist"))))
        else:
            # Artistes variés → Various Artists
            final_artist = "Various Artists"
    if is_empty_or_na(final_artist):
        final_artist = "Various Artists" if is_playlist else "Artiste inconnu"
    final_artist = clean_artist_name(final_artist)

    # ── Nettoyage feat. pour les albums studio ────────────────────────────────
    # Pour un album studio, on ne conserve que l'artiste principal dans le tag
    # 'album artist' et le nom de dossier. Le feat. reste intact dans chaque
    # tag 'artist' de piste individuelle (géré plus bas dans la boucle).
    # On ne touche pas aux playlists (l'artiste peut être "Various Artists" légitimement).
    if not is_playlist and final_artist not in {"Various Artists", "Artiste inconnu"}:
        final_artist = clean_artist_name(strip_feat_from_artist(final_artist))

    # ── Détection automatique des compilations ───────────────────────────────
    # Si plus de 30 % des pistes ont un artiste distinct de final_artist,
    # l'album est une compilation → forcer Various Artists pour garder le
    # dossier unifié sous Various Artists (et éviter une scission dans les players).
    # NOTE CRITIQUE : Si l'utilisateur a explicitement fourni custom_artist (édition manuelle dans l'éditeur de tags),
    # son choix est souverain et ne doit JAMAIS être écrasé par "Various Artists".
    has_custom_artist = bool(custom_artist and not is_empty_or_na(custom_artist))
    if not has_custom_artist and not is_playlist and not is_single and final_artist not in {"Various Artists", "Artiste inconnu"}:
        piste_artists = [
            (t.get("artist") or "").strip().lower()
            for t in tracks
            if not is_empty_or_na(t.get("artist"))
        ]
        if piste_artists:
            main_lower = final_artist.lower()
            different = sum(
                1 for a in piste_artists
                if a and main_lower not in a and a not in main_lower
            )
            # Un album n'est une compilation Various Artists que si plus de 30% des pistes diffèrent de l'artiste principal.
            # Même si le titre contient "Greatest Hits", "Best Of" ou "Collection", s'il s'agit d'un artiste unique,
            # il conserve impérativement le nom de son artiste.
            if different / len(piste_artists) > 0.30:
                final_artist = "Various Artists"

    if manual_edit and custom_year is not None:
        final_year = extract_4digit_year(custom_year) if str(custom_year).strip() else ""
    else:
        final_year = extract_4digit_year(custom_year) if custom_year else info["year"]
        # Détection automatique de l'année officielle originale (MusicBrainz release-group / iTunes)
        # uniquement lors du taggage automatique post-téléchargement (jamais pour écraser une édition manuelle).
        if not custom_year and final_album and final_artist and not is_playlist:
            try:
                detected_official_year = detect_original_release_year(final_album, final_artist)
                if detected_official_year:
                    logger.info(
                        f"[Année Officielle Auto] Détectée pour '{final_artist} - {final_album}': {detected_official_year} "
                        f"(remplace l'année brute '{final_year}')"
                    )
                    final_year = detected_official_year
            except Exception as e:
                logger.debug(f"[Année Officielle Auto] Erreur pour '{final_album}': {e}")

    raw_custom_genre = custom_genre.strip() if custom_genre and not is_generic_or_empty_genre(custom_genre) else ""
    info_genre = info.get("genre") or ""
    if manual_edit and custom_genre is not None:
        final_genre = raw_custom_genre
    else:
        final_genre = raw_custom_genre or (info_genre if not is_generic_or_empty_genre(info_genre) else "")
        # Si c'est un album studio complet et qu'aucun genre n'est défini, résoudre le genre officiel de l'album
        if not is_playlist and not is_single and not final_genre:
            detected_alb_genre = detect_genre_sync(final_artist, final_album, is_album=True)
            if not detected_alb_genre and tracks:
                first_t_title = tracks[0].get("title", "")
                detected_alb_genre = detect_genre_sync(final_artist, first_t_title, is_album=False)
            if detected_alb_genre:
                final_genre = detected_alb_genre

    # Indexation des pistes personnalisées (si fournies par le frontend)
    custom_by_filepath = {}
    custom_by_file = {}
    custom_by_idx = {}
    if custom_tracks:
        for idx, ct in enumerate(custom_tracks, start=1):
            fp = ct.get("filepath") or ct.get("path")
            if fp:
                try:
                    custom_by_filepath[str(Path(fp).resolve()).lower()] = ct
                except Exception:
                    custom_by_filepath[str(fp).lower()] = ct
            fn = ct.get("filename")
            if fn:
                custom_by_file[fn] = ct
            custom_by_idx[idx] = ct

    # Déterminer si les pistes ont des numéros d'origine distincts et valides
    orig_nums = [extract_track_num(t) for t in tracks]
    has_valid_orig_nums = (
        all(n is not None and n > 0 for n in orig_nums) and
        len(set(orig_nums)) == len(tracks)
    )

    meta_track_artists: Dict[str, str] = {}
    meta_total_tracks = 0
    meta_file_path = album_dir / ".album_meta.json"
    if meta_file_path.is_file():
        try:
            import json
            with open(meta_file_path, "r", encoding="utf-8") as mf:
                meta_obj = json.load(mf)
            meta_trks = meta_obj.get("tracks") or []
            if isinstance(meta_trks, list) and meta_trks:
                meta_total_tracks = len(meta_trks)
                for idx_m, mt in enumerate(meta_trks, start=1):
                    if isinstance(mt, dict):
                        m_pos = str(mt.get("index") or idx_m)
                        m_art = (mt.get("artist") or "").strip()
                        if m_art and not is_empty_or_na(m_art) and m_art != "Artiste inconnu":
                            meta_track_artists[m_pos] = m_art
        except Exception:
            pass

    if has_valid_orig_nums and not is_playlist:
        max_track_num = max(orig_nums)
        for t in tracks:
            m = re.match(r"^\d+/(\d+)$", str(t.get("track_number", "")).strip())
            if m:
                max_track_num = max(max_track_num, int(m.group(1)))
        total_for_tag = max(len(tracks), max_track_num, meta_total_tracks)
    else:
        total_for_tag = max(len(tracks), meta_total_tracks if not is_playlist else 0)

    updated_tracks = []

    # ── Lookup MusicBrainz automatique pour les albums studio ────────────────
    # Uniquement en mode automatique post-téléchargement (jamais pendant une sauvegarde manuelle de l'éditeur).
    mb_track_artists: Optional[Dict[str, str]] = None
    if not manual_edit and not is_playlist and not is_single and final_artist not in {"Various Artists", "Artiste inconnu"}:
        # Vérifier si toutes les pistes ont le même artiste (symptôme d'un manque de feat.)
        piste_artists_set = {
            (t.get("artist") or "").strip().lower()
            for t in tracks
            if not is_empty_or_na(t.get("artist"))
        }
        all_same_artist = len(piste_artists_set) <= 1
        if all_same_artist:
            mb_track_artists = fetch_musicbrainz_track_artists_sync(final_album, final_artist)

    batch_kid3_cmds: dict[Path, list[str]] = {}
    fallback_kid3_runs: list[tuple[Path, str, list[str]]] = []
    pending_track_ops = []

    # Detection multi-CD : preserver ou appliquer disc number N/M et arborescence CD <N>/
    track_disc_map: dict[int, int] = {}
    disc_track_totals: dict[int, int] = {}
    disc_track_seq: dict[int, int] = {}
    has_existing_disc_folders = False
    for _i, _t in enumerate(tracks, start=1):
        _old_p = Path(_t["filepath"])
        _p = _old_p.parent
        _ct = (
            custom_by_filepath.get(str(_old_p.resolve()).lower())
            or custom_by_file.get(_old_p.name)
            or custom_by_idx.get(_i, {})
        )
        _dnum: Optional[int] = None
        if _ct and _ct.get("disc_number") is not None and str(_ct.get("disc_number")).strip():
            try:
                _dnum = max(1, int(str(_ct["disc_number"]).split("/")[0].strip()))
            except Exception:
                _dnum = None
        if _p != album_dir:
            _dm = DISC_SUBFOLDER_RE.match(_p.name)
            if _dm:
                has_existing_disc_folders = True
                if _dnum is None:
                    _dnum = max(1, int(_dm.group(1)))
        if _dnum is None and _t.get("disc_number") is not None:
            try:
                _dnum = max(1, int(str(_t["disc_number"]).split("/")[0].strip()))
            except Exception:
                _dnum = None
        _final_d = _dnum or 1
        track_disc_map[_i] = _final_d

    if multi_disc is not None:
        has_multi_disc_folders = bool(multi_disc) and not is_single and not is_video_category
    else:
        has_multi_disc_folders = bool(
            (has_existing_disc_folders or len(set(track_disc_map.values())) > 1 or any(d > 1 for d in track_disc_map.values()))
            and not is_single
            and not is_video_category
        )

    if has_multi_disc_folders:
        for _i in range(1, len(tracks) + 1):
            _d = track_disc_map.get(_i, 1)
            disc_track_totals[_d] = disc_track_totals.get(_d, 0) + 1
            disc_track_seq[_i] = disc_track_totals[_d]
        total_discs_for_tag = max(max(disc_track_totals.keys(), default=1), len(disc_track_totals), 1)
    else:
        total_discs_for_tag = 1

    for index, track in enumerate(tracks, start=1):
        old_path = Path(track["filepath"])
        ext = old_path.suffix

        custom_t = (
            custom_by_filepath.get(str(old_path.resolve()).lower())
            or custom_by_file.get(old_path.name)
            or custom_by_idx.get(index, {})
        )
        current_title = custom_t.get("title") or track["title"]
        pos_key = str(orig_nums[index - 1] if (has_valid_orig_nums and not is_playlist) else index)
        # Priorité : custom frontend > MB > .album_meta.json > yt-dlp > album artist
        track_artist = clean_artist_name(custom_t.get("artist") or track["artist"] or final_artist)
        if not custom_t.get("artist"):
            if mb_track_artists:
                mb_artist = mb_track_artists.get(pos_key)
                if mb_artist and not is_empty_or_na(mb_artist):
                    track_artist = clean_artist_name(mb_artist)
            elif meta_track_artists:
                meta_artist = meta_track_artists.get(pos_key)
                if meta_artist and not is_empty_or_na(meta_artist):
                    track_artist = clean_artist_name(meta_artist)
        if is_empty_or_na(track_artist):
            track_artist = final_artist
        track_artist = clean_artist_name(track_artist)

        # Séparation intelligente si le titre contient encore le séparateur Artiste - Titre
        has_explicit_custom_title = bool(manual_edit and custom_t.get("title") and str(custom_t.get("title")).strip())
        if has_explicit_custom_title:
            clean_tit = str(custom_t.get("title")).strip()
        else:
            art, tit = extract_artist_and_title(current_title, existing_artist=track_artist)
            if is_empty_or_na(track_artist) or track_artist == "Artiste inconnu":
                track_artist = clean_artist_name(art)
            track_artist = clean_artist_name(track_artist)
            clean_tit = clean_track_title(tit) if clean_titles else tit
            clean_tit = (clean_tit or "").strip() or "Sans titre"

        # Gestion des mentions d'album d'origine et badges pour singles, rips et playlists
        track_orig_album = None
        if (is_single or is_playlist) and not (manual_edit and has_explicit_custom_title and not is_playlist and eff_cat != "rip"):
            track_orig_album = (
                custom_t.get("origin_album") or
                origin_album or
                track.get("origin_album") or
                track.get("raw_album") or
                track.get("album") or
                (native_album_name if is_single and not is_empty_or_na(native_album_name) else None)
            )
            if is_playlist and track_orig_album and track_orig_album.lower() == final_album.lower():
                raw = track.get("raw_album")
                track_orig_album = raw if (raw and raw.lower() != final_album.lower()) else None

            if manual_edit and has_explicit_custom_title and is_playlist:
                final_title = clean_tit
            else:
                final_title = format_title_with_origin(
                    title=clean_tit,
                    orig_album=track_orig_album,
                    is_video=has_video
                )
        else:
            final_title = clean_tit
            if not manual_edit:
                # En mode auto, si la piste possède un séparateur explicite de collaboration (feat., ft., &, avec...)
                # après l'artiste principal, l'indiquer sous la forme (feat. X).
                feat_m = re.match(
                    rf"^\s*{re.escape(final_artist)}\s+(?:feat\.?|ft\.?|featuring|avec|with|&|,)\s+(.+?)\s*$",
                    track_artist,
                    flags=re.IGNORECASE,
                ) if (final_artist and not is_empty_or_na(final_artist)) else None
                feat_part = (feat_m.group(1).strip() if feat_m else "")
                clean_feat_check = re.sub(r"[\[\(\]\)\-_]", "", feat_part).strip().lower()
                if clean_feat_check in {"officiel", "official", "topic", "thème", "theme", "clip", "video", "vidéo", "audio", "vevo", ""}:
                    feat_part = ""
                if feat_part and feat_part.lower() != track_artist.lower() and "(feat." not in final_title.lower():
                    final_title = f"{final_title} (feat. {feat_part})"
        
        if is_single or is_video_category:
            track_idx = index
            track_num_str = ""
            tag_num_cmds = ["set 'track number' ''", "set 'disc number' ''"]
        elif is_playlist:
            custom_num = custom_t.get("track_number")
            if custom_num is not None:
                try:
                    track_idx = int(custom_num)
                except (ValueError, TypeError):
                    track_idx = index
            else:
                track_idx = index
            track_num_str = f"{track_idx:02d}/{len(tracks):02d}"
            tag_num_cmds = [f"set 'track number' \"{track_num_str}\"", "set 'disc number' \"1/1\""]
        else:
            if has_multi_disc_folders and index in track_disc_map:
                _disc_num = track_disc_map[index]
                _disc_total = disc_track_totals[_disc_num]
                custom_num = custom_t.get("track_number")
                if custom_num is not None:
                    try:
                        track_idx = int(custom_num)
                    except (ValueError, TypeError):
                        track_idx = disc_track_seq[index]
                else:
                    track_idx = disc_track_seq[index]
                track_num_str = f"{track_idx:02d}/{_disc_total:02d}"
                disc_num_str = f"{_disc_num}/{total_discs_for_tag}"
                tag_num_cmds = [
                    f"set 'track number' \"{track_num_str}\"",
                    f"set 'disc number' \"{disc_num_str}\"",
                ]
            else:
                custom_num = custom_t.get("track_number")
                if custom_num is not None:
                    try:
                        track_idx = int(custom_num)
                    except (ValueError, TypeError):
                        track_idx = orig_nums[index - 1] if has_valid_orig_nums else index
                else:
                    track_idx = orig_nums[index - 1] if has_valid_orig_nums else index
                track_num_str = f"{track_idx:02d}/{total_for_tag:02d}"
                tag_num_cmds = [f"set 'track number' \"{track_num_str}\"", "set 'disc number' \"1/1\""]

        track_cmds = [
            f"select \"{old_path.name}\"",
            f"set title \"{_kid3_escape(final_title)}\"",
            f"set artist \"{_kid3_escape(track_artist)}\"",
            f"set album \"{_kid3_escape(final_album)}\"",
            f"set 'album artist' \"{_kid3_escape(final_artist)}\"",
            *tag_num_cmds,
            "set comment \"\""
        ]

        if (is_single or is_playlist) and track_orig_album and not is_empty_or_na(track_orig_album):
            clean_oa = track_orig_album.strip()
            if clean_oa.lower() not in {"singles & rips", "extrait vidéo", "extrait video", "na", "n/a", "unknown"}:
                track_cmds.append(f"set 'original album' \"{_kid3_escape(clean_oa)}\"")

        if final_year:
            track_cmds.extend([
                f"set year \"{_kid3_escape(final_year)}\"",
                f"set date \"{_kid3_escape(final_year)}\""
            ])
        elif manual_edit and custom_year is not None:
            track_cmds.extend([
                "set year \"\"",
                "set date \"\""
            ])

        # Détermination du genre spécifique de la piste :
        # En édition manuelle, un changement du genre global d'album s'applique à toutes les pistes
        # sauf si une piste a été explicitement surchargée en mode expert (track_genre_custom=True
        # ou genre individuel différent de l'ancien genre disque).
        ct_raw_genre = (custom_t.get("genre") or "").strip()
        ct_is_custom = bool(custom_t.get("track_genre_custom"))
        old_disk_genre = (track.get("genre") or "").strip()

        if manual_edit:
            if ct_is_custom:
                track_genre = ct_raw_genre if not is_generic_or_empty_genre(ct_raw_genre) else ""
            elif (
                ct_raw_genre
                and not is_generic_or_empty_genre(ct_raw_genre)
                and ct_raw_genre.lower() not in {old_disk_genre.lower(), (info_genre or "").strip().lower()}
            ):
                track_genre = ct_raw_genre
            else:
                track_genre = final_genre or ""
        else:
            track_genre = ct_raw_genre
            if is_generic_or_empty_genre(track_genre):
                if raw_custom_genre:
                    track_genre = raw_custom_genre
                elif is_playlist or is_single:
                    auto_track_g = detect_genre_sync(track_artist, clean_tit, is_album=False)
                    track_genre = auto_track_g if auto_track_g and not is_generic_or_empty_genre(auto_track_g) else (final_genre or "")
                else:
                    track_genre = final_genre or ""

            if final_genre and final_genre.lower() not in {"pop", "rock", "alternatif", "alternative"}:
                if track_genre and track_genre.lower() in {"pop", "rock", "alternatif", "alternative"}:
                    if track_artist and final_artist and (track_artist.lower().strip() == final_artist.lower().strip() or final_artist.lower().strip() in track_artist.lower().strip()):
                        track_genre = final_genre

        if track_genre and not is_generic_or_empty_genre(track_genre):
            track_cmds.append(f"set genre \"{_kid3_escape(track_genre)}\"")
        else:
            track_cmds.append("set genre \"\"")

        parent_dir = old_path.parent
        if parent_dir not in batch_kid3_cmds:
            batch_kid3_cmds[parent_dir] = [f"cd \"{parent_dir.resolve()}\""]
        batch_kid3_cmds[parent_dir].append("select none")
        batch_kid3_cmds[parent_dir].extend(track_cmds)

        single_cli_cmd = [KID3_CLI_PATH]
        for c in track_cmds:
            single_cli_cmd.extend(["-c", c])
        single_cli_cmd.extend(["-c", "save"])
        fallback_kid3_runs.append((parent_dir, old_path.name, single_cli_cmd))

        pending_track_ops.append({
            "old_path": old_path,
            "ext": ext,
            "final_title": final_title,
            "track_idx": track_idx,
            "track_artist": track_artist,
            "track_num_str": track_num_str,
            "track_genre": track_genre,
            "disc_number": track_disc_map.get(index, 1) if has_multi_disc_folders else 1,
        })

    # Exécution batch unique de kid3-cli par dossier parent (gain x15 par rapport à un processus par piste)
    kid3_failed_files: list[str] = []
    for parent_dir, cmds in batch_kid3_cmds.items():
        cmds.extend(["save", "exit"])
        input_text = "\n".join(cmds) + "\n"
        try:
            subprocess.run(
                [KID3_CLI_PATH],
                input=input_text,
                cwd=str(parent_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=True,
                timeout=max(30, len(pending_track_ops) * 2)
            )
        except Exception as e:
            logger.warning(f"Session batch kid3-cli échouée dans {parent_dir.name} ({e}), repli par piste...")
            for fb_dir, fb_name, fb_cmd in fallback_kid3_runs:
                if fb_dir == parent_dir:
                    try:
                        subprocess.run(fb_cmd, cwd=str(fb_dir), capture_output=True, text=True, check=True, timeout=30)
                    except Exception as sub_e:
                        logger.error(f"kid3-cli tag sur {fb_name}: {sub_e}")
                        kid3_failed_files.append(fb_name)

    if kid3_failed_files:
        return {
            "success": False,
            "error_code": "TAG_WRITE_FAILED",
            "failed_files": kid3_failed_files,
            "message": f"Échec de l'écriture des tags sur : {', '.join(kid3_failed_files[:3])}.",
        }

    # Renommage sécurisé en deux phases pour éviter toute collision (ex: inversion pistes 01 <-> 02)
    raw_file_renames: list[tuple[Path, Path]] = []
    staged_renames: list[tuple[Path, Path, Path, dict]] = []
    used_target_keys: set[str] = set()
    pid = os.getpid()

    for idx_op, op in enumerate(pending_track_ops, start=1):
        old_path = op["old_path"]
        ext = op["ext"]
        final_title = op["final_title"]
        track_idx = op["track_idx"]
        new_path = old_path

        target_parent_dir = (
            (album_dir / f"CD {op['disc_number']}")
            if (has_multi_disc_folders and not is_single_file_mode)
            else (album_dir if (not is_single_file_mode and (multi_disc is False or has_existing_disc_folders)) else old_path.parent)
        )

        if rename_files:
            safe_title = re.sub(r'[\\/*?:"<>|]', "", final_title).strip()
            if not safe_title or safe_title.startswith("(") or safe_title.startswith("["):
                safe_title = f"Sans titre {safe_title}".strip()
            if is_video_category:
                safe_title = re.sub(r'^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)', '', safe_title).strip()
                if final_artist and final_artist.strip() and final_artist not in ("Various Artists", "Artiste Inconnu", "Artiste inconnu"):
                    safe_title = re.sub(r'^' + re.escape(final_artist.strip()) + r'\s*[\-–—\/:|_~]+\s*', '', safe_title, flags=re.IGNORECASE).strip()
                new_filename = f"{safe_title}{ext}"
            elif is_single:
                safe_artist = re.sub(r'[\\/*?:"<>|]', "_", final_artist).strip() or "Artiste inconnu"
                new_filename = f"{safe_artist} - {safe_title}{ext}"
            else:
                try:
                    new_filename = naming_pattern.format(track=track_idx, title=safe_title) + ext
                except (ValueError, KeyError, IndexError, TypeError):
                    new_filename = f"{track_idx:02d} {safe_title}{ext}"

            candidate_path = target_parent_dir / new_filename
            cand_key = str(candidate_path.parent / candidate_path.name).lower()
            if cand_key in used_target_keys:
                c_idx = 2
                while True:
                    alt_path = target_parent_dir / f"{candidate_path.stem}_{c_idx}{ext}"
                    alt_key = str(alt_path.parent / alt_path.name).lower()
                    if alt_key not in used_target_keys:
                        candidate_path = alt_path
                        cand_key = alt_key
                        break
                    c_idx += 1
            used_target_keys.add(cand_key)
            new_path = candidate_path
        else:
            candidate_path = target_parent_dir / old_path.name
            used_target_keys.add(str(candidate_path).lower())
            new_path = candidate_path

        op["planned_path"] = new_path
        if new_path != old_path or new_path.name != old_path.name:
            target_parent_dir.mkdir(parents=True, exist_ok=True)
            tmp_path = target_parent_dir / f"__ss_retag_{pid}_{idx_op}_{time.time_ns()}{ext}"
            staged_renames.append((old_path, tmp_path, new_path, op))
        else:
            op["final_path"] = old_path
            raw_file_renames.append((old_path, old_path))

    moved_stage1: list[tuple[Path, Path]] = []
    moved_lrc_stage1: list[tuple[Path, Path]] = []
    for old_path, tmp_path, _, op in staged_renames:
        try:
            shutil.move(str(old_path), str(tmp_path))
            moved_stage1.append((old_path, tmp_path))
            old_lrc = old_path.with_suffix(".lrc")
            if old_lrc.is_file():
                tmp_lrc = tmp_path.with_suffix(".lrc")
                shutil.move(str(old_lrc), str(tmp_lrc))
                moved_lrc_stage1.append((old_lrc, tmp_lrc))
        except (PermissionError, OSError) as e:
            for prev_old_lrc, prev_tmp_lrc in reversed(moved_lrc_stage1):
                try:
                    if prev_tmp_lrc.exists():
                        shutil.move(str(prev_tmp_lrc), str(prev_old_lrc))
                except Exception:
                    pass
            for prev_old, prev_tmp in reversed(moved_stage1):
                try:
                    if prev_tmp.exists():
                        shutil.move(str(prev_tmp), str(prev_old))
                except Exception:
                    pass
            if isinstance(e, PermissionError) or getattr(e, "winerror", None) in (5, 32, 33):
                return {
                    "success": False,
                    "error_code": "FILE_LOCKED",
                    "locked": True,
                    "locked_files": [old_path.name],
                    "message": (
                        f"Impossible de renommer « {old_path.name} » : le fichier est temporairement "
                        "verrouillé par la pré-écoute Windows ou une autre application."
                    ),
                }
            logger.error(f"Renommage phase 1 {old_path.name}: {e}")
            return {"success": False, "message": f"Erreur lors du renommage de « {old_path.name} » : {e}"}

    lrc_tmp_set = {str(tmp_lrc) for _, tmp_lrc in moved_lrc_stage1}
    for old_path, tmp_path, target_path, op in staged_renames:
        final_p = target_path
        try:
            if final_p.exists() and final_p.resolve() != tmp_path.resolve():
                c_idx = 2
                while (final_p.parent / f"{target_path.stem}_{c_idx}{op['ext']}").exists():
                    c_idx += 1
                final_p = final_p.parent / f"{target_path.stem}_{c_idx}{op['ext']}"
            shutil.move(str(tmp_path), str(final_p))
            op["final_path"] = final_p
            raw_file_renames.append((old_path, final_p))
            tmp_lrc = tmp_path.with_suffix(".lrc")
            if str(tmp_lrc) in lrc_tmp_set and tmp_lrc.exists():
                try:
                    shutil.move(str(tmp_lrc), str(final_p.with_suffix(".lrc")))
                except Exception:
                    pass
        except Exception as e:
            logger.error(f"Renommage phase 2 {old_path.name} -> {final_p.name}: {e}")
            try:
                if tmp_path.exists():
                    shutil.move(str(tmp_path), str(old_path))
            except Exception:
                pass
            op["final_path"] = old_path
            raw_file_renames.append((old_path, old_path))

    # Nettoyer les sous-dossiers CD <N>/ devenus vides (passage multi -> mono ou réaffectation)
    if not is_single_file_mode and album_dir.is_dir():
        for sub in list(album_dir.iterdir()):
            if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                try:
                    rem = [x for x in sub.iterdir() if x.name.lower() not in {"desktop.ini", "thumbs.db", ".ds_store"}]
                    if not rem:
                        safe_rmtree(sub)
                except Exception:
                    pass

    new_path = pending_track_ops[-1]["final_path"] if pending_track_ops else p
    for op in pending_track_ops:
        final_p = op["final_path"]
        track_idx = op["track_idx"]
        track_genre = op["track_genre"]
        updated_tracks.append({
            "index": 1 if is_single else track_idx,
            "title": op["final_title"],
            "artist": op["track_artist"],
            "album": final_album,
            "album_artist": final_artist,
            "track_number": op["track_num_str"],
            "disc_number": op["disc_number"],
            "disc_total": total_discs_for_tag,
            "year": final_year,
            "genre": track_genre or final_genre or "",
            "filename": final_p.name
        })

    # Renommer le dossier selon le contexte :
    # Si l'album est déjà dans la bibliothèque dans un sous-dossier d'artiste (ex: Ma Collection / Artiste / Album),
    # respecter scrupuleusement la hiérarchie existante : NE JAMAIS préfixer par le nom d'artiste !
    current_dir = album_dir
    parent_p = current_dir.parent

    is_inside_artist_folder = False
    parent_norm = normalize_text(parent_p.name)
    artist_norm = normalize_text(final_artist)
    if parent_norm and artist_norm and (parent_norm == artist_norm or parent_norm in artist_norm or artist_norm in parent_norm):
        is_inside_artist_folder = True

    lib_root = Path(config.library_dir) if (config.library_dir and os.path.isdir(config.library_dir)) else None
    exp_root = Path(config.export_dir) if (config.export_dir and os.path.isdir(config.export_dir)) else None
    for root_candidate in (lib_root, exp_root):
        if root_candidate:
            try:
                rel = current_dir.resolve().relative_to(root_candidate.resolve())
                if len(rel.parts) >= 2:
                    is_inside_artist_folder = True
                    break
            except Exception:
                pass

    if is_inside_artist_folder:
        # Respect strict de la hiérarchie de collection : JAMAIS de préfixe Artiste dans le dossier Album
        if is_single and len(updated_tracks) == 1:
            first_t = updated_tracks[0]
            safe_single_title = re.sub(r'\s*\[(AUDIO RIP|RIP|Vidéo|Video|Single)\]', '', first_t['title'], flags=re.IGNORECASE).strip()
            badge = "[Vidéo]" if has_video else ("[Single]" if ("[single]" in first_t['title'].lower() or ("(" in first_t['title'] and ")" in first_t['title'])) else "[AUDIO RIP]")
            folder_label = f"{safe_single_title} {badge}"
        else:
            folder_label = final_album
    else:
        # Dossier plat temporaire (ex: TEMP_DOWNLOAD_DIR) : format 'Artiste - Album'
        if is_single and len(updated_tracks) == 1:
            first_t = updated_tracks[0]
            safe_single_title = re.sub(r'\s*\[(AUDIO RIP|RIP|Vidéo|Video|Single)\]', '', first_t['title'], flags=re.IGNORECASE).strip()
            if has_video:
                badge = "[Vidéo]"
            elif "[single]" in first_t['title'].lower() or ("(" in first_t['title'] and ")" in first_t['title']):
                badge = "[Single]"
            else:
                badge = "[AUDIO RIP]"
            folder_label = f"{final_artist} - {safe_single_title} {badge}"
        elif is_playlist:
            if final_artist and final_artist not in {"Various Artists", "Artiste inconnu"}:
                folder_label = f"{final_artist} - {final_album}"
            else:
                folder_label = final_album
        elif final_artist and not is_empty_or_na(final_artist):
            folder_label = f"{final_artist} - {final_album}"
        else:
            folder_label = final_album

    if is_single_file_mode:
        # En mode fichier unique (ex: vidéo ou clip individuel), on ne renomme JAMAIS le dossier parent !
        final_file = new_path

        # Déterminer l'intention sur le marqueur .type :
        # - custom_album_type forcé (clip/video/concert/spectacle) -> écriture .type
        # - clear_type_override=True (clic explicite sur Auto) -> suppression .type + reclassification
        # - sinon (type non touché) -> conservation du .type existant sans écrasement
        raw_cat = (custom_album_type or "").strip().lower()
        forced_single_cat = None
        if raw_cat in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
            forced_single_cat = "clip" if raw_cat == "video" else raw_cat

        type_f_single = final_file.with_suffix(".type")
        target_file = final_file
        should_move = False
        dest_parent = final_file.parent
        v_dir = None

        if final_artist and final_artist not in {"Artiste inconnu", "Various Artists"}:
            from backend.library_sync import sanitize_name
            from backend.video_categories import classify_video_category, video_subfolder_for_category
            from backend.video_indexer import video_indexer
            v_dir = video_indexer.get_video_dir()
            try:
                if v_dir and v_dir.exists() and final_file.resolve().is_relative_to(v_dir.resolve()):
                    if forced_single_cat in ("concert", "spectacle", "clip"):
                        dest_vid_cat = forced_single_cat
                    elif clear_type_override:
                        dest_vid_cat = classify_video_category(
                            path=None,
                            parent_parts=final_file.parent.parts,
                            text=final_file.stem,
                            mode="export",
                        )
                    else:
                        dest_vid_cat = classify_video_category(
                            path=final_file,
                            text=final_file.stem,
                            mode="export",
                        )
                    subfolder = video_subfolder_for_category(dest_vid_cat)
                    dest_parent = (v_dir / sanitize_name(final_artist) / subfolder) if subfolder else (v_dir / sanitize_name(final_artist))
                    target_file = dest_parent / final_file.name

                    if target_file.exists():
                        try:
                            same_phys = (
                                target_file.resolve() == final_file.resolve()
                                or os.path.samefile(target_file, final_file)
                            )
                        except OSError:
                            same_phys = False
                        if not same_phys:
                            return {
                                "success": False,
                                "error_code": "FILE_COLLISION",
                                "message": (
                                    f"Déplacement annulé : un autre fichier nommé « {target_file.name} » "
                                    f"existe déjà dans « {dest_parent.name} ». Renommez la vidéo avant de la déplacer."
                                ),
                            }
                    elif target_file.resolve() != final_file.resolve():
                        should_move = True
            except Exception as e:
                logger.warning(f"Routage fichier unique post-retag: {e}")

        # Appliquer l'intention .type uniquement après validation anti-collision
        if forced_single_cat is not None:
            try:
                type_f_single.write_text(forced_single_cat, encoding="utf-8")
            except Exception:
                pass
        elif clear_type_override and type_f_single.exists():
            try:
                type_f_single.unlink()
            except Exception:
                pass

        if should_move and v_dir is not None:
            try:
                dest_parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(final_file), str(target_file))
                # Déplacer aussi les miniatures compagnes et marqueur .type si présents
                for ext_t in [".jpg", ".png", ".webp", ".type"]:
                    old_companion = final_file.with_suffix(ext_t)
                    if old_companion.exists():
                        new_companion = target_file.with_suffix(ext_t)
                        shutil.move(str(old_companion), str(new_companion))

                # Nettoyer l'ancien dossier s'il ne contient plus de vidéos
                old_p = final_file.parent
                if old_p.exists() and old_p.resolve() != target_file.parent.resolve() and old_p.resolve() != v_dir.resolve():
                    from backend.video_indexer import VIDEO_EXTENSIONS
                    remaining_videos = [f for f in old_p.iterdir() if f.is_file() and f.suffix.lower() in VIDEO_EXTENSIONS]
                    if not remaining_videos:
                        for res_file in list(old_p.iterdir()):
                            if res_file.is_file():
                                try:
                                    os.chmod(str(res_file), stat.S_IWRITE)
                                    res_file.unlink(missing_ok=True)
                                except Exception:
                                    pass
                        try:
                            os.chmod(str(old_p), stat.S_IWRITE)
                            old_p.rmdir()
                        except Exception:
                            pass
                final_file = target_file
            except Exception as e:
                logger.warning(f"Déplacement fichier unique post-retag: {e}")
        
        # Invalider le cache vidéo
        try:
            from backend.video_indexer import video_indexer
            video_indexer.invalidate_cache()
        except Exception:
            pass

        invalidate_album_cache(p)
        invalidate_album_cache(final_file)

        return {
            "success": True,
            "album_dir": str(final_file.resolve()),
            "tracks": updated_tracks,
            "is_single_file": True,
            "is_playlist": is_playlist,
            "dedup_warning": None
        }

    if is_inside_artist_folder:
        safe_album_name = sanitize_folder_name(folder_label)
        safe_artist_name = sanitize_folder_name(final_artist) if (final_artist and not is_empty_or_na(final_artist)) else parent_p.name
        
        # Le dossier racine de la collection est le parent du dossier d'artiste
        collection_root = parent_p.parent
        target_artist_dir = collection_root / safe_artist_name
        target_album_dir = target_artist_dir / safe_album_name
        
        # Si le dossier d'album ou le dossier d'artiste a changé de nom (y compris changement purement de casse NTFS)
        if target_artist_dir.resolve() == parent_p.resolve() and target_artist_dir.name != parent_p.name:
            try:
                _rename_dir_case_safe(parent_p, target_artist_dir)
                parent_p = target_artist_dir
                current_dir = parent_p / current_dir.name
                target_album_dir = target_artist_dir / safe_album_name
            except Exception as e:
                logger.warning(f"Renommage casse dossier artiste {parent_p.name} -> {target_artist_dir.name}: {e}")

        if target_album_dir.resolve() != current_dir.resolve() or target_album_dir.name != current_dir.name or target_artist_dir.resolve() != parent_p.resolve():
            target_artist_dir.mkdir(parents=True, exist_ok=True)
            if target_album_dir.resolve() == current_dir.resolve():
                if target_album_dir.name != current_dir.name:
                    try:
                        current_dir = _rename_dir_case_safe(current_dir, target_album_dir)
                    except Exception as e:
                        logger.warning(f"Renommage casse dossier album {current_dir.name} -> {target_album_dir.name}: {e}")
            elif not target_album_dir.exists():
                try:
                    current_dir.rename(target_album_dir)
                    current_dir = target_album_dir
                except Exception as e:
                    logger.warning(f"Déplacement dossier album {current_dir.name} -> {target_album_dir}: {e}")
            else:
                for item in list(current_dir.iterdir()):
                    dest_item = target_album_dir / item.name
                    if not dest_item.exists():
                        try:
                            shutil.move(str(item), str(dest_item))
                        except Exception:
                            pass
                try:
                    if not any(current_dir.iterdir()):
                        current_dir.rmdir()
                except Exception:
                    pass
                current_dir = target_album_dir

            # Nettoyer l'ancien dossier d'artiste s'il est devenu vide
            if parent_p.exists() and parent_p.resolve() != target_artist_dir.resolve():
                try:
                    remaining = [f for f in parent_p.iterdir() if f.name.lower() not in {"desktop.ini", "thumbs.db"}]
                    if not remaining:
                        safe_rmtree(parent_p)
                except Exception:
                    pass
    else:
        # Mode plat temporaire (ex: TEMP_DOWNLOAD_DIR)
        safe_dir_name = sanitize_folder_name(folder_label)
        if safe_dir_name and safe_dir_name != current_dir.name:
            new_dir = current_dir.parent / safe_dir_name
            if new_dir.resolve() == current_dir.resolve() or not new_dir.exists():
                try:
                    current_dir = _rename_dir_case_safe(current_dir, new_dir)
                except Exception as e:
                    logger.warning(f"Renommage dossier {current_dir.name} -> {safe_dir_name}: {e}")

    # Enregistrer ou supprimer le marqueur de playlist selon le mode
    meta_file = current_dir / ".playlist_meta.json"
    if is_playlist:
        try:
            import json
            with open(meta_file, "w", encoding="utf-8") as f:
                json.dump({"is_playlist": True, "playlist_title": final_album}, f)
        except Exception:
            pass
    else:
        if meta_file.exists():
            try:
                meta_file.unlink()
            except Exception:
                pass

    # Enregistrer ou supprimer le marqueur de type d'album (.album_type)
    type_file = current_dir / ".album_type"
    eff_type = custom_album_type
    if not eff_type and is_video_category:
        eff_type = "video"
    if eff_type:
        cat = eff_type.strip().lower()
        if cat in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
            try:
                type_file.write_text("video" if cat == "clip" else cat, encoding="utf-8")
            except Exception as e:
                logger.warning(f"Erreur écriture .album_type : {e}")
        elif cat == "auto" and type_file.exists():
            try:
                type_file.unlink()
            except Exception:
                pass

    # Synchroniser les métadonnées consolidées dans .album_meta.json si présent
    meta_json = current_dir / ".album_meta.json"
    if meta_json.is_file():
        try:
            with open(meta_json, "r", encoding="utf-8") as mf:
                md = json.load(mf)
            if isinstance(md, dict):
                if final_artist:
                    md["artist"] = final_artist
                    md["album_artist"] = final_artist
                if final_album:
                    md["album"] = final_album
                    md["title"] = final_album
                if final_genre:
                    md["genre"] = final_genre
                elif manual_edit and custom_genre is not None:
                    md["genre"] = ""
                if final_year:
                    md["year"] = final_year
                elif manual_edit and custom_year is not None:
                    md["year"] = ""
                md["total_discs"] = total_discs_for_tag if has_multi_disc_folders else 1
                if isinstance(md.get("tracks"), list) and len(md["tracks"]) == len(updated_tracks):
                    for m_trk, u_trk in zip(md["tracks"], updated_tracks):
                        if isinstance(m_trk, dict):
                            m_trk["title"] = u_trk.get("title", m_trk.get("title"))
                            m_trk["artist"] = u_trk.get("artist", m_trk.get("artist"))
                            m_trk["disc_number"] = u_trk.get("disc_number", 1)
                with open(meta_json, "w", encoding="utf-8") as mf:
                    json.dump(md, mf, indent=2, ensure_ascii=False)
        except Exception as e:
            logger.debug(f"Mise à jour .album_meta.json post-retag: {e}")

    dedup_warning_msg = " | ".join(dedup_warnings) if dedup_warnings else None

    # Construire les tables de correspondance de chemins avant/après (y compris déplacement/renommage du dossier)
    old_album_str = str(Path(album_dir).resolve())
    new_album_str = str(current_dir.resolve())
    album_mappings: dict[str, str] = {old_album_str: new_album_str} if old_album_str != new_album_str else {}
    file_mappings: dict[str, str] = {}
    for orig_fp, mid_fp in raw_file_renames:
        orig_str = str(orig_fp.resolve()) if orig_fp.parent.exists() else str(orig_fp)
        try:
            rel_mid = mid_fp.relative_to(album_dir)
            final_fp = current_dir / rel_mid
        except Exception:
            final_fp = current_dir / mid_fp.name
        file_mappings[orig_str] = str(final_fp.resolve()) if final_fp.exists() else str(final_fp)

    resolved_album_type = classify_album_type(
        title=final_album,
        path=new_album_str,
        track_count=len(updated_tracks),
        is_concert=(eff_cat == "concert"),
        is_spectacle=(eff_cat == "spectacle"),
        is_playlist=bool(is_playlist),
        is_video=is_video_category,
    )

    # Nettoyer systématiquement tout éventuel brouillon (.editor_draft.json)
    # puisque les tags viennent d'être enregistrés définitivement sur le disque
    try:
        clear_editor_draft(current_dir)
        if album_dir != current_dir:
            clear_editor_draft(album_dir)
    except Exception:
        pass

    logger.info(
        f"TAGS ENREGISTRÉS | Artiste='{final_artist}' | Album='{final_album}' | "
        f"Année='{final_year}' | Genre='{final_genre}' | Type='{resolved_album_type}' | "
        f"Pistes={len(updated_tracks)} | Dossier='{current_dir.name}'"
    )

    invalidate_album_cache(album_dir)
    invalidate_album_cache(current_dir)

    return {
        "success": True,
        "album": final_album,
        "album_artist": final_artist,
        "year": final_year,
        "genre": final_genre,
        "album_type": resolved_album_type,
        "album_dir": new_album_str,
        "tracks": updated_tracks,
        "file_mappings": file_mappings,
        "album_mappings": album_mappings,
        "is_playlist": is_playlist,
        "warning": dedup_warning_msg
    }
