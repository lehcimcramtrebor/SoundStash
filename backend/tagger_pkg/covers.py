"""Pochettes : extraction embarquée, consolidation du dossier, normalisation JPEG et intégration via Kid3."""
import hashlib
import json
import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from typing import Dict, Optional
from backend.config import FFMPEG_PATH, KID3_CLI_PATH
from backend.library_indexer import DISC_SUBFOLDER_RE
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger
from backend.tagger_pkg.fs_utils import check_writable_media_files

# Extensions audio vérifiées empiriquement avec kid3-cli (rc=0, pic_count=1, remplacement propre).
# Exclut explicitement les conteneurs vidéo (.mp4, .mkv, .webm) et .ogg (échec kid3-cli rc=1).
COVER_EMBED_EXTENSIONS = {".mp3", ".flac", ".m4a", ".opus", ".wav", ".aac", ".wma"}
_VIDEO_MEDIA_EXTENSIONS = {".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v"}
COVER_STATE_FILENAME = ".cover_embedded_state.json"
_WINDOWS_RETRY_ERRORS = (5, 32, 33)


def _collect_album_audio_files(album_dir: Path) -> list[Path]:
    """Liste les fichiers audio d'un album (racine + sous-dossiers CD N/, hors conteneurs vidéo)."""
    audio_files: list[Path] = []
    if not album_dir.exists() or not album_dir.is_dir():
        return audio_files
    try:
        entries = sorted(album_dir.iterdir(), key=lambda p: p.name.lower())
    except OSError:
        return audio_files
    for entry in entries:
        if entry.is_file():
            ext = entry.suffix.lower()
            if ext in AUDIO_EXTENSIONS and ext not in _VIDEO_MEDIA_EXTENSIONS:
                audio_files.append(entry)
        elif entry.is_dir() and DISC_SUBFOLDER_RE.match(entry.name):
            try:
                sub_entries = sorted(entry.iterdir(), key=lambda p: p.name.lower())
            except OSError:
                continue
            for sub in sub_entries:
                if sub.is_file():
                    ext = sub.suffix.lower()
                    if ext in AUDIO_EXTENSIONS and ext not in _VIDEO_MEDIA_EXTENSIONS:
                        audio_files.append(sub)
    return audio_files


def _atomic_write_json(path: Path, data: dict) -> None:
    """Écriture JSON atomique (.tmp + fsync + os.replace avec court retry Windows)."""
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        delays = (0.05, 0.1, 0.2)
        last_err: Optional[Exception] = None
        for attempt in range(len(delays) + 1):
            try:
                os.replace(str(tmp_path), str(path))
                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if attempt < len(delays):
                    time.sleep(delays[attempt])
            except OSError as exc:
                if getattr(exc, "winerror", None) in _WINDOWS_RETRY_ERRORS and attempt < len(delays):
                    last_err = exc
                    time.sleep(delays[attempt])
                else:
                    raise
        if last_err is not None:
            raise last_err
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _compute_file_sha1(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _rel_track_key(album_dir: Path, af: Path) -> str:
    try:
        return af.resolve().relative_to(album_dir.resolve()).as_posix()
    except Exception:
        return af.name


def _file_sig(af: Path) -> Optional[list[int]]:
    try:
        st = af.stat()
        return [int(st.st_size), int(st.st_mtime_ns)]
    except OSError:
        return None


def _run_kid3_embed_command(files: list[Path], cov_resolved: str, timeout: int) -> tuple[bool, str]:
    cmd = [str(KID3_CLI_PATH), "-c", f'set picture:"{cov_resolved}" ""'] + [str(af.resolve()) for af in files]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip() or f"code retour {proc.returncode}"
            return False, detail
        return True, ""
    except Exception as e:
        return False, str(e)


def embed_cover_with_kid3_detailed(
    audio_files: list[Path],
    cover_path: Path,
    timeout: int = 30,
    strict: bool = False,
) -> dict:
    """
    Intègre une pochette dans des fichiers audio via kid3-cli avec vérification de format,
    contrôle de verrouillage Windows et validation du code retour kid3-cli.
    """
    result = {
        "success": False,
        "error_code": None,
        "message": "",
        "updated": [],
        "locked": [],
        "unsupported": [],
        "failed": [],
    }
    if not audio_files or not cover_path.exists() or not Path(KID3_CLI_PATH).exists():
        result["message"] = "Fichiers audio, pochette ou kid3-cli introuvable."
        return result

    supported_files: list[Path] = []
    for raw_af in audio_files:
        af = Path(raw_af)
        if not af.is_file():
            continue
        ext = af.suffix.lower()
        if ext in _VIDEO_MEDIA_EXTENSIONS:
            continue
        if ext not in COVER_EMBED_EXTENSIONS:
            result["unsupported"].append(af.name)
            logger.warning(
                f"Embarquement de pochette ignoré (format '{ext}' non supporté par kid3-cli) : '{af.name}'"
            )
            continue
        supported_files.append(af)

    if not supported_files:
        if result["unsupported"]:
            result["message"] = f"Format non supporté pour l'embarquement de pochette : {', '.join(result['unsupported'][:3])}."
            result["success"] = False
        else:
            result["success"] = True
        return result

    locked = check_writable_media_files(supported_files)
    if locked:
        time.sleep(0.35)
        locked = check_writable_media_files(supported_files)
    if locked:
        result["locked"] = list(locked)
        logger.warning(f"FILE_LOCKED lors de l'embarquement de pochette ({cover_path.name}) : {locked}")
        if strict:
            result["error_code"] = "FILE_LOCKED"
            result["message"] = (
                f"Impossible d'enregistrer la pochette : le fichier « {locked[0]} » est temporairement "
                "verrouillé par la lecture audio ou une autre application."
            )
            return result

    locked_set = {name.lower() for name in result["locked"]}
    writable_files = [af for af in supported_files if af.name.lower() not in locked_set]
    if not writable_files:
        result["error_code"] = "FILE_LOCKED"
        result["message"] = "Tous les fichiers cibles sont temporairement verrouillés."
        return result

    by_dir: Dict[Path, list[Path]] = {}
    for af in writable_files:
        by_dir.setdefault(af.parent.resolve(), []).append(af)

    cov_resolved = str(cover_path.resolve()).replace('"', '\\"')
    for _, dir_files in by_dir.items():
        ok, detail = _run_kid3_embed_command(dir_files, cov_resolved, timeout=timeout)
        if ok:
            result["updated"].extend(dir_files)
            continue

        logger.warning(f"Erreur intégration pochette kid3-cli ({len(dir_files)} fichier(s)) : {detail}")
        if len(dir_files) > 1 and not strict:
            # Repli fichier par fichier pour ne pas pénaliser tout le lot
            for single_af in dir_files:
                s_ok, s_detail = _run_kid3_embed_command([single_af], cov_resolved, timeout=timeout)
                if s_ok:
                    result["updated"].append(single_af)
                else:
                    result["failed"].append(single_af.name)
                    logger.warning(f"Échec embarquement pochette kid3-cli sur '{single_af.name}' : {s_detail}")
        else:
            for failed_af in dir_files:
                result["failed"].append(failed_af.name)

    has_blocking_issue = bool(result["failed"]) or (strict and bool(result["locked"]))
    if not has_blocking_issue and not result["updated"] and result["unsupported"]:
        result["success"] = False
    else:
        result["success"] = not has_blocking_issue
    return result


def embed_cover_with_kid3(
    audio_files: list[Path],
    cover_path: Path,
    timeout: int = 30,
    strict: bool = False,
) -> bool:
    """Intègre une pochette dans des fichiers audio en groupant par dossier parent pour kid3-cli."""
    return bool(embed_cover_with_kid3_detailed(audio_files, cover_path, timeout=timeout, strict=strict)["success"])


def extract_embedded_cover(audio_file: Path, target_cover_path: Path) -> bool:
    """
    Extrait la jaquette intégrée (embedded picture) d'un fichier audio (.m4a, .mp3, .flac, etc.)
    vers target_cover_path à l'aide de ffmpeg.
    """
    if not audio_file.exists() or not audio_file.is_file():
        return False
    if not Path(FFMPEG_PATH).exists():
        return False
    try:
        target_cover_path.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            str(FFMPEG_PATH),
            "-y",
            "-i", str(audio_file.resolve()),
            "-an",
            "-vcodec", "copy",
            str(target_cover_path.resolve())
        ]
        subprocess.run(cmd, capture_output=True, timeout=8)
        if target_cover_path.exists() and target_cover_path.stat().st_size > 1000:
            logger.info(f"Pochette intégrée extraite avec succès depuis '{audio_file.name}' -> '{target_cover_path.name}' ({target_cover_path.stat().st_size} bytes)")
            return True
        elif target_cover_path.exists():
            target_cover_path.unlink()
    except Exception as e:
        logger.warning(f"Erreur extraction pochette intégrée depuis '{audio_file.name}' : {e}")
    return False


def inspect_embedded_cover_state(
    audio_file: Path,
    expected_cover_sha1: str,
    timeout: int = 6,
) -> tuple[str, Optional[str]]:
    """
    Inspecte la pochette embarquée d'une piste audio via ffmpeg (sans mutagen)
    et compare son SHA-1 exact à expected_cover_sha1.
    Retourne (status, embedded_sha1) où status vaut :
      - 'matches'   : pochette présente et SHA-1 identique à cover.jpg
      - 'different' : pochette présente mais SHA-1 différent
      - 'missing'   : aucune pochette embarquée
      - 'unknown'   : format non supporté ou erreur de lecture ffmpeg
    """
    af = Path(audio_file)
    if not af.is_file() or af.suffix.lower() not in COVER_EMBED_EXTENSIONS:
        return "unknown", None
    if not Path(FFMPEG_PATH).exists():
        return "unknown", None

    cmd = [
        str(FFMPEG_PATH),
        "-v", "error",
        "-i", str(af.resolve()),
        "-an",
        "-map", "0:v:0",
        "-c", "copy",
        "-f", "image2pipe",
        "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout)
    except Exception:
        return "unknown", None

    if proc.returncode == 0 and proc.stdout:
        emb_sha1 = hashlib.sha1(proc.stdout).hexdigest()
        if emb_sha1 == expected_cover_sha1:
            return "matches", emb_sha1
        return "different", emb_sha1

    if not proc.stdout:
        stderr_txt = (proc.stderr or b"").decode("utf-8", errors="replace").lower()
        if proc.returncode == 0 or "matches no streams" in stderr_txt or "does not contain any stream" in stderr_txt:
            return "missing", None

    return "unknown", None


def sync_album_cover_to_tracks(
    album_dir: Path | str,
    force: bool = False,
    target_files: Optional[list[Path]] = None,
    skip_singles_rips: bool = True,
    strict: bool = False,
    consolidate: bool = True,
) -> dict:
    """
    Propage de façon idempotente la jaquette cover.jpg d'un album vers ses pistes audio
    via kid3-cli, en s'appuyant sur .cover_embedded_state.json (SHA-1 de cover.jpg +
    [size, mtime_ns] par piste) et sur inspect_embedded_cover_state() pour éviter toute
    réécriture inutile des pistes déjà conformes ou des pseudo-compilations.
    """
    summary = {
        "success": True,
        "error_code": None,
        "message": "",
        "reason": "",
        "updated": [],
        "skipped": [],
        "locked": [],
        "unsupported": [],
        "failed": [],
    }
    if not album_dir:
        return summary
    p = Path(album_dir)
    if not p.exists() or not p.is_dir():
        return summary

    is_singles_or_playlist = (
        p.name.strip().lower() in {"singles & rips", "singles and rips"}
        or (p / ".playlist_meta.json").is_file()
    )
    if skip_singles_rips and not force and is_singles_or_playlist:
        summary["reason"] = "skipped_heterogeneous"
        return summary

    if consolidate:
        try:
            consolidate_album_cover(p, embed_in_tracks=False)
        except Exception as e:
            logger.debug(f"Consolidation pochette ignorée dans sync_album_cover_to_tracks ({p.name}): {e}")

    cov = p / "cover.jpg"
    if not cov.is_file():
        summary["reason"] = "no_cover"
        return summary

    try:
        cover_sha1 = _compute_file_sha1(cov)
    except OSError as e:
        logger.warning(f"Impossible de lire cover.jpg dans '{p.name}' : {e}")
        return summary

    state_path = p / COVER_STATE_FILENAME
    prev_sha1 = ""
    prev_skip_reason = ""
    prev_files: dict[str, list[int]] = {}
    if state_path.is_file():
        try:
            raw_state = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(raw_state, dict):
                prev_sha1 = str(raw_state.get("cover_sha1") or "")
                prev_skip_reason = str(raw_state.get("skip_reason") or "")
                raw_files = raw_state.get("files")
                if isinstance(raw_files, dict):
                    for k, v in raw_files.items():
                        if isinstance(k, str) and isinstance(v, list) and len(v) == 2:
                            prev_files[k] = [int(v[0]), int(v[1])]
        except Exception:
            prev_sha1 = ""
            prev_skip_reason = ""
            prev_files = {}

    same_cover = (prev_sha1 == cover_sha1)

    # Si l'album a déjà été identifié comme pseudo-compilation pour cette même cover.jpg, ne pas rescanner
    if not force and target_files is None and same_cover and prev_skip_reason == "distinct_track_covers":
        summary["reason"] = "distinct_track_covers"
        return summary

    if target_files is not None:
        candidates = [Path(f) for f in target_files if Path(f).is_file()]
    else:
        candidates = _collect_album_audio_files(p)

    if not candidates:
        return summary

    files_to_embed: list[Path] = []
    matched_existing: dict[str, list[int]] = {}

    if not force and target_files is None and not same_cover:
        # Inspection préalable avant écriture (cas typique d'un ancien album sans state) :
        # évite de réécrire les pistes déjà conformes et protège les pseudo-compilations.
        non_matching_distinct_sha1s: set[str] = set()
        inspected: list[tuple[Path, str, Optional[str]]] = []

        for af in candidates:
            ext = af.suffix.lower()
            if ext in _VIDEO_MEDIA_EXTENSIONS:
                continue
            if ext not in COVER_EMBED_EXTENSIONS:
                summary["unsupported"].append(af.name)
                logger.warning(
                    f"Embarquement de pochette ignoré (format '{ext}' non supporté par kid3-cli) : '{af.name}'"
                )
                continue
            status, emb_sha1 = inspect_embedded_cover_state(af, cover_sha1)
            inspected.append((af, status, emb_sha1))
            if status == "different" and emb_sha1:
                non_matching_distinct_sha1s.add(emb_sha1)

        if len(non_matching_distinct_sha1s) >= 2:
            logger.info(
                f"Rattrapage jaquettes ignoré pour '{p.name}' : "
                f"{len(non_matching_distinct_sha1s)} pochettes embarquées distinctes détectées entre pistes."
            )
            summary["reason"] = "distinct_track_covers"
            summary["skipped"] = [af.name for af, _, _ in inspected]
            try:
                _atomic_write_json(
                    state_path,
                    {"cover_sha1": cover_sha1, "skip_reason": "distinct_track_covers", "files": {}},
                )
            except Exception as e:
                logger.debug(f"Impossible d'écrire {COVER_STATE_FILENAME} dans '{p.name}': {e}")
            return summary

        for af, status, _ in inspected:
            if status == "matches":
                sig = _file_sig(af)
                if sig is not None:
                    matched_existing[_rel_track_key(p, af)] = sig
                summary["skipped"].append(af.name)
            elif status in ("missing", "different"):
                files_to_embed.append(af)
            else:
                summary["failed"].append(af.name)
                logger.warning(f"Inspection pochette impossible pour '{af.name}' (ignoré sans réécriture).")

        if not files_to_embed:
            if matched_existing:
                try:
                    _atomic_write_json(state_path, {"cover_sha1": cover_sha1, "files": matched_existing})
                except Exception as e:
                    logger.debug(f"Impossible d'écrire {COVER_STATE_FILENAME} dans '{p.name}': {e}")
            if summary["unsupported"] and not matched_existing:
                summary["success"] = False
            elif summary["failed"] and not matched_existing:
                summary["success"] = False
            return summary
    else:
        for af in candidates:
            rel_key = _rel_track_key(p, af)
            sig = _file_sig(af)
            if not force and same_cover and sig is not None and prev_files.get(rel_key) == sig:
                summary["skipped"].append(af.name)
                continue
            files_to_embed.append(af)

        if not files_to_embed:
            return summary

    embed_res = embed_cover_with_kid3_detailed(files_to_embed, cov, timeout=30, strict=strict)
    summary["success"] = embed_res["success"]
    summary["error_code"] = embed_res["error_code"]
    summary["message"] = embed_res["message"]
    summary["updated"] = [af.name for af in embed_res["updated"]]
    summary["locked"] = list(embed_res["locked"])
    summary["unsupported"].extend(
        u for u in embed_res["unsupported"] if u not in summary["unsupported"]
    )
    summary["failed"].extend(
        f for f in embed_res["failed"] if f not in summary["failed"]
    )

    if embed_res["updated"] or matched_existing:
        if target_files is not None and same_cover:
            new_files_state = dict(prev_files)
        elif target_files is None and same_cover:
            existing_keys = {_rel_track_key(p, af) for af in candidates}
            new_files_state = {k: v for k, v in prev_files.items() if k in existing_keys}
        else:
            new_files_state = {}

        new_files_state.update(matched_existing)
        for updated_af in embed_res["updated"]:
            rel_key = _rel_track_key(p, updated_af)
            post_sig = _file_sig(updated_af)
            if post_sig is not None:
                new_files_state[rel_key] = post_sig

        if new_files_state:
            try:
                _atomic_write_json(state_path, {"cover_sha1": cover_sha1, "files": new_files_state})
            except Exception as e:
                logger.debug(f"Impossible d'écrire {COVER_STATE_FILENAME} dans '{p.name}': {e}")

    return summary


def consolidate_album_cover(album_dir: Path, embed_in_tracks: bool = True) -> Optional[str]:
    """
    Consolide les pochettes d'un album :
    - S'assure qu'un fichier cover.jpg existe à la racine du dossier d'album.
    - Supprime tous les fichiers images individuels par piste (ex: '01 Titre.jpg', '02 Titre.jpg').
    - Si aucun fichier image n'existe, extrait la jaquette intégrée depuis les pistes audio.
    - Retourne le chemin absolu de la pochette principale.
    """
    if not album_dir.exists() or not album_dir.is_dir():
        return None

    target_cover = album_dir / "cover.jpg"
    images = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}]

    if images and not target_cover.exists():
        for img in images:
            if img.stem.lower() in {"cover", "folder", "thumb", "front"}:
                try:
                    shutil.copy2(str(img), str(target_cover))
                    break
                except Exception:
                    pass
        if not target_cover.exists() and images:
            try:
                shutil.copy2(str(images[0]), str(target_cover))
            except Exception:
                pass

    # Vérifier aussi si des sous-dossiers de disques (CD 1, CD 2...) contiennent une pochette
    if not target_cover.exists():
        for d in album_dir.iterdir():
            if d.is_dir() and DISC_SUBFOLDER_RE.match(d.name):
                sub_imgs = [f for f in d.iterdir() if f.is_file() and f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}]
                if sub_imgs:
                    for img in sub_imgs:
                        if img.stem.lower() in {"cover", "folder", "thumb", "front"}:
                            try:
                                shutil.copy2(str(img), str(target_cover))
                                break
                            except Exception:
                                pass
                    if not target_cover.exists():
                        try:
                            shutil.copy2(str(sub_imgs[0]), str(target_cover))
                        except Exception:
                            pass
                if target_cover.exists():
                    break

    # Vérifier aussi si un dossier frère 'Unknown Album' a une image
    if not target_cover.exists():
        unknown_dir = album_dir.parent / "Unknown Album"
        if unknown_dir.exists() and unknown_dir.is_dir():
            for f in unknown_dir.iterdir():
                if f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                    try:
                        shutil.copy2(str(f), str(target_cover))
                        break
                    except Exception:
                        pass

    # Si toujours aucune jaquette sur disque, extraire la pochette intégrée depuis les pistes audio
    if not target_cover.exists():
        audio_files = _collect_album_audio_files(album_dir)
        for af in audio_files:
            if extract_embedded_cover(af, target_cover):
                break

    # Si toujours aucune jaquette sur disque, chercher s'il y a un fichier vidéo compagnon dans le dossier
    if not target_cover.exists():
        try:
            from backend.video_indexer import VIDEO_EXTENSIONS, extract_thumbnail_from_video, generate_rip_audio_cover
            video_files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in VIDEO_EXTENSIONS]
            for vf in video_files:
                temp_thumb = album_dir / "_temp_video_thumb.jpg"
                if extract_thumbnail_from_video(vf, temp_thumb):
                    art = album_dir.parent.name if album_dir.name.lower() in {"singles & rips", "singles", "singles and rips"} else album_dir.name
                    generate_rip_audio_cover(temp_thumb, target_cover, artist_name=art, subtitle="Single Vidéo")
                    try:
                        temp_thumb.unlink()
                    except Exception:
                        pass
                    break
        except Exception:
            pass

    # Supprimer les images individuelles par piste (garder uniquement cover.jpg / folder.jpg)
    for img in album_dir.iterdir():
        if img.is_file() and img.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
            if img.name.lower() not in {"cover.jpg", "folder.jpg"}:
                try:
                    img.unlink()
                except Exception:
                    pass

    # Phase d'auto-normalisation 1:1 + propagation optionnelle dans les pistes
    if target_cover.exists():
        try:
            normalize_cover_artwork(target_cover, embed_in_tracks=embed_in_tracks)
        except Exception as e:
            logger.debug(f"Erreur normalize_cover_artwork dans consolidate_album_cover: {e}")

    return str(target_cover.resolve()) if target_cover.exists() else None


def normalize_cover_artwork(
    cover_path: Path | str,
    embed_in_tracks: bool = True
) -> bool:
    """
    Détecte et normalise automatiquement les jaquettes présentant des bandes
    latérales (pillarbox 9:16) ou horizontales (letterbox 16:9), typiques des
    téléchargements YouTube, pour les convertir en plein carré 1:1 (Full Bleed).
    Lorsque embed_in_tracks=True, délègue l'embarquement idempotent à
    sync_album_cover_to_tracks() y compris si l'image était déjà carrée 1:1.
    """
    cov = Path(cover_path)
    if not cov.exists() or not cov.is_file():
        return False

    album_dir = cov.parent
    marker = album_dir / ".cover_normalized"
    already_normalized = marker.exists() and marker.stat().st_mtime >= cov.stat().st_mtime
    if already_normalized:
        if embed_in_tracks:
            sync_album_cover_to_tracks(album_dir, force=False, skip_singles_rips=True, strict=False, consolidate=False)
        return False

    try:
        from PIL import Image

        with Image.open(cov) as im:
            w, h = im.size
            if w < 100 or h < 100:
                return False

            # 1. Si déjà carré (tolérance 2px) : aucun recadrage requis,
            # mais on propage tout de même vers les pistes si embed_in_tracks=True.
            if abs(w - h) <= 2:
                try:
                    marker.touch()
                except Exception:
                    pass
                if embed_in_tracks:
                    sync_album_cover_to_tracks(album_dir, force=False, skip_singles_rips=True, strict=False, consolidate=False)
                return False

            square_img = None

            # 2. Cas horizontal / panoramique (w > h, ex: miniatures 16:9 YouTube) :
            # La hauteur h est 100% conservée (y de 0 à h).
            if w > h:
                cx = (w - h) // 2
                square_img = im.crop((cx, 0, cx + h, h))
            else:
                # 3. Cas vertical (h > w) : la hauteur est préservée.
                square_img = im.resize((h, h), Image.Resampling.LANCZOS)

            if square_img is not None:
                if square_img.mode in ("RGBA", "LA", "P"):
                    square_img = square_img.convert("RGB")
                square_img.save(cov, "JPEG", quality=95)
                logger.info(f"Pochette normalisée 1:1 plein carré pour l'album : {album_dir.name}")

                try:
                    marker.touch()
                except Exception:
                    pass

                if embed_in_tracks and Path(KID3_CLI_PATH).exists():
                    sync_res = sync_album_cover_to_tracks(
                        album_dir,
                        force=True,
                        skip_singles_rips=True,
                        strict=False,
                        consolidate=False,
                    )
                    if sync_res.get("updated"):
                        logger.info(
                            f"Tags audio mis à jour avec la pochette 1:1 ({len(sync_res['updated'])} pistes) dans {album_dir.name}"
                        )
                return True

            try:
                marker.touch()
            except Exception:
                pass
            return False

    except Exception as e:
        logger.warning(f"Erreur normalisation jaquette pour {album_dir.name}: {e}")
        return False
