"""Export transactionnel d'albums temporaires vers la collection / baladeur et suppression sécurisée."""
import contextlib
import gc
import json
import os
import re
import shutil
import stat
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Iterator, Optional

from backend.config import config
from backend.library_indexer import (
    DISC_SUBFOLDER_RE,
    _infer_disc_from_dir_name,
    extract_audio_tags_fast,
    library_indexer,
)
from backend.tagger_pkg.album_info import get_album_info, invalidate_album_cache
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.covers import consolidate_album_cover, sync_album_cover_to_tracks
from backend.tagger_pkg.fs_utils import safe_rmtree, sanitize_path
from backend.tagger_pkg.text_utils import (
    clean_artist_name,
    is_empty_or_na,
    parse_track_filename,
    sanitize_folder_name,
)
from backend.tagger_pkg.uniformize import uniformize_album

VIDEO_MEDIA_EXTENSIONS = {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}
ALL_EXPORT_MEDIA_EXTENSIONS = AUDIO_EXTENSIONS | VIDEO_MEDIA_EXTENSIONS
IMAGE_COVER_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
TEMP_ARTIFACT_SUFFIXES = (".part", ".ytdl", ".tmp", ".temp", ".crdownload")
RESERVED_TEMP_EXPORT_EXCLUDES = {
    "_external",
    "_hors_analyse",
    "updates",
    "previews",
    ".downloading",
    ".cache",
    "cache",
    "_cache",
}


@contextlib.contextmanager
def _suspend_watcher() -> Iterator[None]:
    """Import paresseux de suspend_library_watcher pour éviter tout import circulaire avec library_sync."""
    try:
        from backend.library_sync import suspend_library_watcher
    except Exception:
        yield
        return
    with suspend_library_watcher():
        yield


def _is_reserved_or_hidden_temp_dir(path: Path) -> bool:
    name = path.name
    return name.startswith(".") or name.lower() in RESERVED_TEMP_EXPORT_EXCLUDES


def _is_temp_artifact(item: Path) -> bool:
    name_low = item.name.lower()
    return (
        item.name.startswith(".")
        or any(name_low.endswith(ext) for ext in TEMP_ARTIFACT_SUFFIXES)
        or ".mp4.part" in name_low
        or ".part-" in name_low
    )


def _collect_exportable_media_files(album_dir: Path) -> list[Path]:
    """
    Collecte les fichiers médias valides d'un dossier d'album en incluant
    les sous-dossiers multi-disques (CD 1/, CD 2/, Disc 1/...).
    """
    if not album_dir.exists() or not album_dir.is_dir():
        return []
    media_files: list[Path] = []
    try:
        for item in sorted(album_dir.iterdir(), key=lambda p: p.name.lower()):
            if item.is_file():
                if not _is_temp_artifact(item) and item.suffix.lower() in ALL_EXPORT_MEDIA_EXTENSIONS:
                    media_files.append(item)
            elif item.is_dir() and DISC_SUBFOLDER_RE.match(item.name):
                for sub_item in sorted(item.iterdir(), key=lambda p: p.name.lower()):
                    if sub_item.is_file() and not _is_temp_artifact(sub_item) and sub_item.suffix.lower() in ALL_EXPORT_MEDIA_EXTENSIONS:
                        media_files.append(sub_item)
    except Exception as e:
        logger.debug(f"Erreur collecte médias exportables ({album_dir}): {e}")
    return media_files


def _canonical_disc_key(rel_dir: str) -> str:
    """Normalise l'identifiant de sous-dossier disque ('CD 1', 'Disc 01' -> 'disc:1', racine -> 'root')."""
    clean = (rel_dir or "").strip().strip("/\\")
    if not clean:
        return "root"
    m = DISC_SUBFOLDER_RE.match(clean)
    if m and m.group(1):
        try:
            return f"disc:{int(m.group(1))}"
        except ValueError:
            pass
    return f"disc:{clean.lower()}"


def _normalize_merge_title(raw_title_or_stem: str) -> str:
    """
    Normalise un titre de piste sans numéro ni extension afin de détecter les doublons
    quel que soit le séparateur ('01 Titre' vs '01 - Titre') ou le format ('.mp3' vs '.m4a' vs '.flac').
    """
    if not raw_title_or_stem:
        return ""
    s = str(raw_title_or_stem).strip()
    # Retirer un éventuel préfixe numérique ("01 - ", "01 ", "1-01 ") seulement s'il reste un titre après
    stripped = re.sub(r"^\s*(?:\d{1,2}\s*[-.]\s*)?\d{1,3}(?:\s*[\.\-–—_:]+\s*|\s+)", "", s).strip()
    if stripped:
        s = stripped
    s = s.replace("&", " and ").replace("+", " and ")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.lower()
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _extract_media_identity(filepath: Path, effective_filename: Optional[str] = None) -> tuple[Optional[int], set[str]]:
    """Extrait (track_num, ensemble_de_titres_normalisés) d'un fichier média pour la déduplication merge."""
    fname = effective_filename or filepath.name
    num, parsed_title = parse_track_filename(fname)
    titles: set[str] = set()
    norm_parsed = _normalize_merge_title(parsed_title or Path(fname).stem)
    if norm_parsed:
        titles.add(norm_parsed)
    norm_stem = _normalize_merge_title(Path(fname).stem)
    if norm_stem:
        titles.add(norm_stem)

    if filepath.suffix.lower() in AUDIO_EXTENSIONS and filepath.is_file():
        try:
            tags = extract_audio_tags_fast(filepath)
            tag_title = (tags.get("title") or "").strip()
            if tag_title:
                norm_tag = _normalize_merge_title(tag_title)
                if norm_tag:
                    titles.add(norm_tag)
        except Exception:
            pass
    return (num if (num is not None and num > 0) else None), titles


def _index_existing_dest_media(
    dest_dir: Path,
    use_track_numbers: bool
) -> tuple[set[tuple[str, int]], set[tuple[str, str]], list[Path]]:
    """
    Indexe les pistes déjà présentes dans dest_dir (sous-dossiers CD inclus) :
    - par (disc_key, track_num) si use_track_numbers est True
    - par (disc_key, norm_title)
    Retourne (existing_nums, existing_titles, all_existing_media_paths).
    """
    existing_nums: set[tuple[str, int]] = set()
    existing_titles: set[tuple[str, str]] = set()
    existing_files: list[Path] = []

    if not dest_dir.exists() or not dest_dir.is_dir():
        return existing_nums, existing_titles, existing_files

    def _scan_dir(folder: Path, rel_dir: str) -> None:
        disc_key = _canonical_disc_key(rel_dir)
        try:
            entries = list(folder.iterdir())
        except Exception:
            return
        for f in entries:
            if not f.is_file() or _is_temp_artifact(f):
                continue
            if f.suffix.lower() not in ALL_EXPORT_MEDIA_EXTENSIONS:
                continue
            try:
                if f.stat().st_size <= 0:
                    continue
            except Exception:
                continue
            existing_files.append(f)
            t_num, norm_titles = _extract_media_identity(f)
            if use_track_numbers and t_num is not None:
                existing_nums.add((disc_key, t_num))
            for nt in norm_titles:
                existing_titles.add((disc_key, nt))

    _scan_dir(dest_dir, "")
    try:
        for sub in sorted(dest_dir.iterdir(), key=lambda d: d.name.lower()):
            if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                _scan_dir(sub, sub.name)
    except Exception:
        pass

    return existing_nums, existing_titles, existing_files


def _copy_file_verified_with_retry(src: Path, dst: Path) -> None:
    """
    Copie transactionnelle d'un fichier vers dst (inter-disques / Google Drive) :
    - Écriture dans un fichier temporaire caché dans dst.parent via shutil.copy2
    - Vérification stricte d'existence et de cohérence de taille (> 0 et == taille source)
    - Remplacement atomique os.replace avec courts retries sur PermissionError / WinError 5, 32.
    """
    src_stat = src.stat()
    src_size = src_stat.st_size
    if src_size <= 0:
        raise OSError(f"Fichier source vide ou illisible (0 octet) : '{src.name}'")

    dst.parent.mkdir(parents=True, exist_ok=True)
    delays = (0.05, 0.075, 0.1, 0.15, 0.25)
    tmp_dst = dst.parent / f".{dst.name}.exp_tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    last_err: Optional[Exception] = None

    try:
        for attempt in range(len(delays) + 1):
            try:
                if tmp_dst.exists():
                    try:
                        os.chmod(str(tmp_dst), stat.S_IWRITE)
                        tmp_dst.unlink(missing_ok=True)
                    except Exception:
                        pass

                shutil.copy2(str(src), str(tmp_dst))

                if not tmp_dst.exists():
                    raise OSError(f"Fichier temporaire destination absent après copie : '{tmp_dst.name}'")
                tmp_size = tmp_dst.stat().st_size
                if tmp_size <= 0 or tmp_size != src_size:
                    raise OSError(
                        f"Taille incohérente après copie pour '{src.name}' (attendu={src_size}, écrit={tmp_size})"
                    )

                if dst.exists():
                    try:
                        os.chmod(str(dst), stat.S_IWRITE)
                    except Exception:
                        pass

                os.replace(str(tmp_dst), str(dst))

                if not dst.exists() or dst.stat().st_size != src_size:
                    raise OSError(f"Vérification finale échouée sur '{dst.name}'")

                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if attempt < len(delays):
                    time.sleep(delays[attempt])
                else:
                    raise
            except OSError as exc:
                if getattr(exc, "winerror", None) in (5, 32) and attempt < len(delays):
                    last_err = exc
                    time.sleep(delays[attempt])
                else:
                    raise
        if last_err is not None:
            raise last_err
    finally:
        if tmp_dst.exists():
            try:
                os.chmod(str(tmp_dst), stat.S_IWRITE)
                tmp_dst.unlink(missing_ok=True)
            except Exception:
                pass


def _cleanup_empty_temp_parents(removed_album_dir: Path, temp_root: Optional[Path] = None) -> None:
    """
    Remonte les dossiers parents vidés jusqu'à temp_root sans jamais supprimer
    temp_root lui-même ni aucun dossier réservé (_external, _Hors_Analyse, updates, .downloading).
    """
    try:
        base_temp = (Path(temp_root) if temp_root is not None else Path(config.temp_download_dir)).resolve()
        curr = removed_album_dir.resolve().parent
        while curr != base_temp and curr.is_relative_to(base_temp):
            if _is_reserved_or_hidden_temp_dir(curr):
                break
            if not curr.exists() or not curr.is_dir():
                curr = curr.parent
                continue
            meaningful = [
                f for f in curr.iterdir()
                if f.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}
            ]
            if meaningful:
                break
            if not safe_rmtree(curr):
                break
            curr = curr.parent
    except Exception as e:
        logger.debug(f"Nettoyage parents temp vides ({removed_album_dir}): {e}")


def _collect_allowed_library_roots(target_base_dir: Optional[Path] = None) -> list[Path]:
    """Return resolved music library root directories, strictly excluding temp_download_dir."""
    temp_root: Optional[Path] = None
    try:
        if config.temp_download_dir:
            temp_root = Path(config.temp_download_dir).resolve()
    except Exception:
        temp_root = None

    roots: list[Path] = []
    candidates = [config.library_dir, config.export_dir, target_base_dir]
    for cand in candidates:
        if not cand:
            continue
        try:
            rp = Path(cand).resolve()
        except Exception:
            continue
        if not rp.exists() or not rp.is_dir():
            continue
        if temp_root is not None and (rp == temp_root or rp.is_relative_to(temp_root)):
            continue
        if rp not in roots:
            roots.append(rp)
    return roots


def _is_strictly_inside_roots(path: Path, roots: list[Path]) -> bool:
    try:
        rp = path.resolve()
    except Exception:
        return False
    return any(rp != root and rp.is_relative_to(root) for root in roots)


def _infer_audio_file_disc_number(audio_file: Path, album_dir: Path) -> int:
    """Infer 1-based disc number for an audio file inside an album folder."""
    try:
        if audio_file.parent.resolve() != album_dir.resolve():
            inferred = _infer_disc_from_dir_name(audio_file.parent.name)
            if inferred is not None and inferred >= 1:
                return inferred
    except Exception:
        pass
    try:
        tags = extract_audio_tags_fast(audio_file)
        d_val = tags.get("disc_number")
        if d_val is not None and int(d_val) >= 1:
            return int(d_val)
    except Exception:
        pass
    return 1


def _execute_safe_library_replacement(
    strategy: str,
    replace_target: Optional[dict],
    dest_dir: Path,
    dest_existed_before: bool,
    written_dest_paths: set[Path],
    target_base_dir: Optional[Path],
    artist_hint: str,
    album_hint: str,
    fallback_disc_number: int,
    defer_cache_save: bool = False,
) -> tuple[int, list[str]]:
    """Safely remove replaced library tracks/folders AFTER verified Phase 1 copy.

    Guarantees:
    - Never touches files outside configured library roots.
    - Never deletes any file in ``written_dest_paths`` (case-normalized resolved path).
    - In ``replace_disc`` mode, only deletes old tracks belonging to the target disc number.
    - Updates ``library_indexer`` and invalidates album caches for affected folders.
    """
    if strategy not in ("replace_disc", "replace_album"):
        return 0, []
    if not written_dest_paths:
        return 0, []

    allowed_roots = _collect_allowed_library_roots(target_base_dir=target_base_dir)
    if not allowed_roots:
        return 0, []

    protected_keys = {os.path.normcase(str(p.resolve())) for p in written_dest_paths}
    dest_resolved = dest_dir.resolve()
    dest_key = os.path.normcase(str(dest_resolved))

    explicit_dirs: list[Path] = []
    if isinstance(replace_target, dict):
        for d in (replace_target.get("album_dirs") or []):
            if d:
                explicit_dirs.append(Path(str(d)))
        if replace_target.get("album_dir"):
            explicit_dirs.append(Path(str(replace_target["album_dir"])))

    raw_dirs: list[Path] = list(explicit_dirs)
    if dest_existed_before:
        raw_dirs.append(dest_resolved)

    if not explicit_dirs:
        try:
            from backend.cd_ripper_pkg.service import check_library_duplicates

            t_art = (replace_target or {}).get("artist") if isinstance(replace_target, dict) else None
            t_alb = (replace_target or {}).get("album") if isinstance(replace_target, dict) else None
            dup = check_library_duplicates(
                str(t_art or artist_hint),
                str(t_alb or album_hint),
            )
            for m in dup.get("matches") or []:
                if m.get("album_dir"):
                    raw_dirs.append(Path(str(m["album_dir"])))
        except Exception as exc:
            logger.debug(f"Lookup replacement targets skipped: {exc}")

    # Deduplicate and strictly confine every target directory inside allowed_roots
    target_dirs: list[Path] = []
    seen_dir_keys: set[str] = set()
    for cand in raw_dirs:
        try:
            rp = cand.resolve()
        except Exception:
            continue
        if not rp.exists() or not rp.is_dir():
            continue
        if not _is_strictly_inside_roots(rp, allowed_roots):
            logger.warning(f"Safe replacement refused path outside library roots: {rp}")
            continue
        k = os.path.normcase(str(rp))
        if k not in seen_dir_keys:
            seen_dir_keys.add(k)
            target_dirs.append(rp)

    target_disc_num = max(1, int(fallback_disc_number or 1))
    if isinstance(replace_target, dict) and replace_target.get("disc_number") is not None:
        try:
            d_val = int(replace_target["disc_number"])
            if d_val >= 1:
                target_disc_num = d_val
        except (TypeError, ValueError):
            pass

    removed_tracks = 0
    removed_dirs: list[str] = []

    for old_dir in target_dirs:
        old_key = os.path.normcase(str(old_dir))
        existing_audio = [
            f
            for f in _collect_exportable_media_files(old_dir)
            if f.suffix.lower() in AUDIO_EXTENSIONS
        ]

        for old_file in existing_audio:
            try:
                old_file_res = old_file.resolve()
            except Exception:
                continue
            if not _is_strictly_inside_roots(old_file_res, allowed_roots):
                continue
            if os.path.normcase(str(old_file_res)) in protected_keys:
                continue

            if strategy == "replace_disc":
                f_disc = _infer_audio_file_disc_number(old_file_res, old_dir)
                if f_disc != target_disc_num:
                    continue

            try:
                os.chmod(str(old_file_res), stat.S_IWRITE)
                old_file_res.unlink(missing_ok=True)
                removed_tracks += 1
                # Remove companion .lrc lyrics file if not protected
                lrc_cand = old_file_res.with_suffix(".lrc")
                if lrc_cand.is_file() and os.path.normcase(str(lrc_cand.resolve())) not in protected_keys:
                    try:
                        os.chmod(str(lrc_cand), stat.S_IWRITE)
                        lrc_cand.unlink(missing_ok=True)
                    except Exception:
                        pass
            except Exception as exc:
                logger.warning(f"Impossible de supprimer l'ancienne piste '{old_file_res.name}': {exc}")

        # Clean up emptied CD subfolders
        try:
            for sub in list(old_dir.iterdir()):
                if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name):
                    meaningful = [
                        it
                        for it in sub.iterdir()
                        if it.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}
                    ]
                    if not meaningful and _is_strictly_inside_roots(sub, allowed_roots):
                        safe_rmtree(sub)
        except Exception:
            pass

        # If old_dir is a distinct folder and no audio/media files remain, remove it and clean empty parent
        if old_key != dest_key:
            remaining_media = _collect_exportable_media_files(old_dir)
            if not remaining_media:
                if safe_rmtree(old_dir):
                    removed_dirs.append(str(old_dir))
                    parent_dir = old_dir.parent
                    if _is_strictly_inside_roots(parent_dir, allowed_roots) and parent_dir.is_dir():
                        try:
                            parent_meaningful = [
                                it
                                for it in parent_dir.iterdir()
                                if it.name.lower() not in {"desktop.ini", "thumbs.db", "ehthumbs.db"}
                            ]
                            if not parent_meaningful:
                                safe_rmtree(parent_dir)
                        except Exception:
                            pass
                try:
                    library_indexer.remove_album_by_path(old_dir)
                except Exception as exc:
                    logger.warning(f"Erreur retrait indexotheque pour '{old_dir}': {exc}")
                invalidate_album_cache(old_dir)
            else:
                try:
                    library_indexer.add_or_update_album(old_dir, defer_cache_save=defer_cache_save)
                except Exception as exc:
                    logger.warning(f"Erreur mise a jour indexotheque pour '{old_dir}': {exc}")
                invalidate_album_cache(old_dir)

    if removed_tracks > 0 or removed_dirs:
        try:
            from backend.playback_stats import playback_stats

            playback_stats.prune_missing_files()
        except Exception:
            pass

    return removed_tracks, removed_dirs


def export_album(
    album_dir: Path | str,
    target_base_dir: Optional[Path] = None,
    delete_temp: bool = False,
    custom_album: Optional[str] = None,
    custom_artist: Optional[str] = None,
    custom_year: Optional[str] = None,
    custom_genre: Optional[str] = None,
    custom_tracks: Optional[list] = None,
    is_playlist: Optional[bool] = None,
    is_concert: Optional[bool] = None,
    conflict_policy: Optional[str] = None,
    custom_album_type: Optional[str] = None,
    skip_uniformize: bool = False,
    defer_cache_save: bool = False,
    conflict_strategy: Optional[str] = None,
    replace_target: Optional[dict] = None,
) -> dict:
    """
    Exporte de manière transactionnelle (2 phases) un album finalisé :
    - Phase 1 : copie vérifiée à 100 % vers dest_dir (pause LibraryWatcher, retry verrous Drive, anti-doublons merge).
    - Phase 2 : si copy_errors > 0, conserve 100 % des fichiers sources dans temp_downloads et retourne success=False.
                Uniquement si copy_errors == 0 : purge les anciens médias orphelins (en mode overwrite),
                supprime le dossier source temporaire (si delete_temp=True) et met à jour l'indexothèque.
    """
    if not album_dir or not str(album_dir).strip():
        return {"success": False, "copy_errors": 0, "message": "Dossier d'album source invalide ou vide."}
    p = Path(album_dir)
    if not p.exists() or not p.is_dir():
        return {"success": False, "copy_errors": 0, "message": "Dossier d'album source introuvable."}
    album_dir = p

    with _suspend_watcher():
        should_uniformize = (
            not skip_uniformize
            and bool(
                custom_album
                or custom_artist
                or custom_tracks
                or is_playlist is not None
                or custom_album_type is not None
            )
        )
        if should_uniformize:
            res = uniformize_album(
                album_dir=album_dir,
                custom_album=custom_album,
                custom_artist=custom_artist,
                custom_year=custom_year,
                custom_genre=custom_genre,
                custom_tracks=custom_tracks,
                is_playlist=is_playlist,
                custom_album_type=custom_album_type
            )
            if res.get("success") and res.get("album_dir"):
                album_dir = Path(res["album_dir"])

        info = get_album_info(album_dir)
        tracks = info.get("tracks", [])
        if not tracks:
            return {"success": False, "copy_errors": 0, "message": "Aucun fichier à exporter."}

        has_video_files = any(Path(t["filepath"]).suffix.lower() in VIDEO_MEDIA_EXTENSIONS for t in tracks)
        is_video_folder = (
            has_video_files
            or (bool(custom_album_type) and custom_album_type.lower() in ("video", "clip"))
            or info.get("album_type") == "video"
            or (
                has_video_files
                and (
                    (bool(custom_album_type) and custom_album_type.lower() == "concert")
                    or info.get("album_type") == "concert"
                )
            )
        )
        is_pl = is_playlist if is_playlist is not None else info.get("is_playlist", False)

        raw_art = custom_artist or info.get("album_artist") or ("Various Artists" if is_pl else "Artiste Inconnu")
        clean_art = clean_artist_name(raw_art)
        artist_name = sanitize_folder_name(clean_art)

        raw_alb = custom_album or info.get("album_name") or album_dir.name
        if (
            not custom_album
            and not is_pl
            and clean_art
            and clean_art not in {"Various Artists", "Artiste Inconnu", "Artiste inconnu"}
            and raw_alb.lower().startswith(f"{clean_art.lower()} - ")
        ):
            stripped_alb = raw_alb[len(clean_art) + 3:].strip()
            if stripped_alb:
                raw_alb = stripped_alb
        album_name = sanitize_folder_name(raw_alb)

        eff_policy = (conflict_policy or getattr(config, "smart_export_conflict_policy", "merge")).lower()
        if eff_policy not in {"merge", "overwrite", "distinct"}:
            eff_policy = "merge"

        # Lecture de la strategie de remplacement persistee dans .album_meta.json (Rip CD -> Sas)
        meta_disc_number = 1
        meta_conflict_strategy = "merge"
        meta_replace_target: Optional[dict] = None
        meta_json_path = album_dir / ".album_meta.json"
        if meta_json_path.is_file():
            try:
                meta_raw = json.loads(meta_json_path.read_text(encoding="utf-8"))
                if isinstance(meta_raw, dict):
                    raw_cs = str(meta_raw.get("conflict_strategy") or "merge").strip().lower()
                    if raw_cs in ("merge", "replace_disc", "replace_album"):
                        meta_conflict_strategy = raw_cs
                    if isinstance(meta_raw.get("replace_target"), dict):
                        meta_replace_target = meta_raw.get("replace_target")
                    if meta_raw.get("disc_number") is not None:
                        try:
                            meta_disc_number = max(1, int(meta_raw["disc_number"]))
                        except (TypeError, ValueError):
                            meta_disc_number = 1
            except Exception:
                pass

        eff_strategy = str(conflict_strategy or meta_conflict_strategy or "merge").strip().lower()
        if eff_strategy not in ("merge", "replace_disc", "replace_album"):
            eff_strategy = "merge"
        eff_replace_target = replace_target if isinstance(replace_target, dict) else meta_replace_target

        # En mode remplacement explicite (replace_disc / replace_album), Phase 1 ne doit pas sauter les pistes
        # comme des doublons merge : on copie integralement puis Phase 2 supprime chirurgicalement l'ancien.
        phase1_policy = (
            "overwrite"
            if (eff_strategy in ("replace_disc", "replace_album") and not is_video_folder and album_name != "Singles & Rips")
            else eff_policy
        )

        smart_res = None
        is_smart_active = getattr(config, "smart_export", True) and bool(config.library_dir)
        target_str = str(target_base_dir).strip() if target_base_dir else ""
        lib_str = str(config.library_dir).strip() if config.library_dir else ""
        exp_str = str(config.export_dir).strip() if config.export_dir else ""

        use_smart = (
            not is_video_folder
            and is_smart_active
            and (
                not target_base_dir
                or target_str == lib_str
                or target_str == exp_str
            )
        )

        if use_smart:
            is_single = (album_name == "Singles & Rips")
            smart_res = library_indexer.resolve_smart_export_path(
                artist_name=clean_art,
                album_name=album_name,
                is_single=is_single,
                is_playlist=is_pl,
                conflict_policy=phase1_policy
            )
            dest_dir = Path(smart_res["dest_dir"])
            artist_name = smart_res["artist_folder"]
            album_name = smart_res["album_folder"]
        else:
            if is_video_folder:
                from backend.config import DEFAULT_VIDEO_EXPORT_DIR
                video_root = Path(config.video_export_dir or getattr(config, "video_library_dir", "") or DEFAULT_VIDEO_EXPORT_DIR)
                if not target_base_dir or target_str == lib_str or target_str == exp_str:
                    target_base_dir = video_root
            elif not target_base_dir:
                target_base_dir = Path(config.export_dir)

            clean_target_base = sanitize_path(target_base_dir)

            if is_video_folder:
                is_concert_dest = False
                if is_concert is True or (bool(custom_album_type) and custom_album_type.lower() == "concert"):
                    is_concert_dest = True
                elif is_concert is False or (bool(custom_album_type) and custom_album_type.lower() in ("video", "clip")):
                    is_concert_dest = False
                elif is_concert is None:
                    def _is_long_duration(tr_dur) -> bool:
                        if isinstance(tr_dur, (int, float)):
                            return tr_dur >= 600
                        if isinstance(tr_dur, str) and tr_dur:
                            parts = [int(x) for x in tr_dur.split(":") if x.isdigit()]
                            if len(parts) >= 3 or (len(parts) == 2 and parts[0] >= 10):
                                return True
                        return False

                    is_concert_dest = (
                        "[concert]" in str(album_dir).lower()
                        or "concert" in album_name.lower()
                        or any(_is_long_duration(t.get("duration", 0)) for t in tracks)
                        or any(
                            re.search(
                                r"\b(concert|live|tour|festival|show|session|recital|spectacle|acoustique|unplugged|en\s+public|in\s+concert|full\s+concert|concert\s+complet)\b",
                                t.get("title", ""),
                                re.IGNORECASE
                            )
                            for t in tracks
                        )
                    )

                dest_dir = (clean_target_base / artist_name / "Concerts") if is_concert_dest else (clean_target_base / artist_name)
            elif is_pl and (artist_name in {"Various Artists", "Artiste Inconnu"} or is_empty_or_na(info["album_artist"])):
                dest_dir = clean_target_base / "Various Artists" / album_name
            else:
                dest_dir = clean_target_base / artist_name / album_name

        dest_existed_before = dest_dir.exists()
        dest_dir.mkdir(parents=True, exist_ok=True)

        # Consolidation de la pochette dans le dossier source avant planification de la copie
        consolidate_album_cover(album_dir, embed_in_tracks=False)

        src_resolved = album_dir.resolve()
        dst_resolved = dest_dir.resolve()
        same_dir = (src_resolved == dst_resolved)
        album_contains_dest = (src_resolved in dst_resolved.parents)

        use_track_num_dedup = (not is_video_folder and album_name != "Singles & Rips")
        existing_nums, existing_titles, preexisting_dest_media = _index_existing_dest_media(
            dest_dir,
            use_track_numbers=use_track_num_dedup
        )

        exported_files: list[str] = []
        skipped_existing_files: list[str] = []
        written_dest_paths: set[Path] = set()
        copy_errors = 0
        error_details: list[str] = []

        # ── PHASE 1 : Copie 100 % non destructive et vérifiée (aucun fichier source supprimé ici) ──
        def _copy_item_phase1(item: Path, target_sub_dir: Path, rel_dir: str = "") -> None:
            nonlocal copy_errors
            if _is_temp_artifact(item):
                return

            suffix_low = item.suffix.lower()
            name_low = item.name.lower()

            # Ne jamais exporter de vignettes individuelles par titre (sauf miniature compagnon en mode vidéo)
            if suffix_low in IMAGE_COVER_EXTENSIONS:
                if album_name == "Singles & Rips":
                    return
                if not is_video_folder and name_low not in {"cover.jpg", "folder.jpg"}:
                    return

            target_filename = item.name
            if is_video_folder and suffix_low in VIDEO_MEDIA_EXTENSIONS:
                clean_stem = re.sub(r"^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)", "", item.stem).strip()
                if artist_name and artist_name.strip() and artist_name not in ("Various Artists", "Artiste Inconnu", "Artiste inconnu"):
                    clean_stem = re.sub(
                        r"^" + re.escape(artist_name.strip()) + r"\s*[\-–—\/:|_~]+\s*",
                        "",
                        clean_stem,
                        flags=re.IGNORECASE
                    ).strip()
                target_filename = f"{clean_stem}{suffix_low}"
            elif is_video_folder and suffix_low in IMAGE_COVER_EXTENSIONS and name_low not in {"cover.jpg", "folder.jpg"}:
                clean_stem = re.sub(r"^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)", "", item.stem).strip()
                if artist_name and artist_name.strip() and artist_name not in ("Various Artists", "Artiste Inconnu", "Artiste inconnu"):
                    clean_stem = re.sub(
                        r"^" + re.escape(artist_name.strip()) + r"\s*[\-–—\/:|_~]+\s*",
                        "",
                        clean_stem,
                        flags=re.IGNORECASE
                    ).strip()
                target_filename = f"{clean_stem}{suffix_low}"

            rel_prefix = f"{rel_dir}/" if rel_dir else ""
            target_sub_dir.mkdir(parents=True, exist_ok=True)
            dest_file = target_sub_dir / target_filename

            if dest_file.exists() and dest_file.resolve() == item.resolve():
                written_dest_paths.add(dest_file.resolve())
                exported_files.append(f"{rel_prefix}{item.name}")
                return

            is_media = suffix_low in ALL_EXPORT_MEDIA_EXTENSIONS

            # Déduplication intelligente en mode merge (numéro de piste OU titre normalisé, multi-extensions)
            if phase1_policy == "merge" and not same_dir:
                if is_media:
                    disc_key = _canonical_disc_key(rel_dir)
                    src_num, src_norm_titles = _extract_media_identity(item, effective_filename=target_filename)
                    num_covered = bool(use_track_num_dedup and src_num is not None and (disc_key, src_num) in existing_nums)
                    title_covered = any((disc_key, nt) in existing_titles for nt in src_norm_titles)
                    exact_exists = bool(dest_file.exists() and dest_file.stat().st_size > 0)

                    if num_covered or title_covered or exact_exists:
                        logger.info(
                            f"Smart Export (merge) : Piste déjà couverte conservée sans doublon -> '{rel_prefix}{item.name}'"
                        )
                        if use_track_num_dedup and src_num is not None:
                            existing_nums.add((disc_key, src_num))
                        for nt in src_norm_titles:
                            existing_titles.add((disc_key, nt))
                        skipped_existing_files.append(f"{rel_prefix}{item.name}")
                        exported_files.append(f"{rel_prefix}{item.name}")
                        return
                elif dest_file.exists():
                    try:
                        if dest_file.stat().st_size > 0:
                            skipped_existing_files.append(f"{rel_prefix}{item.name}")
                            exported_files.append(f"{rel_prefix}{item.name}")
                            return
                    except Exception:
                        pass

            try:
                _copy_file_verified_with_retry(item, dest_file)
                written_dest_paths.add(dest_file.resolve())
                exported_files.append(f"{rel_prefix}{item.name}")
                if is_media and phase1_policy == "merge":
                    disc_key = _canonical_disc_key(rel_dir)
                    src_num, src_norm_titles = _extract_media_identity(item, effective_filename=target_filename)
                    if use_track_num_dedup and src_num is not None:
                        existing_nums.add((disc_key, src_num))
                    for nt in src_norm_titles:
                        existing_titles.add((disc_key, nt))
            except Exception as e:
                err_str = f"{rel_prefix}{item.name}: {e}"
                logger.error(f"Échec copie transactionnelle {err_str}")
                error_details.append(err_str)
                copy_errors += 1

        for item in sorted(album_dir.iterdir(), key=lambda x: x.name.lower()):
            if item.is_file():
                _copy_item_phase1(item, dest_dir, rel_dir="")
            elif item.is_dir() and DISC_SUBFOLDER_RE.match(item.name):
                sub_target = dest_dir / item.name
                for sub_item in sorted(item.iterdir(), key=lambda x: x.name.lower()):
                    if sub_item.is_file():
                        _copy_item_phase1(sub_item, sub_target, rel_dir=item.name)

        # ── PHASE 2 : Validation transactionnelle (Rollback logique sur erreur / Commit si 0 erreur) ──
        if copy_errors > 0:
            err_summary = "; ".join(error_details[:3])
            logger.error(
                f"EXPORT INTERROMPU ({copy_errors} erreur(s)) — Dossier source '{album_dir}' intégralement préservé | {err_summary}"
            )
            return {
                "success": False,
                "copy_errors": copy_errors,
                "error": err_summary,
                "message": f"Échec de copie sur {copy_errors} fichier(s) ({err_summary}). Les fichiers sources ont été intégralement conservés dans le dossier temporaire.",
                "export_dir": str(dest_dir.resolve()),
                "artist": artist_name,
                "album": album_name if not is_video_folder else "Vidéos",
                "files_count": len(exported_files),
                "is_video": is_video_folder,
            }

        # Remplacement securise (replace_disc / replace_album) ou purge overwrite
        # Execute UNIQUEMENT apres validation complete de Phase 1 (copy_errors == 0).
        removed_stale_count = 0
        removed_old_dirs: list[str] = []
        if (
            eff_strategy in ("replace_disc", "replace_album")
            and not same_dir
            and not is_video_folder
            and album_name != "Singles & Rips"
        ):
            removed_stale_count, removed_old_dirs = _execute_safe_library_replacement(
                strategy=eff_strategy,
                replace_target=eff_replace_target,
                dest_dir=dest_dir,
                dest_existed_before=dest_existed_before,
                written_dest_paths=written_dest_paths,
                target_base_dir=target_base_dir,
                artist_hint=clean_art,
                album_hint=raw_alb,
                fallback_disc_number=meta_disc_number,
                defer_cache_save=defer_cache_save,
            )
        elif (
            eff_policy == "overwrite"
            and dest_existed_before
            and not same_dir
            and not is_video_folder
            and album_name != "Singles & Rips"
        ):
            for old_media in preexisting_dest_media:
                try:
                    if old_media.exists() and old_media.resolve() not in written_dest_paths:
                        os.chmod(str(old_media), stat.S_IWRITE)
                        old_media.unlink(missing_ok=True)
                        removed_stale_count += 1
                except Exception as e:
                    logger.warning(f"Impossible de purger l'ancienne piste remplacée '{old_media.name}': {e}")

            try:
                for sub in list(dest_dir.iterdir()):
                    if sub.is_dir() and DISC_SUBFOLDER_RE.match(sub.name) and not any(sub.iterdir()):
                        os.chmod(str(sub), stat.S_IWRITE)
                        sub.rmdir()
            except Exception:
                pass

        # Suppression propre du dossier source temporaire uniquement si copy_errors == 0
        if delete_temp and not same_dir and not album_contains_dest and album_dir.exists():
            gc.collect()
            removed_ok = safe_rmtree(album_dir)
            if not removed_ok and album_dir.exists():
                time.sleep(0.15)
                gc.collect()
                safe_rmtree(album_dir)
            if not album_dir.exists():
                _cleanup_empty_temp_parents(album_dir)

        # Propagation idempotente de cover.jpg (y compris déjà 1:1) dans les pistes exportées
        if not is_video_folder and dest_dir.exists():
            try:
                sync_album_cover_to_tracks(
                    dest_dir,
                    force=False,
                    skip_singles_rips=True,
                    strict=False,
                    consolidate=True,
                )
            except Exception as e:
                logger.warning(f"Propagation jaquette post-export ignorée ({dest_dir.name}): {e}")

        # Mise à jour incrémentale immédiate de l'indexothèque
        if not is_video_folder and dest_dir.exists():
            try:
                library_indexer.add_or_update_album(dest_dir, defer_cache_save=defer_cache_save)
            except Exception as e:
                logger.warning(f"Erreur mise à jour indexothèque après export : {e}")
        elif is_video_folder:
            try:
                from backend.video_indexer import video_indexer
                video_indexer.invalidate_cache()
            except Exception:
                pass

        if exported_files:
            logger.info(
                f"EXPORT TERMINÉ | Smart={'OUI' if smart_res else 'NON'} | Politique={eff_policy} | "
                f"Artiste='{artist_name}' | Album='{album_name}' | Fichiers={len(exported_files)} "
                f"(ignorés_doublons={len(skipped_existing_files)}, anciens_purgés={removed_stale_count}) | "
                f"Destination='{dest_dir.resolve()}'"
            )
        else:
            logger.warning(
                f"EXPORT VIDE | Artiste='{artist_name}' | Album='{album_name}' | "
                f"0 fichier copié | Source='{album_dir.name}' | Destination='{dest_dir.resolve()}'"
            )

        invalidate_album_cache(album_dir)
        invalidate_album_cache(dest_dir)

        return {
            "success": True,
            "copy_errors": 0,
            "export_dir": str(dest_dir.resolve()),
            "artist": artist_name,
            "album": album_name if not is_video_folder else "Vidéos",
            "files_count": len(exported_files),
            "skipped_duplicates_count": len(skipped_existing_files),
            "removed_stale_count": removed_stale_count,
            "removed_old_dirs": removed_old_dirs,
            "is_video": is_video_folder,
            "is_smart": bool(smart_res and smart_res.get("is_smart")),
            "conflict": bool(smart_res and smart_res.get("conflict")) or dest_existed_before,
            "conflict_policy": eff_policy,
            "conflict_strategy": eff_strategy,
        }


def export_all_temp_albums(
    temp_base_dir: Path,
    target_base_dir: Optional[Path] = None,
    delete_temp: bool = True,
    conflict_policy: Optional[str] = None
) -> dict:
    """
    Exporte tous les albums présents dans temp_base_dir (Multi-CD inclus) de façon transactionnelle :
    - Respecte strictement les dossiers réservés/cachés (_external, _Hors_Analyse, updates, .downloading, .*).
    - Ne fait AUCUNE purge globale aveugle sur temp_base_dir : seul un album dont l'export a réussi
      avec copy_errors == 0 est retiré de temp_base_dir ; tout album en échec reste intact.
    - Suspend LibraryWatcher sur toute la durée du lot et n'écrit .library_cache.json qu'une seule fois à la fin.
    """
    if not temp_base_dir.exists() or not temp_base_dir.is_dir():
        return {"success": False, "message": "Dossier temporaire introuvable."}

    album_dirs: list[Path] = []
    for item in sorted(temp_base_dir.iterdir(), key=lambda d: d.name.lower()):
        if not item.is_dir() or _is_reserved_or_hidden_temp_dir(item):
            continue
        if _collect_exportable_media_files(item):
            album_dirs.append(item)
        else:
            # Support d'une éventuelle structure à 2 niveaux (temp_downloads / Artiste / Album[/CD 1])
            for sub in sorted(item.iterdir(), key=lambda d: d.name.lower()):
                if sub.is_dir() and not _is_reserved_or_hidden_temp_dir(sub):
                    if _collect_exportable_media_files(sub):
                        album_dirs.append(sub)

    if not album_dirs:
        return {
            "success": False,
            "message": "Aucun album contenant des fichiers audio ou vidéo dans le dossier temporaire."
        }

    is_smart_active = getattr(config, "smart_export", True) and bool(config.library_dir)
    default_audio_target = Path(config.library_dir) if is_smart_active else Path(config.export_dir)
    effective_audio_target = target_base_dir or default_audio_target

    results: list[dict] = []
    audio_indexed_count = 0

    with _suspend_watcher():
        for alb in album_dirs:
            alb_info = get_album_info(alb)
            alb_tracks = alb_info.get("tracks", [])
            alb_is_video = any(Path(t["filepath"]).suffix.lower() in VIDEO_MEDIA_EXTENSIONS for t in alb_tracks)
            effective_target = None if alb_is_video else effective_audio_target
            res = export_album(
                alb,
                target_base_dir=effective_target,
                delete_temp=delete_temp,
                conflict_policy=conflict_policy,
                defer_cache_save=True,
            )
            results.append(res)
            if res.get("success") and not res.get("is_video"):
                audio_indexed_count += 1

        # Persistance unique de .library_cache.json pour tout le lot
        if audio_indexed_count > 0:
            library_indexer.save_cache()

    invalidate_album_cache()

    successful = [r for r in results if r.get("success")]
    failed = [r for r in results if not r.get("success")]
    total_copy_errors = sum(int(r.get("copy_errors", 0) or 0) for r in results)

    logger.info(
        f"EXPORT TOUT TERMINÉ | {len(successful)}/{len(album_dirs)} album(s) exporté(s), "
        f"{len(failed)} échec(s) (copy_errors={total_copy_errors}) | "
        f"Purge ciblée={delete_temp} | Destination de base='{target_base_dir or config.export_dir}'"
    )

    all_ok = len(successful) > 0 and len(failed) == 0
    msg = (
        f"{len(successful)}/{len(album_dirs)} album(s) exporté(s) avec succès."
        if all_ok
        else f"{len(successful)}/{len(album_dirs)} album(s) exporté(s) ; {len(failed)} album(s) en échec conservé(s) dans le dossier temporaire."
    )
    return {
        "success": all_ok,
        "partial_success": len(successful) > 0 and len(failed) > 0,
        "exported_albums_count": len(successful),
        "failed_albums_count": len(failed),
        "copy_errors": total_copy_errors,
        "total_attempted": len(album_dirs),
        "message": msg,
        "details": results,
    }


def delete_temp_album(album_dir: Path) -> dict:
    """Supprime un album du dossier temporaire de travail (en refusant les dossiers réservés)."""
    if album_dir.exists() and album_dir.is_dir():
        if _is_reserved_or_hidden_temp_dir(album_dir):
            return {"success": False, "message": "Dossier réservé protégé contre la suppression."}
        invalidate_album_cache(album_dir)
        success = safe_rmtree(album_dir)
        if success:
            _cleanup_empty_temp_parents(album_dir)
            logger.info(f"SUPPRESSION DOSSIER TEMP | '{album_dir.name}' supprimé avec succès.")
            return {"success": True, "message": "Dossier temporaire supprimé."}
        logger.warning(f"SUPPRESSION DOSSIER TEMP ÉCHOUÉE | Impossible de supprimer '{album_dir.name}'.")
        return {"success": False, "message": "Impossible de supprimer complètement le dossier temporaire."}
    return {"success": False, "message": "Dossier introuvable."}
