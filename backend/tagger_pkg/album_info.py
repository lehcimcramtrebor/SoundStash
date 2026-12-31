"""Analyse d'album (get_album_info), cache mémoire, trous de numérotation et brouillons de l'éditeur."""
import json
import re
from pathlib import Path
from typing import Optional
from backend.genre_service import detect_genre_sync
from backend.library_indexer import DISC_SUBFOLDER_RE
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.text_utils import classify_album_type, clean_artist_name, extract_4digit_year, is_empty_or_na, is_generic_or_empty_genre, parse_track_filename
from backend.tagger_pkg.audio_metadata import get_album_tracks_metadata_batch
from backend.tagger_pkg.covers import consolidate_album_cover


def extract_track_num(track: dict) -> Optional[int]:
    """Extrait le numéro de piste depuis le nom de fichier ou les métadonnées."""
    num, _ = parse_track_filename(track.get("filename", ""))
    if num is not None and num > 0:
        return num
    tn = track.get("track_number")
    if tn:
        m = re.match(r"^(\d+)", str(tn).strip())
        if m:
            val = int(m.group(1))
            if val > 0:
                return val
    return None


def check_track_gaps(tracks: list, expected_total: int = 0) -> tuple[list[int], int]:
    """
    Vérifie s'il y a des trous dans la numérotation des pistes.
    Retourne (liste_des_pistes_manquantes, max_track_num).
    Exemple: pour des pistes 01, 03, 04 -> ([2], 4).
    Prend également en compte expected_total (ex. depuis .album_meta.json)
    ainsi que les Singles/EPs de 2 pistes dont 1 seule piste a réussi.
    """
    try:
        exp_total = max(0, int(expected_total or 0))
    except (TypeError, ValueError):
        exp_total = 0

    if not tracks:
        if 0 < exp_total <= 50:
            return list(range(1, exp_total + 1)), exp_total
        return [], 0

    track_nums = set()
    total_from_meta = 0
    for t in tracks:
        num = extract_track_num(t)
        if num is not None and num > 0:
            track_nums.add(num)
        tn = t.get("track_number", "")
        m = re.match(r"^\d+/(\d+)$", str(tn).strip())
        if m:
            total_from_meta = max(total_from_meta, int(m.group(1)))
        tt = t.get("total_tracks")
        if tt is not None and str(tt).strip().isdigit():
            total_from_meta = max(total_from_meta, int(str(tt).strip()))

    effective_total = max(total_from_meta, exp_total)

    if not track_nums:
        if effective_total > len(tracks) and effective_total <= len(tracks) + 50:
            return list(range(len(tracks) + 1, effective_total + 1)), effective_total
        return [], len(tracks)

    max_num = max(track_nums)
    if effective_total > max_num:
        max_num = effective_total

    # Court-circuit uniquement pour un vrai titre unique (1 piste présente, total attendu <= 1 et numéro <= 1)
    if len(tracks) <= 1 and max_num <= 1:
        return [], len(tracks)

    # Si max_num est disproportionné par rapport au nombre de pistes
    if max_num > len(tracks) + 50:
        return [], len(tracks)

    missing = [n for n in range(1, max_num + 1) if n not in track_nums]
    return missing, max_num


# Cache mémoire haute performance pour get_album_info :
# p_key -> (dir_mtime, file_count, draft_mtime, playlist_meta_mtime, album_meta_mtime, type_mtime, latest_audio_mtime, result_dict)
_ALBUM_INFO_CACHE: dict[str, tuple[float, int, float, float, float, float, float, dict]] = {}


def invalidate_album_cache(album_dir: Optional[Path | str] = None) -> None:
    """
    Invalide le cache mémoire des infos d'albums.
    Si album_dir est fourni, invalide ce dossier et ses sous-dossiers.
    Sinon, vide tout le cache.
    """
    global _ALBUM_INFO_CACHE
    if album_dir is None:
        _ALBUM_INFO_CACHE.clear()
        return
    try:
        p_norm = str(Path(album_dir).resolve()).lower()
        keys_to_remove = [k for k in _ALBUM_INFO_CACHE if k == p_norm or k.startswith(p_norm) or p_norm.startswith(k)]
        for k in keys_to_remove:
            _ALBUM_INFO_CACHE.pop(k, None)
    except Exception:
        _ALBUM_INFO_CACHE.clear()


def get_album_info(album_dir: Path | str) -> dict:
    """Inspecte un dossier d'album ou un fichier média unique et retourne la liste des morceaux et métadonnées globales."""
    if not album_dir or not str(album_dir).strip():
        return {"error": "Chemin d'album invalide ou vide", "tracks": []}

    p = Path(album_dir)
    if not p.exists():
        return {"error": "Dossier ou fichier introuvable", "tracks": []}

    is_single_file_mode = p.is_file()
    if is_single_file_mode:
        album_dir = p.parent
        audio_files = [p]
    else:
        album_dir = p
        audio_files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in (AUDIO_EXTENSIONS | {".avi", ".mov", ".m4v"})]

    p_key = str(p.resolve()).lower()
    try:
        dir_mtime = p.stat().st_mtime
    except Exception:
        dir_mtime = 0.0

    target_dir = p.parent if is_single_file_mode else p
    draft_file = target_dir / ".editor_draft.json"
    draft_mtime = draft_file.stat().st_mtime if draft_file.exists() else 0.0

    meta_file = target_dir / ".playlist_meta.json"
    meta_mtime = meta_file.stat().st_mtime if meta_file.exists() else 0.0

    album_meta_file = target_dir / ".album_meta.json"
    album_meta_mtime = album_meta_file.stat().st_mtime if album_meta_file.exists() else 0.0

    type_marker_file = p.with_suffix(".type") if is_single_file_mode else (target_dir / ".album_type")
    type_mtime = type_marker_file.stat().st_mtime if type_marker_file.exists() else 0.0

    def sort_key(f: Path):
        num, _ = parse_track_filename(f.name)
        return (0, num) if num is not None else (1, f.name.lower())
    
    audio_files.sort(key=sort_key)

    is_multidisc_virtual = False
    if not is_single_file_mode:
        disc_subfolders = [d for d in album_dir.iterdir() if d.is_dir() and DISC_SUBFOLDER_RE.match(d.name)]
        if disc_subfolders:
            is_multidisc_virtual = True
            def disc_k(d: Path):
                m = DISC_SUBFOLDER_RE.match(d.name)
                return int(m.group(1)) if (m and m.group(1)) else 999
            disc_subfolders.sort(key=disc_k)
            for d in disc_subfolders:
                sub_audio = [f for f in d.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                sub_audio.sort(key=sort_key)
                audio_files.extend(sub_audio)

    latest_audio_mtime = 0.0
    if audio_files:
        try:
            latest_audio_mtime = max(f.stat().st_mtime for f in audio_files)
        except Exception:
            pass

    # Vérification ultra-rapide dans le cache mémoire st_mtime (< 0.5ms)
    if p_key in _ALBUM_INFO_CACHE:
        c_entry = _ALBUM_INFO_CACHE[p_key]
        if len(c_entry) == 8:
            c_dmtime, c_count, c_draft_mtime, c_meta_mtime, c_album_meta_mtime, c_type_mtime, c_audio_mtime, cached_data = c_entry
            if (c_dmtime == dir_mtime and c_count == len(audio_files) and 
                c_draft_mtime == draft_mtime and c_meta_mtime == meta_mtime and
                c_album_meta_mtime == album_meta_mtime and c_type_mtime == type_mtime and
                c_audio_mtime == latest_audio_mtime):
                return cached_data

    tracks = get_album_tracks_metadata_batch(audio_files)
    if is_multidisc_virtual:
        for idx, t in enumerate(tracks, start=1):
            if not t.get("track_number") or is_empty_or_na(str(t["track_number"])):
                t["track_number"] = str(idx)
            t["total_tracks"] = str(len(tracks))
    
    valid_albums = [t["album"] for t in tracks if not is_empty_or_na(t["album"])]
    valid_artists = [clean_artist_name(t["artist"]) for t in tracks if not is_empty_or_na(t["artist"])]
    valid_album_artists = [clean_artist_name(t["album_artist"]) for t in tracks if not is_empty_or_na(t["album_artist"])]
    years = [extract_4digit_year(t["year"]) for t in tracks if t["year"]]
    years = [y for y in years if y]
    genres = [t["genre"] for t in tracks if t.get("genre") and not is_generic_or_empty_genre(t["genre"])]

    if is_single_file_mode:
        cover_art = None
        for ext_img in (".jpg", ".jpeg", ".png", ".webp"):
            comp_img = p.with_suffix(ext_img)
            if comp_img.is_file():
                cover_art = comp_img.name
                break
    else:
        cover_art = consolidate_album_cover(album_dir)

    is_playlist_folder = False
    saved_playlist_title = None
    if meta_file.exists():
        try:
            with open(meta_file, "r", encoding="utf-8") as f:
                meta_data = json.load(f)
                is_playlist_folder = bool(meta_data.get("is_playlist"))
                saved_playlist_title = meta_data.get("playlist_title")
        except Exception:
            is_playlist_folder = True
    elif "[playlist]" in album_dir.name.lower() or (len(tracks) > 1 and len(set(valid_albums)) > 1):
        is_playlist_folder = True

    is_video_folder = (
        "[vidéo]" in str(album_dir).lower()
        or "[video]" in str(album_dir).lower()
        or any(f.suffix.lower() in {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"} for f in audio_files)
    )

    if is_playlist_folder:
        if saved_playlist_title and not is_empty_or_na(saved_playlist_title):
            album_name = saved_playlist_title
        elif not is_empty_or_na(album_dir.name):
            clean_name = album_dir.name
            clean_name = re.sub(r'\s*\[(Playlist|Mix|Compilation)\]', '', clean_name, flags=re.IGNORECASE).strip()
            if " - " in clean_name and valid_album_artists:
                top_art = max(set(valid_album_artists), key=valid_album_artists.count)
                parts = clean_name.split(" - ", 1)
                if parts[0].strip().lower() == top_art.lower():
                    clean_name = parts[1].strip()
            album_name = clean_name if not is_empty_or_na(clean_name) else "Playlist"
        else:
            album_name = "Playlist"

        if not re.search(r'\s*\[playlist\]\s*$', album_name, flags=re.IGNORECASE):
            album_name = f"{album_name} [Playlist]"

        if valid_album_artists and any(a not in {"Various Artists", "Artiste inconnu"} for a in valid_album_artists):
            top_alb_art = max(set(valid_album_artists), key=valid_album_artists.count)
            if top_alb_art and top_alb_art not in {"Various Artists", "Artiste inconnu"}:
                album_artist = clean_artist_name(top_alb_art)
            elif valid_artists:
                from collections import Counter
                counts = Counter(valid_artists)
                top_artist, top_count = counts.most_common(1)[0]
                if top_count / len(valid_artists) >= 0.70:
                    album_artist = clean_artist_name(top_artist)
                else:
                    album_artist = "Various Artists"
            else:
                album_artist = "Various Artists"
        elif valid_artists:
            from collections import Counter
            counts = Counter(valid_artists)
            top_artist, top_count = counts.most_common(1)[0]
            if top_count / len(valid_artists) >= 0.70:
                album_artist = clean_artist_name(top_artist)
            else:
                album_artist = "Various Artists"
        else:
            album_artist = "Various Artists"
    else:
        real_albums = [a for a in valid_albums if a not in {"Singles & Rips", "Extrait Vidéo", "Extrait Video", "Vidéos"}]
        if real_albums:
            album_name = max(set(real_albums), key=real_albums.count)
        elif is_video_folder:
            album_name = "Vidéos"
        elif not is_empty_or_na(album_dir.name) and not any(k in album_dir.name.lower() for k in ["[audio rip]", "[rip]", "[extrait vidéo]", "[extrait video]"]):
            album_name = album_dir.name
        else:
            album_name = "Singles & Rips"

        if valid_album_artists:
            album_artist = max(set(valid_album_artists), key=valid_album_artists.count)
        elif valid_artists:
            album_artist = max(set(valid_artists), key=valid_artists.count)
        else:
            album_artist = "Artiste inconnu"
        album_artist = clean_artist_name(album_artist)

    year = max(set(years), key=years.count) if years else ""
    # Prioriser un genre culturel spécifique (ex: Variété française) s'il est présent aux côtés de genres génériques (Pop)
    if genres:
        specific_genres = [g for g in genres if g.lower() not in {"pop", "rock", "alternatif", "alternative"}]
        if specific_genres:
            genre = max(set(specific_genres), key=specific_genres.count)
        else:
            genre = max(set(genres), key=genres.count)
    else:
        genre = ""

    if not genre and not is_playlist_folder and album_name not in {"Singles & Rips", "Extrait Vidéo", "Vidéos"}:
        auto_alb_g = detect_genre_sync(album_artist, album_name, is_album=True)
        if not auto_alb_g and tracks:
            auto_alb_g = detect_genre_sync(album_artist, tracks[0].get("title", ""), is_album=False)
        if auto_alb_g:
            genre = auto_alb_g
    elif not genre and is_playlist_folder and album_artist and album_artist not in {"Various Artists", "Artiste inconnu"}:
        auto_alb_g = detect_genre_sync(album_artist, "", is_album=False)
        if auto_alb_g:
            genre = auto_alb_g

    # Alignement de repli avec .album_meta.json si présent (sans jamais écraser un tag audio déjà écrit sur disque)
    meta_expected_total = 0
    meta_conflict_strategy = "merge"
    meta_replace_target = None
    if album_meta_file.exists():
        try:
            with open(album_meta_file, "r", encoding="utf-8") as amf:
                amd = json.load(amf)
            if isinstance(amd, dict):
                raw_cs = str(amd.get("conflict_strategy") or "merge").strip().lower()
                if raw_cs in ("merge", "replace_disc", "replace_album"):
                    meta_conflict_strategy = raw_cs
                if isinstance(amd.get("replace_target"), dict):
                    meta_replace_target = amd.get("replace_target")
                if amd.get("year") and not year:
                    year = str(amd["year"]).strip()
                if amd.get("genre") and (not genre or is_generic_or_empty_genre(genre)):
                    genre = str(amd["genre"]).strip()
                if amd.get("artist") and (not album_artist or album_artist in ("Artiste inconnu", "Various Artists")):
                    album_artist = clean_artist_name(str(amd["artist"]).strip())
                meta_alb_title = str(amd.get("album") or amd.get("title") or "").strip()
                if (
                    meta_alb_title
                    and not is_playlist_folder
                    and not is_video_folder
                    and not is_single_file_mode
                    and not real_albums
                ):
                    album_name = meta_alb_title
                meta_tracks = amd.get("tracks")
                raw_expected = amd.get("total_tracks") or (len(meta_tracks) if isinstance(meta_tracks, list) else 0)
                if raw_expected:
                    try:
                        meta_expected_total = max(0, int(raw_expected))
                    except (TypeError, ValueError):
                        meta_expected_total = 0
        except Exception:
            pass

    # Tri multi-disques canonique (disc_number, track_number, filename) et détection multi-disques
    has_disc_subdirs = any(
        DISC_SUBFOLDER_RE.match(Path(t["filepath"]).parent.name)
        for t in tracks
        if t.get("filepath") and Path(t["filepath"]).parent != album_dir
    )
    distinct_discs = {int(t.get("disc_number") or 1) for t in tracks}
    max_disc_num = max(distinct_discs, default=1)
    max_disc_tot = max((int(t.get("disc_total") or 1) for t in tracks), default=1)
    is_multi_disc = bool(
        has_disc_subdirs
        or len(distinct_discs) > 1
        or max_disc_num > 1
        or max_disc_tot > 1
    )
    if is_multi_disc:
        eff_disc_tot = max(max_disc_num, max_disc_tot, len(distinct_discs))
        for t in tracks:
            t["disc_number"] = max(1, int(t.get("disc_number") or 1))
            t["disc_total"] = max(t["disc_number"], eff_disc_tot)
        tracks.sort(key=lambda t: (int(t.get("disc_number") or 1), extract_track_num(t) or 999, (t.get("filename") or "").lower()))

    missing_tracks, max_track = ([], len(tracks)) if is_multi_disc else check_track_gaps(tracks, expected_total=meta_expected_total)
    warning = None
    if missing_tracks and not is_playlist_folder and not is_single_file_mode:
        missing_str = ", ".join(f"{n:02d}" for n in missing_tracks)
        warning = f"Pistes manquantes détectées ({len(missing_tracks)}) : {missing_str}. L'album ou la playlist semble incomplet sur la source."

    editor_draft = None
    if draft_file.exists():
        try:
            with open(draft_file, "r", encoding="utf-8") as df:
                editor_draft = json.load(df)
        except Exception as e:
            logger.warning(f"Lecture .editor_draft.json: {e}")

    is_concert = False
    is_spectacle = False
    if is_video_folder:
        from backend.video_categories import classify_video_category, parse_duration_seconds
        max_dur_sec = max((parse_duration_seconds(tr.get("duration", 0)) for tr in tracks), default=0.0)
        combined_titles = " ".join(
            [album_dir.name] + [str(tr.get("title") or "") for tr in tracks]
        ).strip()
        target_vid_path = p if is_single_file_mode else album_dir
        video_cat = classify_video_category(
            path=target_vid_path,
            text=combined_titles,
            duration_sec=max_dur_sec,
            mode="export",
        )
        is_concert = (video_cat == "concert")
        is_spectacle = (video_cat == "spectacle")

    if is_single_file_mode:
        album_name = p.stem
        if tracks:
            album_artist = tracks[0].get("artist") or "Artiste inconnu"
            year = tracks[0].get("year") or ""
            genre = tracks[0].get("genre") or ""

    # Détection ou lecture du type d'album (Auto vs Manuel)
    target_check_dir = p.parent if is_single_file_mode else album_dir
    manual_type = None
    if is_single_file_mode:
        type_file_single = p.with_suffix(".type")
        if type_file_single.exists():
            try:
                val = type_file_single.read_text(encoding="utf-8").strip().lower()
                if val in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
                    manual_type = "video" if val == "clip" else val
            except Exception:
                pass

    if not manual_type:
        type_file = target_check_dir / ".album_type"
        if type_file.exists():
            try:
                val = type_file.read_text(encoding="utf-8").strip().lower()
                if val in ("album", "single", "rip", "playlist", "concert", "spectacle", "video", "clip"):
                    manual_type = "video" if val == "clip" else val
            except Exception:
                pass

    if manual_type == "concert":
        is_concert = True
        is_spectacle = False
        is_playlist_folder = False
    elif manual_type == "spectacle":
        is_spectacle = True
        is_concert = False
        is_playlist_folder = False
    elif manual_type == "video":
        is_concert = False
        is_spectacle = False
        is_playlist_folder = False
    elif manual_type == "playlist":
        is_playlist_folder = True
    elif manual_type in ("album", "single", "rip") and not meta_file.exists():
        is_playlist_folder = False

    detected_type = manual_type or classify_album_type(
        title=album_name,
        path=str(p if is_single_file_mode else target_check_dir),
        track_count=len(tracks),
        is_concert=is_concert,
        is_spectacle=is_spectacle,
        is_playlist=is_playlist_folder,
        is_video=is_video_folder
    )

    result_info = {
        "album_dir": str(p.resolve()) if is_single_file_mode else str(album_dir.resolve()),
        "is_single_file": is_single_file_mode,
        "album_name": album_name,
        "album_artist": album_artist,
        "year": year,
        "genre": genre,
        "total_tracks": len(tracks),
        "max_track": max_track,
        "is_multi_disc": is_multi_disc,
        "disc_total": max(max_disc_num, max_disc_tot) if is_multi_disc else 1,
        "missing_tracks": [] if (is_playlist_folder or is_single_file_mode) else missing_tracks,
        "warning": warning,
        "cover_art": cover_art,
        "tracks": tracks,
        "is_playlist": is_playlist_folder,
        "is_video": is_video_folder,
        "is_concert": is_concert,
        "is_spectacle": is_spectacle,
        "album_type": detected_type,
        "is_manual_type": bool(manual_type),
        "manual_type": manual_type,
        "editor_draft": editor_draft,
        "conflict_strategy": meta_conflict_strategy,
        "replace_target": meta_replace_target,
    }
    _ALBUM_INFO_CACHE[p_key] = (dir_mtime, len(audio_files), draft_mtime, meta_mtime, album_meta_mtime, type_mtime, latest_audio_mtime, result_info)
    return result_info


def save_editor_draft(album_dir: Path, draft: dict) -> dict:
    if not album_dir.exists() or not album_dir.is_dir():
        return {"success": False, "message": f"Dossier {album_dir} introuvable"}
    draft_file = album_dir / ".editor_draft.json"
    try:
        with open(draft_file, "w", encoding="utf-8") as df:
            json.dump(draft, df, ensure_ascii=False, indent=2)
        invalidate_album_cache(album_dir)
        return {"success": True}
    except Exception as e:
        logger.warning(f"Erreur écriture .editor_draft.json: {e}")
        return {"success": False, "message": str(e)}


def clear_editor_draft(album_dir: Path) -> dict:
    draft_file = album_dir / ".editor_draft.json"
    if draft_file.exists():
        try:
            draft_file.unlink()
        except Exception as e:
            logger.warning(f"Suppression .editor_draft.json: {e}")
    invalidate_album_cache(album_dir)
    return {"success": True}
