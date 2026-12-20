"""Pochettes : extraction embarquée, consolidation du dossier, normalisation JPEG et intégration via Kid3."""
import shutil
import subprocess
from pathlib import Path
from typing import Optional, Dict
from backend.config import FFMPEG_PATH, KID3_CLI_PATH
from backend.library_indexer import DISC_SUBFOLDER_RE
from backend.tagger_pkg.common import AUDIO_EXTENSIONS, logger


def embed_cover_with_kid3(audio_files: list[Path], cover_path: Path, timeout: int = 30) -> bool:
    """Intègre une pochette dans des fichiers audio en groupant par dossier parent pour kid3-cli."""
    if not audio_files or not cover_path.exists() or not Path(KID3_CLI_PATH).exists():
        return False
    by_dir: Dict[Path, list[Path]] = {}
    for af in audio_files:
        by_dir.setdefault(af.parent.resolve(), []).append(af)
    cov_resolved = str(cover_path.resolve()).replace('"', '\\"')
    ok = True
    for _, dir_files in by_dir.items():
        cmd = [str(KID3_CLI_PATH), "-c", f'set picture:"{cov_resolved}" ""'] + [str(af.resolve()) for af in dir_files]
        try:
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
        except Exception as e:
            ok = False
            logger.warning(f"Erreur intégration pochette kid3-cli : {e}")
    return ok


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
        res = subprocess.run(cmd, capture_output=True, timeout=8)
        if target_cover_path.exists() and target_cover_path.stat().st_size > 1000:
            logger.info(f"Pochette intégrée extraite avec succès depuis '{audio_file.name}' -> '{target_cover_path.name}' ({target_cover_path.stat().st_size} bytes)")
            return True
        elif target_cover_path.exists():
            target_cover_path.unlink()
    except Exception as e:
        logger.warning(f"Erreur extraction pochette intégrée depuis '{audio_file.name}' : {e}")
    return False


def consolidate_album_cover(album_dir: Path) -> Optional[str]:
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
        audio_files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
        if not audio_files:
            for d in album_dir.iterdir():
                if d.is_dir() and DISC_SUBFOLDER_RE.match(d.name):
                    audio_files.extend([f for f in d.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])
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

    # Phase d'auto-normalisation 1:1 : élimine le pillarbox (bandes latérales YouTube) et met à jour les tags
    if target_cover.exists():
        try:
            normalize_cover_artwork(target_cover, embed_in_tracks=True)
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
    Réinjecte la nouvelle pochette 1:1 dans les tags des pistes de l'album via kid3-cli
    pour un affichage optimal et sans marge sur les applications mobiles (CloudBeats).
    """
    cov = Path(cover_path)
    if not cov.exists() or not cov.is_file():
        return False

    album_dir = cov.parent
    marker = album_dir / ".cover_normalized"
    if marker.exists() and marker.stat().st_mtime >= cov.stat().st_mtime:
        return False

    try:
        from PIL import Image

        with Image.open(cov) as im:
            w, h = im.size
            if w < 100 or h < 100:
                return False

            # RÈGLE D'OR ABSOLUE : JAMAIS la hauteur (y: 0 -> h) ne doit être tronquée.
            # Tous les éléments visuels cruciaux (titre, artiste, détails) s'étendent sur toute la hauteur.
            # Seule la largeur (axe horizontal x) est ajustée pour atteindre le format carré 1:1.

            # 1. Si déjà carré (tolérance 2px), aucun traitement : jaquette parfaite
            if abs(w - h) <= 2:
                return False

            square_img = None

            # 2. Cas horizontal / panoramique (w > h, ex: miniatures 16:9 YouTube) :
            # La hauteur h est 100% conservée (y de 0 à h).
            # On découpe le carré centré de dimension h x h, ce qui élimine les bandes latérales
            # tout en préservant l'intégralité du visuel vertical d'origine.
            if w > h:
                cx = (w - h) // 2
                square_img = im.crop((cx, 0, cx + h, h))
            else:
                # 3. Cas vertical (h > w) : la hauteur est sacrée et ne doit pas être coupée.
                # On ajuste la largeur vers h pour un format carré sans aucune perte en haut ni en bas.
                square_img = im.resize((h, h), Image.Resampling.LANCZOS)

            if square_img is not None:
                if square_img.mode in ("RGBA", "LA", "P"):
                    square_img = square_img.convert("RGB")
                square_img.save(cov, "JPEG", quality=95)
                logger.info(f"Pochette normalisée 1:1 plein carré pour l'album : {album_dir.name}")

                if embed_in_tracks and Path(KID3_CLI_PATH).exists():
                    audio_files = [f for f in album_dir.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS]
                    for d in album_dir.iterdir():
                        if d.is_dir() and DISC_SUBFOLDER_RE.match(d.name):
                            audio_files.extend([f for f in d.iterdir() if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS])
                    if audio_files:
                        embed_cover_with_kid3(audio_files, cov)
                        logger.info(f"Tags audio mis à jour avec la pochette 1:1 ({len(audio_files)} pistes) dans {album_dir.name}")

                try:
                    marker.touch()
                except Exception:
                    pass
                return True

            try:
                marker.touch()
            except Exception:
                pass
            return False

    except Exception as e:
        logger.warning(f"Erreur normalisation jaquette pour {album_dir.name}: {e}")
        return False
