# Architecture Backend — SoundStash (v8.0.0)

> Document de référence couvrant le serveur FastAPI, les modules Python, le pipeline d'acquisition `yt-dlp` / Innertube / Kid3-CLI, l'intégration transactionnelle, le streaming pré-chauffé, l'export USB/Autoradio et le catalogue des routes HTTP / WebSocket.

---

## 1. Cycle de Vie Runtime & Configuration (`backend/config.py`)

### Lancement & Rechargement
```text
main.js (Electron) → spawn python_runtime/python.exe -m uvicorn backend.app:app --port 8000
```
- Le runtime embarqué est `python_runtime/python.exe`.
- Toute modification de `backend/*.py` nécessite un **redémarrage complet de l'application Electron** pour être prise en compte.
- Au démarrage (`@app.on_event("startup")`), FastAPI purge les dossiers orphelins de `temp_downloads/.downloading/` (`cleanup_orphan_staging_dirs()`), initialise la surveillance disque (`LibraryWatcher`, `VideoWatcher`), le rattrapage de pochettes (`_startup_cover_healing`), l'auto-update en arrière-plan de `yt-dlp` (`background_startup_check`) et le pré-indexeur radio différé de 6 s (`init_stations_cache_worker`).
- À l'arrêt (`@app.on_event("shutdown")` et `/api/system/graceful-shutdown`), les clients HTTP partagés (`ytm_client`, `streaming_covers_router`), `radio_manager.stream_manager.stop()` et les watchers sont fermés proprement.

### Résolution Portable de `CONFIG_DIR`, `.soundstash/` & Binaires
- **Mode développement** (`_is_packaged == False`) : `CONFIG_DIR = PROJECT_ROOT`.
- **Mode packagé** (`resources`, `app.asar.unpacked`, dossier temp ou variable `SOUNDSTASH_CONFIG_DIR`) : `CONFIG_DIR = %APPDATA%\SoundStash` (fallback `~/.soundstash`), avec migration automatique depuis `PROJECT_ROOT/config.json` si absent.
- **Variables d'environnement de surcharge** : `SOUNDSTASH_PROJECT_ROOT`, `SOUNDSTASH_CONFIG_DIR`, `SOUNDSTASH_CONFIG_FILE`, `SOUNDSTASH_TEMP_DIR`, `SOUNDSTASH_CACHE_DIR`.
- **Stockage Portable de Collection (`<library_dir>/.soundstash/`) & Écritures Atomiques** :
  - Dès que `library_dir` pointe vers un dossier existant (`get_portable_storage_dir()`), SoundStash stocke automatiquement `.soundstash/playlists/*.json`, `.soundstash/playback_stats.json` et `.soundstash/radios.json`.
  - **Migration 100 % non destructive (`ensure_portable_storage_migrated()`)** : copie initiale depuis `CONFIG_DIR` uniquement si la cible est absente dans `.soundstash/` (zéro suppression, zéro écrasement).
  - **Chemins relatifs multi-PC (`to_portable_path` / `from_portable_path`)** : sérialise en `@library/<rel>` et `@video/<rel>` sur disque (y compris `?path=...`) et hydrate les chemins locaux en mémoire.
  - **Écriture atomique compatible Google Drive (`atomic_write_json`)** : `.tmp` dans le même répertoire + `flush()` + `os.fsync()` + `os.replace()` avec 5 retries sur `PermissionError` / WinError 5, 32.
  - **Données machine conservées dans `CONFIG_DIR`** : `config.json`, `cookies.txt`, `cookies_status.json`, `stations_cache/`, `.sync_fingerprint.json`, `.cache/previews/`, `video_thumbs/`.
- **Cookies YouTube** : `get_effective_cookies_file()` vérifie `config.cookies_file`, `CONFIG_DIR/cookies.txt`, puis `_resolve_user_data_dir()/cookies.txt`.
- **Priorité absolue aux outils embarqués (`bin/`)** via `resolve_tool()` : `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `kid3/kid3-cli.exe`.

### Champs Clés de `AppConfig`
| Clé | Défaut | Rôle |
| :--- | :--- | :--- |
| `temp_download_dir` | `temp_downloads/` | Sas temporaire d'acquisition et d'édition (staging caché `.downloading/`). |
| `export_dir` / `video_export_dir` | `~/Desktop/Musique` / `Vidéos SoundStash` | Destinations audio et vidéo (toujours séparées). |
| `library_dir` / `video_library_dir` | `None` | Collection maître audio / vidéo surveillée. |
| `smart_export` / `smart_export_conflict_policy` | `True` / `"merge"` | Intégration vers `library_dir` (`"merge"`, `"distinct"`, `"overwrite"`). |
| `default_format` / `default_quality` / `default_video_quality` | `"m4a"` / `"auto"` / `"1080p"` | Profils audio et vidéo (`2160p`, `1440p`, `1080p`, `720p`, `best`). |
| `auto_retag` / `clean_titles` / `naming_pattern` | `True` / `True` / `"{track:02d} {title}"` | Retaggage Kid3 et nommage canonique (aligné entre `uniformize.py` et `library_sync.py`). |
| `delete_temp_after_export` / `auto_sync_videos` | `True` / `True` | Purge post-export validé et synchro vidéo. |
| `cooldown_album` / `cooldown_single` | `30` / `10` (s) | Pauses anti rate-limit YouTube entre tâches. |
| `local_mix_enabled` / `local_mix_profile` / `local_mix_queue_size` / `local_mix_avoid_repeat_hours` | `True` / `"balanced"` / `5` / `12` | Réglages du moteur **Mix local** hors-ligne. |
| `cookies_file` / `max_audio_quality_when_signed` | `None` / `True` | Session YouTube (CDP Electron ou manuel) et priorité AAC 256 kbps (`itag 141`). |
| `language` / `radio_country_codes` | `"auto"` / `["FR","BE","CH","CA","GB","US"]` | Langue d'interface et pilules pays Radios Web. |

---

## 2. Cartographie des Modules Python (`backend/` & `backend/routers/`)

| Module | Responsabilité |
| :--- | :--- |
| `backend/app.py` | Point d'entrée FastAPI (`startup`/`shutdown`, `render_index_html()` assemblant `frontend/partials/*.html` sur `GET /`, purge `.downloading/`, montage des 9 routeurs `APIRouter`, `/ws/logs`, `NoCacheStaticFiles`). |
| `backend/ws_manager.py` | `ConnectionManager`, singleton `ws_manager`, dispatchers WebSocket séparés (`temp_updated` vs `library_updated`, `cookie_refresh_request`, etc.) & `silence_winerror_10054`. |
| `backend/schemas.py` | Modèles Pydantic `BaseModel` partagés (dont `SearchEnrichCountsRequest`, `StreamPrefetchRequest`, `ExportStartRequest` avec options Autoradio/incrémental). |
| `backend/deps.py` | Helpers transverses (`AUDIO_MIME_TYPES`, `_is_safe_audio_path`, `_validate_public_http_url`, `_serve_cover_file`, `_scan_albums_in_dir` ignorant `.*` et `.downloading/`). |
| `backend/routers/*.py` | 9 routeurs métier : `system_router.py`, `search_download_router.py`, `streaming_covers_router.py`, `workshop_albums_router.py`, `library_collection_router.py`, `videos_router.py`, `playlists_stats_router.py`, `radio_router.py`, `exporter_router.py`. |
| `backend/cd_ripper_pkg/` | Package Rip CD Audio (zéro droit Admin, `GENERIC_READ` uniquement) : `win32_ioctl.py` (IOCTL Win32 x64 + `OVERLAPPED`/`CancelIoEx`), `discid_toc.py` (TOC, CD-Extra, DiscID MusicBrainz, packs CD-Text), `extractor.py` (FFmpeg 6 formats + mode `paranoid` C2/jitter numpy/vote 3/5), `metadata_mb.py` (MusicBrainz WS/2 + Cover Art Archive), `service.py` (`CdRipperManager` staging `.downloading/cdrip_<id>/`, Multi-CD `CD <N>/`, `.cd_rip_report.json`, promotion atomique). |
| `backend/tagger.py` | **Façade de compatibilité** ré-exportant les 62 symboles depuis `backend/tagger_pkg/` (11 modules sans import circulaire). |
| `backend/library_indexer.py` | Indexation disque, cache `.library_cache.json` protégé par `threading.RLock` + `atomic_write_json()`, `SmartMatcher` (repli `match_track` pour Singles & croisement `video_indexer` pour clips/concerts), `defer_cache_save`. |
| `backend/ytm_client.py` | Client YouTube Music Innertube (`WEB_REMIX`) avec `httpx.AsyncClient` partagé, enrichissement asynchrone `/api/search/enrich-counts`, scoring anti-tribute/homonymes, parallélisation discographie. |
| `backend/downloader.py` | `DownloadManager` : staging caché `.downloading/<task_id>/`, retries passe 1, rattrapage 2e passe ciblé (R1 client `web_music,web` / R2 auto-refresh cookies), annulation silencieuse, déport `asyncio.to_thread`, watchdog 180 s, throttling WS ~4 msg/s. |
| `backend/exporter.py` | Exporteur USB / Externe : détection clés amovibles Windows (`ctypes.windll.kernel32`), sanitisation FAT32 ASCII, ID3v2.3 forcé + pochettes JPEG baseline `<= 500×500`, `.m4a`, `.m3u` `#EXTINF`, extraction audio clips `.mp4`, écriture directe, manifeste incrémental `.soundstash_usb_manifest.json`, plafond 2 workers sur clé amovible, arrêt anticipé `ENOSPC`, annulation `Popen` FFmpeg. |
| `backend/collection_editor.py` | Moteur atomique d'édition/déplacement/réordonnancement/suppression cascade sous `_sync_mutation_guard()`. |
| `backend/library_sync.py` | Vérité Tag-First, `_sync_lock`, `suspend_library_watcher()` (pause réentrante pendant intégration), `LibraryWatcher` (émission `temp_updated` vs `library_updated`), nommage aligné `{track:02d} {title}`. |
| `backend/radio_manager.py` | `RadioStreamManager`, buffer circulaire RAM 30 min, démultiplexeur ICY, bouquets de marques, cache pays Radio Browser. |
| `backend/playlist_manager.py` | Playlists hybrides (audio + vidéo) en stockage portable `.soundstash/`, Smart Playlists, `remap_file_paths` / `remove_paths`. |
| `backend/local_mix.py` | Moteur **Mix local** 100 % hors-ligne : 3 profils (`faithful`, `balanced`, `rediscovery`), 12 familles de genres, plafond artiste, tirage pondéré top 18, repli 4 paliers et motifs `reason`. |
| `backend/library_curator.py` / `video_indexer.py` / `video_sync.py` / `cover_restorer.py` / `library_migrator.py` / `playback_stats.py` / `genre_service.py` / `app_updater.py` / `tool_updater.py` / `logger.py` | Audit collection, Hub Vidéo, restauration pochettes, migration, stats, détection genres iTunes/Apple Music, auto-updaters SoundStash & `yt-dlp`, logs rotatifs. |

---

## 3. Pipeline Recherche, Pré-écoute, Téléchargement & Taggage

### 3.1 Recherche Innertube (`backend/ytm_client.py` & `SmartMatcher`)
- **Affichage instantané + enrichissement asynchrone** : `search_ytm_innertube()` et `search_ytm_continuation()` ne bloquent plus sur `_enrich_track_counts`. Le frontend appelle `POST /api/search/enrich-counts` (≤ 20 IDs, `asyncio.Semaphore(6)`) adossé à `_TRACK_COUNT_CACHE` (LRU `OrderedDict`, 2 000 entrées max).
- **Client HTTP mutualisé & discographie parallèle** : un unique `httpx.AsyncClient` partagé (fermé au shutdown) ; `browse_artist_discography()` lance `album_endpoint` et `single_endpoint` en parallèle via `asyncio.gather`.
- **Scoring anti-bruit & homonymes équitables** : `_TRIBUTE_POLLUTION_RE` étendu (`reprise`, `cover version`, `backing track`, `sped up`, `slowed`, `nightcore`, `ai cover`…) avec pénalité `-80.0` post-agrégation (y compris sur la pagination) ; bonus d'authenticité modéré (`MPREb_`/`OLAK`, `MUSIC_VIDEO_TYPE_ATV` > `UGC`) ; entrelacement round-robin équitable des homonymes (plafond 24 items injectés).
- **Détection « Déjà possédé » (`SmartMatcher.match_item`)** : repli automatique sur `match_track()` pour les Singles rangés dans `Singles & Rips`, et croisement avec `video_indexer` (nettoyage des suffixes `(Official Video)`/`[4K]`) pour les clips/concerts.

### 3.2 Pré-écoute & Streaming (`/api/stream` & `/api/stream/prefetch`)
- **Pool `httpx.AsyncClient` partagé** (`get_stream_http_client()` / `close_stream_http_client()` dans `streaming_covers_router.py`), fermé au shutdown FastAPI.
- **Résolution single-flight anti-403 (`resolve_audio_stream_url`)** : dédupliquée par `video_id` via `_inflight_stream_resolutions` + `asyncio.shield` (évite tout double lancement `yt-dlp` entre `prefetch` et `/api/stream`). Extrait l'URL directe et les `http_headers` (`-j --no-playlist --extractor-args youtube:player_client=web_music,web` + cookies cohérents) et transmet ces headers à `httpx` tout en préservant strictement le support HTTP `Range` (requis par l'égaliseur Web Audio API). Renouvellement unique sur `403` depuis cache avant repli ultime pipe `yt-dlp -o -`. Cache LRU borné à 256 entrées (TTL 1 h).
- **Pré-chauffage `POST /api/stream/prefetch`** : validation stricte du `video_id` (11 car.), réponse immédiate `202` (`queued` | `cached`), résolution en tâche de fond limitée par `asyncio.Semaphore(2)`.

### 3.3 Téléchargement Résilient (`backend/downloader.py`)
- **Isolation en staging caché** : chaque tâche télécharge dans `temp_downloads/.downloading/<task_id>/` (ignoré nativement par `_scan_albums_in_dir` et `LibraryWatcher`). Suppression du matching flou post-download ; `consolidate_album_cover`, `uniformize_album` et `get_album_info` s'exécutent dans le staging via `await asyncio.to_thread(...)`, puis le dossier est déplacé atomiquement (`os.replace`) vers `temp_downloads/<Artiste - Album>/` (ou `_external/`) uniquement une fois finalisé.
- **Durcissement passe 1 + Rattrapage automatique 2e passe** :
  - Passe 1 avec `--retries 3 --fragment-retries 3 --extractor-retries 3 --retry-sleep 1`.
  - Avant tout verdict « Pistes manquantes », comparaison des pistes téléchargées contre `is_available == True` de `ytm_info["tracks"]` :
    - **Tentative R1 (backoff 2 s)** : téléchargement unitaire ciblé (`--extractor-args youtube:player_client=web_music,web`, format secours `ba[ext=m4a]/ba/b`).
    - **Tentative R2 (backoff 4 s si `cookie_expired` détecté même avec `has_audio == True`)** : déclenche `_request_client_cookie_refresh` (single-flight + cooldown 2 min) puis retente les pistes manquantes.
- **Annulation silencieuse (`cancel_current`)** : pose `task["_cancelled"] = True`, tue le sous-processus, saute rattrapage / `uniformize_album` / modale de reconstitution, purge intégralement le dossier de staging et émet WS `status: "cancelled"`.
- **Anti-freeze & Throttling** : watchdog d'inactivité 180 s sur `process.stdout.read(4096)` ; émission WS de progression `\r` throttlée à ~4 msg/s.

### 3.4 Taggage Kid3-CLI & Package `backend/tagger_pkg/`
- **Façade + 11 modules** (`common`, `fs_utils`, `text_utils`, `musicbrainz`, `audio_metadata`, `covers`, `album_info`, `substitutes`, `tag_writer`, `uniformize`, `export`). Ne jamais importer `backend.tagger` depuis `tagger_pkg/`.
- **`check_track_gaps` (`album_info.py`)** : gère correctement les Singles/EPs de 2 pistes (1 piste sur 2 détectée) et consulte `.album_meta.json` (détection de la dernière piste manquante même si `auto_retag` est décoché).
- **Intégration transactionnelle (`export.py`)** :
  - `export_all_temp_albums()` ne fait plus aucune purge aveugle finale, respecte strictement les dossiers réservés (`_external`, `_Hors_Analyse`, `updates`, `previews`, `.downloading`, `.*`) et scanne récursivement les albums Multi-CD (`CD 1/`, `CD 2/`).
  - **Copie en 2 phases sous `suspend_library_watcher()`** : écriture atomique par fichier (`.exp_tmp` + retry `WinError 5, 32` + contrôle taille) ; si `copy_errors > 0`, retourne `success: False` et conserve 100 % de la source dans `temp_downloads/`.
  - **Déduplication intelligente en `merge`** par `(disc_key, track_num)` et titre normalisé multi-formats (`.mp3`/`.m4a`/`.flac`, avec ou sans ` - `) ; purge post-validation des anciens médias orphelins en `overwrite`.
  - Paramètres `skip_uniformize: bool` (évite la double passe `kid3-cli` après `/api/album/retag`) et `defer_cache_save: bool` (1 seule sérialisation atomique de `.library_cache.json` en fin de lot).

---

## 4. Exporteur USB / Externe (`backend/exporter.py` & `exporter_router.py`)

- **Détection des clés USB amovibles (`GET /api/export/removable-drives`)** : sous Windows (`ctypes.windll.kernel32` `GetLogicalDriveStringsW` / `GetDriveTypeW == DRIVE_REMOVABLE` / `GetVolumeInformationW` + `shutil.disk_usage`), retourne les lecteurs prêts (`path`, `label`, `free_bytes`, `total_bytes`). Plafonne automatiquement `max_workers` à **2** sur lecteur amovible (vs jusqu'à 12 sur SSD local).
- **Mode Autoradio (`car_safe: true`)** :
  - `sanitize_car_filename()` : translittération ASCII (`NFKD`, ligatures `œ/æ/ß`, apostrophes/tirets typographiques, suppression emojis, nettoyage FAT32, noms réservés, troncature 80 car.).
  - Transcodage MP3 320 kbps CBR + **`-id3v2_version 3` + ID3v1 forcé même sur source `.mp3`** ; redimensionnement des pochettes embarquées en JPEG baseline (`SOF0`) `<= 500×500` ; conversion réelle PNG → JPEG baseline via Pillow pour `cover.jpg` (jamais écrite à la racine en mode plat).
  - Conteneur AAC corrigé en `.m4a` (`-c:a aac -movflags +faststart -f ipod`).
  - Option `normalize_volume: bool = False` (`-af loudnorm=I=-14:TP=-1.5:LRA=11`).
  - **Playlists hybrides & clips `.mp4`** : en `video_mode == "extract_audio"`, respecte le format/bitrate/`car_safe`/`normalize_volume` et le rang séquentiel `001 - Artiste - Titre.mp3`.
- **Écriture directe & Playlists `.m3u` / `.m3u8`** : écrit directement dans la destination choisie (sans dossier enveloppe `Export SoundStash` ni `Audio/` forcé en mode plat) et génère **un fichier `.m3u` (ou `.m3u8`) avec `#EXTINF` par playlist**.
- **Export incrémental sécurisé (`incremental: bool = True`)** : saute les fichiers inchangés (`skipped`), maintient `.soundstash_usb_manifest.json` (`atomic_write_json`) et ne purge que les anciens fichiers SoundStash obsolètes sans jamais toucher aux fichiers personnels tiers.
- **Fiabilité** : écriture atomique `.ss_tmp_*`, arrêt anticipé sur `ENOSPC` / clé débranchée, `cancel_export()` termine les `Popen` FFmpeg actifs, et `estimate_selection` calcule le poids selon le débit cible sans repli silencieux sur `C:`.

---

## 5. Catalogue des Routes API (`backend/routers/` + `/ws/logs`)

| Routeur / Domaine | Routes clés |
| :--- | :--- |
| **`system_router.py`** | `GET/POST /api/config`, `GET/POST /api/cookies/{status,verify,upload,refresh-result,open-folder}`, `DELETE /api/cookies`, `/api/tools/yt-dlp/{status,update}`, `/api/app/update/{check,download,progress,install,open-browser}`, `/api/app/reset`, `/api/browse-folder`, `/api/logs/*`, `/api/status`, `/api/system/{busy-status,graceful-shutdown}` |
| **`search_download_router.py`** | `GET /api/search`, `GET /api/search/more`, **`POST /api/search/enrich-counts`**, `GET /api/artist/discography`, `GET /api/album/preview`, `POST /api/download`, `GET /api/queue`, `POST /api/queue/cancel-current`, `POST /api/cancel`, `POST /api/queue/cancel-all`, `DELETE /api/queue/{task_id}` |
| **`streaming_covers_router.py`** | `GET /api/stream`, **`POST /api/stream/prefetch`**, `GET /api/video/stream`, `GET /api/audio/{stream-local,stream,cover}`, `GET /api/cover`, `GET /api/proxy-cover`, `GET /api/album/search-covers`, `POST /api/album/apply-cover`, `POST /api/library/extract-embedded-covers` |
| **`workshop_albums_router.py`** | `GET /api/albums`, `GET /api/albums/external`, `POST /api/library/import-local`, `GET /api/genre/detect`, `GET /api/album/info`, `POST /api/album/{retag,set-type,save-draft,clear-draft,reconstitute,export,export-custom,open-folder}`, `GET /api/album/missing-details`, `POST /api/album/save-pending-substitutes`, `DELETE /api/album/{temp,exported}`, `POST /api/temp/{clear,export-all}`, `POST /api/musicbrainz/{search,release-detail,lookup}` |
| **`library_collection_router.py`** | `GET /api/library/{info,artists,tag-suggestions,albums,catalog,audit,item-info,tree}`, `POST /api/library/{scan,match-search,harmonize,synchronize,restore-covers,check-migration,migrate,resolve-export-destination,trash}`, `GET /api/collection/all-tracks`, `POST /api/albums/batch-{genre,tags}`, `POST /api/album/detect-year`, `POST /api/collection/edit/{delete,rename-artist,update-album,reorder-tracks,update-track,rename-genre}` |
| **`videos_router.py`** | `GET /api/videos/{catalog,thumbnail,stream}`, `POST /api/videos/{extract-audio,synchronize}` |
| **`playlists_stats_router.py`** | `GET/POST/PUT/DELETE /api/playlists/*`, `GET /api/mix/profiles`, `POST /api/mix/next`, `POST /api/stats/track-played`, `GET /api/stats/{top-tracks,summary}` |
| **`radio_router.py`** *(handlers `def` synchrones)* | `GET /api/radio/{list,browser/search,pills-counts,bouquet,status,stream,countries}`, `POST /api/radio/{favorite/toggle,custom/add,test,play,stop,countries}`, `DELETE /api/radio/custom/{radio_id}` |
| **`exporter_router.py`** *(handlers `def` synchrones)* | `GET /api/export/default-dest`, **`GET /api/export/removable-drives`**, `GET /api/export/resolve-playlist/{playlist_id}`, `POST /api/export/{estimate,start,cancel,open-folder}`, `GET /api/export/status` |
| **`cd_rip_router.py`** *(loopback-only, jamais sur `remote_app`)* | `GET /api/cd/drives`, `GET /api/cd/inspect`, `POST /api/cd/eject`, `POST /api/cd/rip/start`, `GET /api/cd/rip/status`, `POST /api/cd/rip/cancel`, `GET /api/cd/rip/report` (confinement `_is_safe_audio_path`) |
| **`backend/app.py`** | `GET /`, `GET /favicon.ico`, `WS /ws/logs`, `MOUNT /static` *(impérativement en dernier)* |

> **WebSocket `/ws/logs`** : diffuse `log`, `status`, `finished`, `queue`, `sync_status`, `sync_event`, **`temp_updated`**, `library_updated`, `export_progress`, `covers_restore_progress`, `covers_restore_completed`, `cookie_refresh_request`, `cd_rip_progress`, `cd_rip_status`.
