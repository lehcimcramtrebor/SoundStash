# Architecture Backend — SoundStash (v6.2.0)

> Document de référence couvrant le serveur FastAPI, les 22 modules Python, le pipeline d'acquisition `yt-dlp` / Innertube / Kid3-CLI, la vérité Tag-First, l'édition atomique et le catalogue des routes HTTP / WebSocket.

---

## 1. Cycle de Vie Runtime & Configuration (`backend/config.py`)

### Lancement & Rechargement
```text
main.js (Electron) → spawn python_runtime/python.exe -m uvicorn backend.app:app --port 8000
```
- Le runtime embarqué est `python_runtime/python.exe`.
- Toute modification de `backend/*.py` nécessite un **redémarrage complet de l'application Electron** pour être prise en compte.
- Au démarrage (`@app.on_event("startup")`), FastAPI initialise la surveillance disque (`LibraryWatcher`, `VideoWatcher`), le rattrapage de pochettes (`_startup_cover_healing`), l'auto-update en arrière-plan de `yt-dlp` (`background_startup_check`) et le pré-indexeur radio différé de 6 s (`init_stations_cache_worker`).
- À l'arrêt (`@app.on_event("shutdown")` et `/api/system/graceful-shutdown`), `radio_manager.stream_manager.stop()` et les watchers sont arrêtés proprement.

### Résolution Portable de `CONFIG_DIR` & Binaires
- **Mode développement** (`_is_packaged == False`) : `CONFIG_DIR = PROJECT_ROOT`.
- **Mode packagé** (`resources`, `app.asar.unpacked`, dossier temp ou variable `SOUNDSTASH_CONFIG_DIR`) : `CONFIG_DIR = %APPDATA%\SoundStash` (fallback `~/.soundstash`), avec migration automatique depuis `PROJECT_ROOT/config.json` si absent.
- **Variables d'environnement de surcharge** : `SOUNDSTASH_PROJECT_ROOT`, `SOUNDSTASH_CONFIG_DIR`, `SOUNDSTASH_CONFIG_FILE`, `SOUNDSTASH_TEMP_DIR`, `SOUNDSTASH_CACHE_DIR` (anciens préfixes `STASH_*` / `YTM_*` encore acceptés).
- **Stockage Portable de Collection (`<library_dir>/.soundstash/`) & Écritures Atomiques** :
  - Dès que `library_dir` est renseigné et pointe vers un dossier existant (`get_portable_storage_dir()`), SoundStash stocke automatiquement les données utilisateur portables dans `<library_dir>/.soundstash/` :
    - `.soundstash/playlists/*.json` (`get_effective_playlists_dir()`)
    - `.soundstash/playback_stats.json` (`get_effective_stats_file()`)
    - `.soundstash/radios.json` (`get_effective_radios_file()`)
  - **Migration 100 % non destructive (`ensure_portable_storage_migrated()`)** : copie initiale depuis `CONFIG_DIR` uniquement si la cible est absente dans `.soundstash/` (ne supprime ni ne déplace jamais les fichiers de `CONFIG_DIR`, et n'écrase jamais un `.soundstash/` existant sur un nouveau PC).
  - **Chemins relatifs multi-PC (`to_portable_path` / `from_portable_path`)** : sérialise les pistes et paramètres `?path=...` sous forme `@library/<chemin/relatif>` et `@video/<chemin/relatif>` sur disque tout en hydratant les chemins locaux absolus en mémoire et dans les réponses API.
  - **Écriture atomique compatible Google Drive (`atomic_write_json`)** : écriture `.tmp` dans le même répertoire + `flush()` + `os.fsync()` + `os.replace()` avec retry court (50–150 ms) sur `PermissionError` / verrou transitoire Win32.
  - **Rechargement à chaud (`sync_portable_storage_managers()`)** : déclenché au démarrage et lors de toute modification de `library_dir` / `video_library_dir` (`POST /api/config`, `POST /api/library/scan`, `POST /api/app/reset`) sans redémarrer le backend.
  - **Données machine conservées en local dans `CONFIG_DIR`** : `config.json`, `cookies.txt`, `cookies_status.json`, `stations_cache/`, `.sync_fingerprint.json`, `.cache/previews/`, `video_thumbs/`.
- **Cookies YouTube** : `get_effective_cookies_file()` vérifie dans l'ordre `config.cookies_file`, `COOKIES_FILE` (`CONFIG_DIR / "cookies.txt"`), puis `_resolve_user_data_dir() / "cookies.txt"`.
- **Priorité absolue aux outils embarqués (`bin/`)** via `resolve_tool()` : `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `kid3/kid3-cli.exe` (repli sur `PATH` si absent).

### Champs Clés de `AppConfig`
| Clé | Défaut | Rôle |
| :--- | :--- | :--- |
| `temp_download_dir` | `temp_downloads/` | Sas temporaire d'acquisition et d'édition avant export. |
| `export_dir` | `~/Desktop/Musique SoundStash` | Destination audio par défaut. |
| `video_export_dir` | `~/Desktop/Vidéos SoundStash` | Destination vidéos/clips MP4 (toujours séparée de la musique). |
| `library_dir` / `video_library_dir` | `None` | Collection maître audio / vidéo surveillée. |
| `smart_export` / `smart_export_conflict_policy` | `True` / `"merge"` | Export intelligent vers `library_dir` (`"merge"`, `"distinct"`, `"overwrite"`). |
| `default_format` / `default_quality` / `default_video_quality` | `"m4a"` / `"auto"` / `"1080p"` | Profils audio et vidéo (`2160p`, `1440p`, `1080p`, `720p`, `best`). |
| `auto_retag` / `clean_titles` / `naming_pattern` | `True` / `True` / `"{track:02d} {title}"` | Retaggage Kid3 et formatage des fichiers. |
| `delete_temp_after_export` / `auto_sync_videos` | `True` / `True` | Purge post-export individuel et synchro vidéo. |
| `cooldown_album` / `cooldown_single` | `30` / `10` (s) | Pauses anti rate-limit YouTube entre tâches. |
| `minimize_to_tray_on_close` / `minimize_to_tray_on_minimize` | `True` / `True` | Comportement Systray. |
| `start_in_fullscreen` / `audio_fader_enabled` / `audio_fader_duration` | `True` / `True` / `0.5` | Démarrage F11 et fondu audio. |
| `auto_update_yt_dlp` / `auto_check_app_updates` | `True` / `True` | Mises à jour auto `yt-dlp` (cooldown 24h) et SoundStash. |
| `cookies_file` / `max_audio_quality_when_signed` | `None` / `True` | Session YouTube et priorité flux AAC 256 kbps (`itag 141`). |
| `language` | `"auto"` | Langue d'interface (`"auto"`, `"fr"`, `"en"`). |
| `radio_country_codes` | `["FR","BE","CH","CA","GB","US"]` | Ordre et pré-indexation des pilules pays Radios Web. |

---

## 2. Cartographie des Modules Python (`backend/` & `backend/routers/`)

| Module | Lignes | Responsabilité |
| :--- | ---: | :--- |
| `backend/app.py` | 171 | Point d'entrée FastAPI épuré (`startup`/`shutdown`, `render_index_html()` assemblant `frontend/partials/*.html` sur `GET /`, montage des 9 routeurs `APIRouter`, `/ws/logs`, `NoCacheStaticFiles`). |
| `backend/ws_manager.py` | 138 | `ConnectionManager`, singleton `ws_manager`, `set_main_loop()`, dispatchers WebSocket & `silence_winerror_10054`. |
| `backend/schemas.py` | 327 | 55 modèles Pydantic `BaseModel` partagés entre les routeurs. |
| `backend/deps.py` | 219 | Helpers et constantes transverses (`AUDIO_MIME_TYPES`, `_is_safe_audio_path`, `_validate_public_http_url`, `_serve_cover_file`, `_build_cover_url`, `_scan_albums_in_dir`, `_is_tag_valid`). |
| `backend/routers/*.py` | 4 638 | 9 routeurs métier : `system_router.py` (619 l.), `search_download_router.py` (382 l.), `streaming_covers_router.py` (967 l.), `workshop_albums_router.py` (1 000 l.), `library_collection_router.py` (1 038 l.), `videos_router.py` (231 l.), `playlists_stats_router.py` (160 l.), `radio_router.py` (171 l.), `exporter_router.py` (69 l.). |
| `backend/tagger.py` | 98 | **Façade de compatibilité** : ré-exporte les 62 symboles historiques depuis le package `backend/tagger_pkg/` (11 modules, voir §3.3). Les appelants gardent `from backend.tagger import ...`. |
| `backend/library_indexer.py` | 2 061 | Indexation disque et cache `.library_cache.json`, agrégation multi-CDs, suggestions de tags, recherche catalogue. |
| `backend/ytm_client.py` | 1 660 | Client YouTube Music Innertube (`WEB_REMIX`), recherche, pagination, discographie officielle, inspection albums/playlists. |
| `backend/collection_editor.py` | 1 608 | Moteur atomique d'édition/déplacement/réordonnancement/suppression cascade de la collection sous `_sync_mutation_guard()`. |
| `backend/radio_manager.py` | 1 547 | Streaming radios web (`RadioStreamManager`), buffer circulaire RAM 30 min, démultiplexeur ICY, bouquets de marques, cache pays Radio Browser. |
| `backend/library_sync.py` | 1 372 | Vérité Tag-First, réconciliation disque ↔ tags (`_sync_lock`), `LibraryWatcher` temps réel, `.sync_fingerprint.json`. |
| `backend/playlist_manager.py` | 1 140 | Playlists utilisateur mixtes (audio + vidéo), Smart Playlists, pochettes vectorielles, `remap_file_paths` / `remove_paths`. |
| `backend/downloader.py` | 1 018 | File d'attente `DownloadManager`, appel direct `yt-dlp`, lecture chunks 4096 o, détection dossier 5 étapes, diagnostics défis JS. |
| `backend/exporter.py` | ~890 | Exporteur multimédia multi-thread (`ThreadPoolExecutor`, 12 workers), transcodage FFmpeg, estimation d'espace, résolution playlists hybrides (audio + vidéo) & dédoublonnage par chemin normalisé. |
| `backend/library_curator.py` | 514 | Audit de santé collection (Topic, jaquettes, graphies), Gap Finder discographique, harmonisation. |
| `backend/video_indexer.py` | 507 | Indexation des clips 16:9 et concerts (`video_library_dir` / `video_export_dir`), miniatures anti-écran noir. |
| `backend/cover_restorer.py` | 463 | Restauration asynchrone par lot des pochettes manquantes. |
| `backend/library_migrator.py` | 409 | Détection et exécution de migration/rapatriement de bibliothèque. |
| `backend/video_sync.py` | 346 | Surveillance et réconciliation du dossier vidéo (`VideoWatcher`). |
| `backend/playback_stats.py` | 294 | Statistiques d'écoute (`playback_stats.json`), top titres, `remap_file_paths` / `remove_paths`. |
| `backend/local_mix.py` | 530 | Moteur de recommandation **Mix local** 100 % hors-ligne : 3 profils (`faithful`, `balanced`, `rediscovery`), 12 familles de genres, plafond artiste, tirage pondéré top 18, repli progressif 4 paliers et motifs `reason`. |
| `backend/config.py` | 280 | Chemins, résolution portable `CONFIG_DIR`, binaires `bin/`, `AppConfig`, `cookies.txt`. |
| `backend/genre_service.py` | 252 | Détection et résolution des genres via API Apple Music / iTunes (remplace les tags génériques `"Music"`). |
| `backend/app_updater.py` | 245 | Vérification GitHub Releases, normalisation SemVer `parse_semver()`, résolution dynamique `backend/version.json`. |
| `backend/tool_updater.py` | 186 | Auto-update `yt-dlp` (cooldown 24h) avec anti-régression `_parse_version_tuple()`. |
| `backend/logger.py` | 134 | Logger centralisé rotatif `logs/soundstash.log`. |
| `backend/__init__.py` | 1 | Marqueur de package (+ `backend/version.json` géré par `scripts/afterPack.js`). |

---

## 3. Pipeline Innertube → `yt-dlp` → Kid3-CLI

### 3.1 Recherche & Discrimination Innertube (`backend/ytm_client.py`)
- **Album officiel vs Playlist** : les identifiants `OLAK` / `MPREb_` sont toujours des albums/EPs/singles officiels (jamais convertis en playlist utilisateur `PL...`).
- **Sous-types déterministes** : réconciliation du tag officiel `/youtubei/v1/browse` (`Album`, `EP`, `Single`) avec le nombre de pistes (`1–3 = single`, `4–6 = ep`, `≥ 7 = album`).
- **Recherche par artiste** : en filtre `album`, sondage parallèle de l'artiste et fusion de sa discographie officielle (`browse_artist_discography(..., enrich=False)`).
- **Carte principale** : `_parse_music_card_shelf` extrait prioritairement les chaînes d'artistes (`UC...`) avant les Mix/Radio (`RDAOni...`).
- **Protection des Lives audio** : les pistes officielles `MUSIC_VIDEO_TYPE_ATV` (ou tag `"Titre"`) contenant `"Live"` ou ≥ 20 min restent `type="audio"` (jamais mutées en vidéo).
- **Qualité & Scoring** : miniatures promues en `544x544` (`_upgrade_ytm_thumbnail`) ; pénalité `-35.0` sur les albums tribute/karaoké/8-bit non sollicités.

### 3.2 Téléchargement `yt-dlp` (`backend/downloader.py` & `backend/tool_updater.py`)
- **Exécution sécurisée** : appel direct via `asyncio.create_subprocess_exec` (plus de shell `.bat`), avec `--windows-filenames`, `--newline` et modèle `-o` déterministe basé sur `custom_album` / `custom_artist`.
- **Préservation des featurings** : `--parse-metadata` évalue `%(artist,creator,channel,uploader)s:%(artist)s` **avant** `%(title)s:%(artist)s - %(title)s` afin de ne jamais écraser l'artiste natif par le nom de la chaîne (`- Topic`).
- **Qualité audio & cookies** : dès qu'un `cookies.txt` valide existe, priorité au flux natif haute fidélité **AAC 256 kbps (`itag 141`)** ; sinon mode anonyme avec pauses anti rate-limit (`cooldown_album=30s`, `cooldown_single=10s`).
- **Métadonnées album** : appel proactif de `browse_ytm_innertube(browse_id)` pour albums/EPs/singles officiels et playlists, générant `.album_meta.json` (tracklist officielle, durées, artistes, année, pochette HD).
- **Lecture stdout temps réel** : chunks de **4 096 octets** découpés sur `[\r\n]` pour capter instantanément les `\r` de progression (`percent`, `speed`, `eta`, `item_current`, `item_total`) et diffuser via WebSocket `"log"`.
- **Détection du dossier album post-download (5 étapes)** :
  1. `custom_album` exact (sanitisé) contenant des fichiers audio ;
  2. `custom_album` sans suffixe `[Playlist]` ;
  3. correspondance partielle par mots-clés (score ≥ 40 %) ;
  4. nouveau sous-dossier audio apparu pendant le téléchargement, trié par `mtime` décroissant ;
  5. fallback sur le dossier audio le plus récemment modifié (avec `WARNING`).
- **Diagnostics défis JS YouTube** : `_record_yt_dlp_diag()` capture jusqu'à 5 lignes `ERROR:`/`WARNING:` et détecte les échecs `[jsc]` / `signature solving failed` / `n challenge solving failed` / `error solving` → raison d'erreur `yt_dlp_outdated`.
- **Anti-régression `tool_updater.py`** : `_parse_version_tuple()` compare la version du binaire embarqué (`bin/yt-dlp.exe`, actuellement `nightly@2026.12.18.232715`) avec `last_version` dans `yt_dlp_update_state.json`. Si `current_tuple < last_tuple`, `background_startup_check()` force immédiatement `update_yt_dlp(force=True)` malgré le cooldown de 24h.

### 3.3 Taggage Kid3-CLI, Déduplication, MusicBrainz & Reconstitution (`backend/tagger.py` → `backend/tagger_pkg/`)
- **Façade + package** : `backend/tagger.py` (98 l.) ne contient plus que des ré-exports et un `__getattr__` (accès vivant à `_ALBUM_INFO_CACHE` et `_LAST_MB_REQUEST_TIME`). Le code vit dans `backend/tagger_pkg/` (couches sans import circulaire : `common` → `fs_utils`/`text_utils` → `musicbrainz`/`audio_metadata`/`covers` → `album_info` → `substitutes`/`tag_writer`/`uniformize` → `export`). **Ne jamais importer `backend.tagger` depuis `tagger_pkg/`.** Le logger reste nommé `tagger` (`get_logger("backend.tagger")`).

| Module `backend/tagger_pkg/` | Lignes | Rôle |
| :--- | ---: | :--- |
| `common.py` | 7 | `logger`, `AUDIO_EXTENSIONS`. |
| `fs_utils.py` | 104 | `safe_rmtree`, `_rename_dir_case_safe`, `sanitize_path`, `open_in_explorer`. |
| `text_utils.py` | 430 | Nettoyage artistes/titres, `sanitize_folder_name`, `classify_album_type`, échappement Lucene, `format_title_with_origin`. |
| `musicbrainz.py` | 300 | Caches MB, rate-limit 1 req/s (`_LAST_MB_REQUEST_TIME`), crédits par piste, `detect_original_release_year`. |
| `audio_metadata.py` | 281 | ffprobe, lecture Kid3 unitaire/batch, `_kid3_escape`. |
| `covers.py` | 248 | Extraction, consolidation, normalisation, intégration Kid3 des pochettes. |
| `album_info.py` | 421 | `get_album_info`, cache `_ALBUM_INFO_CACHE`, trous de numérotation, brouillons éditeur. |
| `substitutes.py` | 311 | Pistes manquantes, substituts en attente, `integrate_substitute_track`. |
| `tag_writer.py` | 125 | `apply_tags_to_album`, `apply_genre_to_album`. |
| `uniformize.py` | 914 | `uniformize_album`. |
| `export.py` | 396 | `export_album`, `export_all_temp_albums`, `delete_temp_album`. |

> Les états globaux rebindables (`_LAST_MB_REQUEST_TIME`, `_ALBUM_INFO_CACHE`) restent confinés à leur module propriétaire (`musicbrainz.py`, `album_info.py`).

- **Kid3-CLI batch `stdin`** : session groupée avec **`select none` obligatoire avant chaque `select`**, guillemets échappés, timeout 30s, protection anti-collision sur renommage.
- **Déduplication automatique (3 niveaux)** :
  1. titre normalisé identique (minuscules, sans accents ni ponctuation) ;
  2. taille de fichier identique à l'octet près ;
  3. écart de taille < 1 % **et** similarité de titre ≥ 70 %.
  - Priorité de conservation : artiste réel (score 2) > uploader `-Topic` (score 1) > inconnu/`Various Artists` (score 0).
- **Lookup MusicBrainz automatique** (albums studio mono-artiste) :
  - **Rate limit strict : 1 req/s** (`time.sleep(1.1)`) ;
  - User-Agent obligatoire : `"SoundStash/1.3.0 (soundstash@helmicretro.local)"` ;
  - retry HTTP 503 (délai 1,5s, max 2 essais), cache mémoire `_MB_TRACK_ARTISTS_CACHE` ;
  - indexation des crédits sur le vrai numéro de piste (`pos_key`) et total issu de `.album_meta.json` (`XX/TOTAL`) ; injection automatique de `(feat. X)` si l'artiste diffère de l'artiste album.
- **Genres (`genre_service.py`)** : résolution automatique des tags génériques (`"Music"`) via l'API Apple Music / iTunes.
- **Reconstitution d'album (`integrate_substitute_track`)** : alignée haute fidélité avec `get_effective_cookies_file()`, sélecteur `141/ba[ext=m4a]/ba/b` (`256K` si connecté) et `--extractor-args youtube:player_client=android,web`.

---

## 4. Vérité Tag-First, Édition Atomique & Exportation

### Conventions de Rangement
- **Albums studio** : titres purs et intacts (sauf `(feat. X)` injecté par MusicBrainz).
- **Singles & Rips** : placés dans `Singles & Rips` avec `(Nom Album Origine)` dans le titre.
- **Playlists** : suffixe obligatoire **`[Playlist]`** dans le nom du dossier.
- **Vidéos / Clips MP4** : dossier racine séparé (`video_export_dir`), détecté album par album dans `export_all_temp_albums()`.
- **Concerts & œuvres longues (≥ 20 min)** : rangés dans `Artiste/Concerts`.
- **Multi-CDs** : agrégation virtuelle en lecture et aplatissement physique harmonisé.
- **Assainissement** : retrait universel des suffixes `- Topic` / `- Thème`, `sanitize_folder_name()` gérant noms réservés Windows et points terminaux.
- **Sas spéciaux** : `_imports` (glisser-déposer indexé en ~2 ms et auto-classé), `_external`, `_Hors_Analyse` ; exclusion stricte des résidus `.part`.

### Verrou Atomique d'Édition Collection (`_sync_mutation_guard()`)
Toutes les mutations de `collection_editor.py` sont sérialisées sous `LibrarySync._sync_lock` :
1. Arrêt propre d'une éventuelle synchronisation en cours.
2. Retaggage batch Kid3-CLI + renommage deux phases sans collision + fusion optionnelle (`allow_merge`) + nettoyage des dossiers CD/album/artiste vides.
3. Remapping atomique dans `playlist_manager.remap_file_paths()` / `remove_paths()` et `playback_stats.remap_file_paths()` / `remove_paths()`.
4. Mise à jour immédiate de la signature `LibraryWatcher` et `.sync_fingerprint.json`, puis émission WebSocket `library_updated`.
5. **Invariant garanti** : `synchronize_collection()` retourne `actions_count == 0` après toute édition.

### Exporteur Multimédia Externe (`backend/exporter.py`)
- `ThreadPoolExecutor` à **12 workers**, transcodage FFmpeg multi-formats, estimation d'espace disque, annulation propre et progression temps réel via WebSocket (`export_progress`).
- Supporte nativement les sources `album`, `video`, `track` (pistes individuelles enrichies via `library_indexer`) et `playlist` (playlists hybrides audio + vidéo résolues avec dédoublonnage inter-sources et comptage non bloquant des fichiers manquants).

---

## 5. Logging Centralisé (`backend/logger.py`)

```python
from backend.logger import get_logger
logger = get_logger(__name__)
```
- Logger racine : `soundstash`.
- Fichier : `logs/soundstash.log` (`RotatingFileHandler`, 5 Mo × 3, UTF-8).
- Console : niveau `WARNING+` uniquement.
- Format : `YYYY-MM-DD HH:MM:SS | INFO     | soundstash.<module> | message`.
- *Dette mineure connue* : quelques `print()` historiques subsistent dans `app.py`, `config.py` et `ytm_client.py`.

---

## 6. Catalogue des Routes API (`backend/routers/` — 142 opérations OpenAPI + `/ws/logs`)

| Routeur / Domaine | Routes clés |
| :--- | :--- |
| **`system_router.py`** *(Système, Config, Cookies & Updater)* | `GET/POST /api/config`, `GET /api/cookies/status`, `GET/POST /api/cookies/verify`, `POST /api/cookies/upload`, `POST /api/cookies/refresh-result`, `DELETE /api/cookies`, `POST /api/cookies/open-folder`, `GET /api/tools/yt-dlp/status`, `POST /api/tools/yt-dlp/update`, `GET /api/app/update/check`, `POST /api/app/update/download`, `GET /api/app/update/progress`, `POST /api/app/update/install`, `POST /api/app/update/open-browser`, `POST /api/app/reset`, `POST /api/browse-folder`, `GET /api/logs/info`, `POST /api/logs/clear`, `POST /api/logs/open-folder`, `GET /api/status`, `GET /api/system/busy-status`, `POST /api/system/graceful-shutdown` |
| **`search_download_router.py`** *(Recherche, Aperçu & Téléchargements)* | `GET /api/search`, `GET /api/search/more`, `GET /api/artist/discography`, `GET /api/album/preview`, `POST /api/download`, `GET /api/queue`, `POST /api/queue/cancel-current`, `POST /api/cancel`, `POST /api/queue/cancel-all`, `DELETE /api/queue/{task_id}` |
| **`streaming_covers_router.py`** *(Streaming & Pochettes)* | `GET /api/stream`, `GET /api/video/stream`, `GET /api/audio/stream-local`, `GET /api/audio/stream`, `GET /api/audio/cover`, `GET /api/cover`, `GET /api/proxy-cover`, `GET /api/album/search-covers`, `POST /api/album/apply-cover`, `POST /api/library/extract-embedded-covers` |
| **`workshop_albums_router.py`** *(Atelier, Éditeur, Reconstitution & MusicBrainz)* | `GET /api/albums`, `GET /api/albums/external`, `POST /api/library/import-local`, `GET /api/genre/detect`, `GET /api/audio/album-info`, `GET /api/album/info`, `POST /api/album/retag`, `POST /api/album/set-type`, `POST /api/album/save-draft`, `POST /api/album/clear-draft`, `GET /api/album/missing-details`, `POST /api/album/save-pending-substitutes`, `POST /api/album/reconstitute`, `POST /api/album/export`, `POST /api/album/export-custom`, `DELETE /api/album/temp`, `DELETE /api/album/exported`, `POST /api/exported/clear`, `POST /api/temp/clear`, `POST /api/temp/export-all`, `POST /api/album/open-folder`, `POST /api/musicbrainz/search`, `POST /api/musicbrainz/release-detail`, `POST /api/musicbrainz/lookup` |
| **`library_collection_router.py`** *(Bibliothèque, Sync, Audit, Migration & Collection Edit)* | `GET /api/library/info`, `POST /api/library/scan`, `POST /api/library/match-search`, `GET /api/library/artists`, `GET /api/library/tag-suggestions`, `GET /api/library/albums`, `POST /api/albums/batch-genre`, `POST /api/albums/batch-tags`, `POST /api/album/detect-year`, `GET /api/library/catalog`, `GET /api/collection/all-tracks`, `GET /api/library/artist/missing-albums`, `GET /api/library/audit`, `POST /api/library/harmonize`, `POST /api/library/synchronize`, `POST /api/library/restore-covers`, `GET /api/library/restore-covers/status`, `POST /api/library/restore-covers/cancel`, `POST /api/library/check-migration`, `POST /api/library/migrate`, `POST /api/library/resolve-export-destination`, `GET /api/library/item-info`, `POST /api/library/trash`, `GET /api/library/tree`, `GET /api/genres/list`, `GET /api/collection/edit/delete-preview`, `POST /api/collection/edit/{delete,rename-artist,update-album,reorder-tracks,update-track,rename-genre}` |
| **`videos_router.py`** *(Vidéos & Concerts)* | `GET /api/videos/catalog`, `GET /api/videos/thumbnail`, `GET /api/videos/stream`, `POST /api/videos/extract-audio`, `POST /api/videos/synchronize` |
| **`playlists_stats_router.py`** *(Playlists Mixtes & Stats)* | `GET /api/playlists`, `GET /api/playlists/preset-covers` *(avant `{playlist_id}`)*, `GET /api/playlists/{playlist_id}`, `POST /api/playlists`, `POST /api/playlists/smart-generate` *(avant `{playlist_id}`)*, `PUT /api/playlists/{playlist_id}/cover`, `PUT /api/playlists/{playlist_id}`, `DELETE /api/playlists/{playlist_id}`, `POST /api/playlists/{playlist_id}/items`, `DELETE /api/playlists/{playlist_id}/items/{item_id}`, `PUT /api/playlists/{playlist_id}/reorder`, `POST /api/playlists/{playlist_id}/refresh`, `POST /api/stats/track-played`, `GET /api/stats/top-tracks`, `GET /api/stats/summary` |
| **`radio_router.py`** *(Radios Web — handlers `def` synchrones)* | `GET /api/radio/list`, `POST /api/radio/favorite/toggle`, `POST /api/radio/custom/add`, `DELETE /api/radio/custom/{radio_id}`, `GET /api/radio/browser/search`, `GET /api/radio/pills-counts`, `GET /api/radio/bouquet`, `POST /api/radio/test`, `POST /api/radio/play`, `POST /api/radio/stop`, `GET /api/radio/status`, `GET /api/radio/stream`, `GET /api/radio/countries`, `POST /api/radio/countries` |
| **`exporter_router.py`** *(Exporteur Externe — handlers `def` synchrones)* | `GET /api/export/default-dest`, `GET /api/export/resolve-playlist/{playlist_id}`, `POST /api/export/estimate`, `POST /api/export/start`, `GET /api/export/status`, `POST /api/export/cancel`, `POST /api/export/open-folder` |
| **`backend/app.py`** *(Racine, WebSocket & Static)* | `GET /`, `GET /favicon.ico`, `GET /.well-known/appspecific/com.chrome.devtools.json`, `WS /ws/logs`, `MOUNT /static` |

> **Notes critiques de routage** :
> - Les handlers `/api/radio/*` **doivent rester en `def` synchrone** (et non `async def`) pour s'exécuter dans le threadpool FastAPI sans bloquer la boucle asyncio sur `_ready_event.wait()` / `urllib`.
> - Le montage `NoCacheStaticFiles` sur `/static` doit impérativement être déclaré **en tout dernier**.
> - **WebSocket `/ws/logs`** : diffuse `log`, `status`, `finished`, `queue`, `sync_status`, `sync_event`, `library_updated`, `export_progress`, `covers_restore_progress`, `covers_restore_completed`, `cookie_refresh_request`.
