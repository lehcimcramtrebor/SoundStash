# SoundStash — Index & Contexte Maître pour Agents IA (v7.6.0)

> **LIRE CE FICHIER EN PREMIER.** Il constitue la carte d'orientation concise (< 250 lignes) du projet.
> Pour approfondir un sous-système, charger **uniquement** la fiche thématique correspondante dans `docs/`.

---

## 1. Documentation Thématique (`docs/`)

| Fiche | Quand la charger |
| :--- | :--- |
| [`docs/ARCHITECTURE_BACKEND.md`](docs/ARCHITECTURE_BACKEND.md) | Routes FastAPI, pipeline Innertube/`yt-dlp`/Kid3, staging `.downloading`, intégration transactionnelle, `/api/stream/prefetch`, Export USB/Autoradio, `tagger_pkg/`, `library_sync.py`. |
| [`docs/ARCHITECTURE_FRONTEND.md`](docs/ARCHITECTURE_FRONTEND.md) | Structure des 14 CSS, 8 partials HTML et 39 modules JS (`frontend/js/*`), Atelier 4 onglets, Sas & Éditeur 1-clic, Export USB 3 profils, guide d'intervention rapide. |
| [`docs/AUDIO_ENGINE.md`](docs/AUDIO_ENGINE.md) | `AudioPlayer`, `AudioFader`, DSP 10 bandes, `userQueue` (Phase 210), Smart Playback Resume, **Mix local**, Radios Web & timeshift 30 min, **Mode Ambiance 5 univers + Mode Cinéma Ambilight**, ponts Electron, NTFS. |
| [`docs/CHANGELOG_ARCHIVE.md`](docs/CHANGELOG_ARCHIVE.md) | Historique détaillé des versions **v7.0.0 → v7.6.0** (à ne lire qu'en cas d'analyse de régression). |
| [`docs/CHANGELOG_LEGACY_v1_v6.md`](docs/CHANGELOG_LEGACY_v1_v6.md) | Archive historique antérieure (**v1.0 → v6.2.0**, Phases 1 à 211 & audit initial `§12`). |

### Protocole de Maintenance du Contexte
- **Ne jamais gonfler `AGENT_CONTEXT.md` au-delà de ~250 lignes** : toute nouvelle règle métier va dans la fiche `docs/` concernée, et tout journal de phase dans `docs/CHANGELOG_ARCHIVE.md`.
- **Aucune dépendance lourde** (ni Python, ni npm) sans validation utilisateur explicite.

---

## 2. Vue d'Ensemble & Stack Technique

**SoundStash** (`v7.6.0`) est une application desktop Windows (Electron + FastAPI Python) dédiée à la recherche, au téléchargement, au taggage haute précision (Kid3-CLI, MusicBrainz, iTunes/Apple Music), à l'écoute audiophile (Lecteur local, **Mix local** hors-ligne, Hub Vidéo 16:9, Radios Web avec contrôle du direct 30 min, Mode Ambiance 5 univers + Mode Cinéma Ambilight) et à l'exportation USB / Autoradio de collections multimédias.

- **Packaging** : Electron `v41.0.2` (`main.js`, `preload.js`, `youtube_auth.js`, `electron-builder.json`, `scripts/afterPack.js`).
- **Backend** : Python 3.13 embarqué (`python_runtime/python.exe`), FastAPI + Uvicorn sur `127.0.0.1:8000` (`backend/app.py` + 9 routeurs `backend/routers/*.py` + package `backend/tagger_pkg/`).
- **Outils embarqués (`bin/`)** : `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `kid3/kid3-cli.exe` (priorité absolue via `resolve_tool()`).
- **Frontend** : HTML/CSS/JS Vanilla modulaire (zéro bundler, 100 % compatible `onclick` inline), bilingue FR/EN temps réel (`frontend/locales/fr.json` & `en.json` — 309/309 clés, zéro emoji texte, icônes SVG `frontend/js/core/icons.js`).
- **Thèmes** : Mode Sombre (défaut) & Mode Clair (`[data-theme="light"]`, bascule `Shift+D`), accent unifié rouge/corail `--accent` et accents dynamiques par univers en Mode Ambiance.

---

## 3. Règles d'Or & Invariants Critiques (À NE JAMAIS CASSER)

1. **Redémarrage requis sur le backend** : toute modification de `backend/*.py` exige un redémarrage complet d'Electron (`uvicorn` ne fait pas de hot-reload).
2. **Isolation `yt-dlp` & Staging `.downloading/`** : appel direct via `asyncio.create_subprocess_exec` (jamais de shell), téléchargement isolé dans `temp_downloads/.downloading/<task_id>/` (ignoré par `_scan_albums_in_dir` et `LibraryWatcher`), rattrapage 2e passe ciblé avant tout verdict incomplet, déplacement atomique uniquement à la fin et purge au démarrage.
3. **Séparation WS `temp_updated` / `library_updated`** : un changement dans `temp_downloads/` émet `temp_updated` et ne doit jamais invalider la Collection Maître du Lecteur.
4. **Intégration transactionnelle & Vérité Tag-First** : l'export `temp_downloads` → Bibliothèque Maître utilise une copie 2 phases (`.exp_tmp`) sous `suspend_library_watcher()`, préserve les dossiers réservés (`_external`, `_Hors_Analyse`, `updates`, `.downloading`, `.*`), verrouille `.library_cache.json` via `threading.RLock` + `atomic_write_json()`. Toutes les éditions collection passent sous `LibrarySync._sync_lock` (`_sync_mutation_guard()`).
5. **Stockage Portable `<library_dir>/.soundstash/`** : playlists, stats et radios sont stockés dans `.soundstash/` avec chemins portables `@library/` / `@video/` et écritures atomiques (`atomic_write_json`). Les données machine (`config.json`, `cookies.txt`, `stations_cache/`, `.cache/`) restent dans `CONFIG_DIR`.
6. **Pré-écoute & Streaming (`/api/stream`)** : pool `httpx.AsyncClient` partagé, résolution single-flight `yt-dlp` avec `http_headers` anti-403, support HTTP `Range` préservé (EQ Web Audio API) et pré-chauffage asynchrone `POST /api/stream/prefetch`.
7. **Export USB / Externe sécurisé** : 3 profils (Autoradio Universel, Qualité Originale, Personnalisé), sanitisation FAT32 ASCII, ID3v2.3 forcé + pochettes JPEG baseline `<= 500×500`, `.m4a`, `.m3u` `#EXTINF`, écriture directe et export incrémental via `.soundstash_usb_manifest.json` (ne supprime jamais les fichiers personnels tiers).
8. **Mode Ambiance & `powerSaveBlocker`** : 5 univers (`synthwave`, `subwoofer`, `cyberpunk_city`, `vector_wireframe`, `infinite_tetris`) + 10 fonds `.webp`, Mode Cinéma Vidéo Ambilight 4 Hz, veille GPU ~10 FPS en pause, anti-veille strict `ambient && playback && !document.hidden` et protection `PartyLock` (sortie audio + EQ).
9. **Web Audio API & Identité File Prioritaire** : `MediaElementAudioSourceNode` créé une seule fois ; toutes les vues doivent utiliser `AudioPlayer.getEffectiveCurrentTrack()` / `isTrackCurrentlyPlaying()` (jamais `this.currentIndex` quand `currentTrackIsFromQueue === true`).
10. **Radios Web** : handlers `/api/radio/*` impérativement en `def` synchrone ; dans `AudioPlayer.togglePlayPause()` / `play()`, vérifier `isRadioPlaying && currentRadio` **avant** `!this.audio.src`.
11. **Verrous NTFS & `PartyLock`** : libérer les handles (`AudioPlayer.releaseAlbumHandle`) avant toute mutation disque ; toute action destructive/config/export/sortie audio doit passer par `PartyLock.requestUnlock(...)`.

---

## 4. Arborescence Synthétique du Dépôt

```text
SoundStash/
├── AGENT_CONTEXT.md           # Ce fichier (index maître < 250 lignes)
├── main.js / preload.js       # Processus principal Electron, Systray, IPC, Thumbar, WakeLock
├── youtube_auth.js            # Auth YouTube via navigateur Chromium système + CDP natif
├── electron-builder.json      # Packaging Windows NSIS + Portable (allowlist stricte + afterPack)
├── package.json               # Version v7.6.0, scripts npm & dépendances Electron
├── bin/                       # yt-dlp.exe, ffmpeg.exe, ffprobe.exe, kid3/kid3-cli.exe
├── build/                     # icon.ico, icon.png (références uniques)
├── docs/                      # ARCHITECTURE_BACKEND.md, ARCHITECTURE_FRONTEND.md, AUDIO_ENGINE.md,
│                              # CHANGELOG_ARCHIVE.md (v7.x), CHANGELOG_LEGACY_v1_v6.md (v1–v6)
├── backend/                   # FastAPI (app.py, ws_manager.py, schemas.py, deps.py, config.py,
│   ├── routers/               # 9 routeurs APIRouter métier
│   └── tagger_pkg/            # 11 modules spécialisés derrière la façade backend/tagger.py
├── frontend/
│   ├── index.html             # Squelette HTML assemblé côté FastAPI avec partials/*.html
│   ├── partials/              # 8 fragments HTML équilibrés (Atelier 4 onglets, modales, Ambiance)
│   ├── app.js / style.css     # Orchestrateur JS et chef d'orchestre @import CSS
│   ├── css/                   # 14 feuilles CSS spécialisées (variables, player, workshop, ambient...)
│   ├── js/                    # 39 modules JS (core, player, workshop, editor, library, playlists,
│   │                          # video, ambient, extras)
│   ├── locales/               # fr.json & en.json (309/309 clés paritaires, 0 emoji)
│   └── assets/backdrops/      # 10 fonds WebP (5 univers × dark/light)
└── scripts/                   # audit_codebase.py, afterPack.js, bootstrap_dependencies.py,
                               # build_soundstash_assets.py, capture_themes.js,
                               # generate_preset_covers.py, et suites de tests (voir §5)
```

---

## 5. Suites de Tests & Validation Obligatoire

| Commande | Portée |
| :--- | :--- |
| `.\python_runtime\python.exe scripts\audit_codebase.py` | Audit statique global : cache-busters `?v=7.6.0`, parité i18n, verrous imbriqués, déréférencements DOM. |
| `npx electron scripts/test_core_modules.js` | Suite E2E Electron principale (`scripts/tests_electron/00_setup_helpers.js` à `09_mix_search_video.js` + `99_teardown_report.js`, **349 assertions**, 0 erreur console, bac à sable isolé). |
| `npx electron scripts/test_usb_export_e2e.js` | Test E2E Electron dédié à l'onglet Export USB / Externe (détection clés, 2 passes incrémentales, dark/light). |
| `.\python_runtime\python.exe scripts\test_updaters.py` | Updaters (`app_updater.py`, `tool_updater.py`) : SemVer pré-release, timeouts, rate-limit 403/429, remplacement atomique & rollback `yt-dlp`. |
| `.\python_runtime\python.exe scripts\test_migration_and_covers.py` | Migration de bibliothèque & restauration pochettes : espace disque, chemins imbriqués, copie vérifiée, validation image Pillow, écriture atomique. |
| `.\python_runtime\python.exe scripts\test_local_mix.py` | Mix local (`local_mix.py`) : bibliothèque vide, piste unique, stats corrompues, fichiers supprimés, déduplication sans artiste. |
| `.\python_runtime\python.exe scripts\test_persistence_and_sync.py` | Persistance JSON & Sync (`playback_stats.py`, `playlist_manager.py`, `library_sync.py`, `video_sync.py`) : `.corrupt.bak`, retry Windows, anti-path traversal, anti-réentrée sync, arrêt watcher. |
| `.\python_runtime\python.exe scripts\test_usb_exporter.py` | Sanitisation FAT32, ID3v2.3, pochettes JPEG baseline `<= 500×500`, `.m3u`, clips `.mp4`, manifeste incrémental. |
| `.\python_runtime\python.exe scripts\test_fast_stream_prefetch.py` | Single-flight `yt-dlp`, headers anti-403, support `Range`, `/api/stream/prefetch`. |
| `.\python_runtime\python.exe scripts\test_atelier_lot1.py` | Staging `.downloading/`, rattrapage 2e passe, annulation propre, `check_track_gaps`, séparation WS. |
| `.\python_runtime\python.exe scripts\test_atelier_lot2.py` | Copie transactionnelle `.exp_tmp`, `suspend_library_watcher`, Multi-CD, `merge`/`overwrite`, cache atomique. |
| `.\python_runtime\python.exe scripts\test_atelier_lot3.py` | `/api/search/enrich-counts`, anti-tribute, homonymes, `SmartMatcher` singles/vidéos. |
| `.\python_runtime\python.exe scripts\test_complete_matrix.py` | Matrice complète backend (syntaxe, imports, routes). |

> **Règle de validation** : avant tout commit, vérifier `node -c` sur chaque fichier JS modifié, `audit_codebase.py` (`exit 0`), les tests Python ciblés et la suite Electron (`100 % PASS`, 0 erreur console, 0 pollution des données utilisateur).
