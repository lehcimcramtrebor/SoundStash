# SoundStash — Index & Contexte Maître pour Agents IA (v8.2.2)

> **LIRE CE FICHIER EN PREMIER.** Il constitue la carte d'orientation concise (< 250 lignes) du projet.
> Pour approfondir un sous-système, charger **uniquement** la fiche thématique correspondante dans `docs/`.

---

## 1. Documentation Thématique (`docs/`)

| Fiche | Quand la charger |
| :--- | :--- |
| [`docs/ARCHITECTURE_BACKEND.md`](docs/ARCHITECTURE_BACKEND.md) | Routes FastAPI, SQLite WAL (`db.py`), LUFS, Paroles, Télécommande LAN, Profils USB v2, Docteur, Backup `.zip`, pipeline Innertube/`yt-dlp`/Kid3. |
| [`docs/ARCHITECTURE_FRONTEND.md`](docs/ARCHITECTURE_FRONTEND.md) | Structure des 16 CSS, 8 partials HTML et 46 modules JS (`frontend/js/*`), Mini-lecteur, `remote.html` PWA/Jukebox, Atelier flottant 6 onglets (dont Importer & Rip CD), Paramètres 7 rubriques, Manuel v8.2.2 & Guide de démarrage. |
| [`docs/AUDIO_ENGINE.md`](docs/AUDIO_ENGINE.md) | `AudioPlayer`, `AudioFader`, LUFS GainNode, `audio_gapless.js`, DSP 10 bandes, `userQueue`, **Mix local**, Radios Web & timeshift 30 min, **Mode Ambiance 5 univers + Cinéma Ambilight**, ponts Electron. |
| [`docs/CHANGELOG_ARCHIVE.md`](docs/CHANGELOG_ARCHIVE.md) | Historique détaillé des versions **v7.0.0 → v8.2.0** (à ne lire qu'en cas d'analyse de régression). |
| [`docs/CHANGELOG_LEGACY_v1_v6.md`](docs/CHANGELOG_LEGACY_v1_v6.md) | Archive historique antérieure (**v1.0 → v6.2.0**, Phases 1 à 211 & audit initial `§12`). |

### Protocole de Maintenance du Contexte
- **Ne jamais gonfler `AGENT_CONTEXT.md` au-delà de ~250 lignes** : toute nouvelle règle métier va dans la fiche `docs/` concernée, et tout journal de phase dans `docs/CHANGELOG_ARCHIVE.md`.
- **Aucune dépendance lourde** (ni Python, ni npm) sans validation utilisateur explicite.

---

## 2. Vue d'Ensemble & Stack Technique

**SoundStash** (`v8.2.2`) est une application desktop Windows (Electron + FastAPI Python) dédiée à la recherche, au téléchargement, au taggage haute précision (Kid3-CLI, MusicBrainz, iTunes/Apple Music), à l'écoute audiophile (Lecteur local, normalisation **LUFS**, **Gapless**, **paroles `.lrc`/embarquées**, **Mix local** hors-ligne, Hub Vidéo 16:9, Radios Web avec timeshift 30 min, Mode Ambiance 5 univers + Mode Cinéma Ambilight), au contrôle mobile **LAN opt-in**, à l'intégration Windows native (**Tray**, **Thumbar**, **Mini-lecteur**), à l'**Export USB v2** (profils SQLite + Diff incrémental) et à la maintenance (**Docteur** + **Backup `.zip`**).

- **Packaging** : Electron (`main.js`, `preload.js`, `electron_tray_mini.js`, `youtube_auth.js`, `electron-builder.json`, `scripts/afterPack.js`).
- **Backend** : Python 3.11.9 embarqué (`python_runtime/python.exe`), FastAPI + Uvicorn sur `127.0.0.1:8000` (`backend/app.py` + 12 routeurs `backend/routers/*.py` dont `cd_rip_router.py` localhost-only + packages `backend/tagger_pkg/` et `backend/cd_ripper_pkg/` + SQLite WAL `backend/db.py`).
- **Outils embarqués (`bin/`)** : `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `kid3/kid3-cli.exe` (priorité absolue via `resolve_tool()`).
- **Frontend** : HTML/CSS/JS Vanilla modulaire (zéro bundler, compatible `onclick` inline), bilingue FR/EN temps réel (`frontend/locales/fr.json` & `en.json` — **618/618** clés, zéro emoji texte, icônes SVG `frontend/js/core/icons.js`).
- **Thèmes** : Mode Sombre (défaut) & Mode Clair (`[data-theme="light"]`, bascule `Shift+D`), accent unifié rouge/corail `--accent` et accents dynamiques par univers en Mode Ambiance.

---

## 3. Règles d'Or & Invariants Critiques (À NE JAMAIS CASSER)

1. **Redémarrage requis sur le backend** : toute modification de `backend/*.py` exige un redémarrage complet d'Electron (`uvicorn` ne fait pas de hot-reload).
2. **Base SQLite WAL (`backend/db.py`)** : `PRAGMA journal_mode=WAL`, `user_version=1`, quarantaine auto `.corrupt.bak`, fermeture propre `close_all_connections()` (checkpoint `TRUNCATE`) via `POST /api/system/shutdown` (loopback-only, `<= 500 ms` avant `taskkill`), au shutdown FastAPI et avant migration. Jamais de `.db*` dans `electron-builder.json` ni dans un backup `.zip`.
3. **Isolation `yt-dlp` & Staging `.downloading/`** : appel direct via `asyncio.create_subprocess_exec`, staging isolé dans `temp_downloads/.downloading/<task_id>/`, rattrapage 2e passe ciblé, déplacement atomique en fin de chaîne et purge au démarrage.
4. **Séparation WS `temp_updated` / `library_updated`** : un changement dans `temp_downloads/` ne doit jamais invalider la Collection Maître du Lecteur.
5. **Intégration transactionnelle & Stockage Portable `.soundstash/`** : copie 2 phases (`.exp_tmp`) sous `suspend_library_watcher()`, playlists/stats/radios dans `<library_dir>/.soundstash/` (`@library/`, `@video/`, `atomic_write_json`).
6. **Normalisation LUFS, Gapless & Paroles locales** : analyse `ffmpeg` bornée `[-12, +12]` dB avec garde True Peak (`loudness_analyzer.py`), `GainNode` Web Audio dédié, deck secondaire local (`audio_gapless.js`, coupé sur Radio/Vidéo/Crossfade), paroles hors-ligne (`lyrics_service.py` : `.lrc` puis tags embarqués).
7. **Télécommande LAN Jukebox opt-in & Sécurité** : `remote_enabled: false` par défaut ; mini-serveur FastAPI isolé (`0.0.0.0:8766`), PWA plein écran 4 onglets (dont **En ligne**), Multi-PC (`remote_instance_name`/`id`), PIN Invité (RAM 12 h) vs PIN Propriétaire permanent (PBKDF2-HMAC-SHA256), **9 permissions granulaires indépendantes** (`volume`, `playback`, `skip_seek`, `direct_play`, `queue`, `radios`, `ambient`, `download`, `online`), séparation stricte Admin (pilotage PC uniquement + Sas PC) vs Invité (export mobile Bibliothèque libre / En ligne sur validation), moteur unifié `PendingRequests` TTL 10 min synchronisé PC/Owner (y compris par-dessus les paroles plein écran), exports invités isolés dans `temp_guest_exports/` (zéro persistance, cookie `HttpOnly` HMAC, jamais dans `_get_allowed_media_roots()`), Sas PC Propriétaire par `sas_id` opaque, tiroir `#remote-drawer` + forçage bords plein écran uniquement, diagnostic Pare-feu Windows confirmé, routes sensibles absentes du LAN (404), respect strict de `PartyLock`.
8. **Export USB v2, Docteur & Backup `.zip`** : profils SQLite + diff incrémental avec manifeste `.soundstash_usb_manifest.json` protégeant les fichiers tiers + mode par playlist (`artist_album` conservant le vrai `track_number` vs `playlist_folder`) ; Docteur non destructif avec confinement chemin et quarantaine `.soundstash_quarantine/` ; Backup `.zip` avec anti Zip-Slip, anti zip-bomb, SHA-256, exclusion cookies/secrets/`remote_instance_id` et snapshot `pre_restore_*.zip`.
9. **Mode Ambiance (ZONE INTOUCHABLE)** : `frontend/css/ambient.css`, `frontend/js/ambient/*`, `frontend/assets/backdrops/*`, `scripts/capture_themes.js` — 5 univers + Mode Cinéma Ambilight, anti-veille stricte, veille GPU ~10 FPS en pause.
10. **Web Audio API, Radios Web & `PartyLock`** : `MediaElementAudioSourceNode` créé une seule fois ; handlers `/api/radio/*` synchrones ; dans `togglePlayPause()` tester `isRadioPlaying && currentRadio` avant `!this.audio.src` ; toute action destructive/config/export/télécommande/mini-lecteur passe par `PartyLock.requestUnlock(...)`.

---

## 4. Arborescence Synthétique du Dépôt

```text
SoundStash/
├── AGENT_CONTEXT.md           # Ce fichier (index maître < 250 lignes)
├── main.js / preload.js       # Processus principal Electron, IPC, WakeLock
├── electron_tray_mini.js      # System Tray Windows, Thumbar RGBA, Mini-lecteur flottant
├── youtube_auth.js            # Auth YouTube via navigateur Chromium système + CDP natif
├── electron-builder.json      # Packaging Windows NSIS + Portable (exclusions scripts/docs/*.db*)
├── package.json               # Version v8.2.2, scripts npm & dépendances Electron
├── bin/                       # yt-dlp.exe, ffmpeg.exe, ffprobe.exe, kid3/kid3-cli.exe
├── build/                     # icon.ico, icon.png
├── docs/                      # ARCHITECTURE_BACKEND.md, ARCHITECTURE_FRONTEND.md, AUDIO_ENGINE.md,
│                              # CHANGELOG_ARCHIVE.md (v7.x–v8.x), CHANGELOG_LEGACY_v1_v6.md (v1–v6)
├── backend/                   # FastAPI (app.py, ws_manager.py, schemas.py, deps.py, config.py)
│   ├── db.py                  # Fondation SQLite WAL (tracks, albums, usb_profiles, app_meta)
│   ├── loudness_analyzer.py   # Worker ReplayGain / LUFS via ffmpeg + garde True Peak
│   ├── lyrics_service.py      # Paroles locales (.lrc multi-encodages + tags embarqués)
│   ├── qr_svg.py              # Générateur QR code ISO/IEC 18004 SVG 100 % hors-ligne
│   ├── remote_control.py      # Mini-serveur FastAPI LAN isolé (PIN 6 chiffres, WS/REST)
│   ├── usb_profiles.py        # Profils USB SQLite, manifeste atomique & diff incrémental
│   ├── library_doctor.py      # Diagnostic doublons/bitrate/corruption & quarantaine sûre
│   ├── profile_backup.py      # Export/restauration .zip portable (anti Zip-Slip/zip-bomb)
│   ├── routers/               # 12 routeurs APIRouter métier (dont remote, doctor_backup & cd_rip localhost-only)
│   ├── cd_ripper_pkg/         # Rip CD Win32 IOCTL (GENERIC_READ), TOC/DiscID/CD-Text, FFmpeg 6 formats, MusicBrainz/CAA & CdRipperManager
│   └── tagger_pkg/            # 11 modules spécialisés derrière backend/tagger.py
├── frontend/
│   ├── index.html             # Squelette HTML assemblé côté FastAPI avec partials/*.html
│   ├── mini_player.html       # Fenêtre Mini-lecteur flottant Windows (Electron)
│   ├── remote.html            # Interface web mobile LAN autonome (0 CDN/Google Fonts)
│   ├── partials/              # 8 fragments HTML équilibrés
│   ├── css/                   # 16 feuilles CSS (incl. lyrics.css, mini_player.css)
│   ├── js/                    # 45 modules JS (incl. audio_gapless, lyrics_viewer,
│   │                          # mini_player*, remote_bridge, usb_profiles_ui, doctor_and_backup_ui)
│   ├── locales/               # fr.json & en.json (618/618 clés paritaires, 0 emoji)
│   └── assets/backdrops/      # 10 fonds WebP (5 univers × dark/light)
└── scripts/                   # audit_codebase.py, afterPack.js & suites de tests (voir §5)
```

---

## 5. Suites de Tests & Validation Obligatoire

| Commande | Portée |
| :--- | :--- |
| `.\python_runtime\python.exe scripts\audit_codebase.py` | Audit statique global : cache-busters `?v=8.2.2`, parité i18n, verrous imbriqués, déréférencements DOM. |
| `npx electron scripts/test_core_modules.js` | Suite E2E Electron (`scripts/tests_electron/00_setup_helpers.js` à `18_editor_tags_persistence.js` + `99_teardown_report.js`, **414 assertions**, 0 erreur console, bac à sable isolé + géométrie responsive 760–2560 px). |
| `npx electron scripts/test_usb_export_e2e.js` | Test E2E Electron dédié à l'onglet Export USB / Externe (détection clés, 2 passes incrémentales, dark/light). |
| `python scripts/test_sqlite_index.py` | SQLite WAL, schema v1, upsert/recherche, préservation v8, quarantaine `.corrupt.bak`, multi-threads, fermeture Windows. |
| `python scripts/test_loudness_analyzer.py` | Parsing `loudnorm`, gain dB + True Peak, bornes `[-12, +12]`, persistance SQLite, arrêt worker. |
| `python scripts/test_lyrics_service.py` | `.lrc` multi-encodages, `[offset:±ms]`, multi-timestamps, tags embarqués, confinement chemin. |
| `python scripts/test_remote_control.py` | QR SVG hors-ligne, PIN/429 brute-force, révocation, isolation 404 routes sensibles, blocage `PartyLock`. |
| `python scripts/test_usb_profiles.py` | CRUD profils SQLite, sync incrémentale 2 passes, diff `+ / ~ / = / -`, protection hors-manifeste & anti-traversal. |
| `python scripts/test_doctor_and_backup.py` | Doublons exacts/hash cache/probables, faible bitrate, corruption, quarantaine ; backup/restore `.zip`, Zip-Slip, zip-bomb, SHA-256. |
| `python scripts/test_updaters.py` | Updaters (`app_updater.py`, `tool_updater.py`) : SemVer pré-release, timeouts, rate-limit, rollback `yt-dlp`. |
| `python scripts/test_migration_and_covers.py` | Migration de bibliothèque & restauration pochettes : espace disque, copie vérifiée, validation Pillow, écriture atomique. |
| `python scripts/test_local_mix.py` | Mix local (`local_mix.py`) : bibliothèque vide, piste unique, stats corrompues, déduplication. |
| `python scripts/test_persistence_and_sync.py` | Persistance JSON & Sync : `.corrupt.bak`, retry Windows, anti-path traversal, anti-réentrée sync, arrêt watcher. |
| `python scripts/test_usb_exporter.py` | Sanitisation FAT32, ID3v2.3, pochettes JPEG baseline `<= 500×500`, `.m3u`, clips `.mp4`, manifeste incrémental. |
| `python scripts/test_fast_stream_prefetch.py` | Single-flight `yt-dlp`, headers anti-403, support `Range`, `/api/stream/prefetch`. |
| `python scripts/test_atelier_lot1.py` | Staging `.downloading/`, rattrapage 2e passe, annulation propre, `check_track_gaps`, séparation WS. |
| `python scripts/test_atelier_lot2.py` | Copie transactionnelle `.exp_tmp`, `suspend_library_watcher`, Multi-CD, `merge`/`overwrite`, cache atomique. |
| `python scripts/test_atelier_lot3.py` | `/api/search/enrich-counts`, anti-tribute, homonymes, `SmartMatcher` singles/vidéos. |
| `python scripts/test_cd_toc_discid.py` / `test_cd_extractor_ffmpeg.py` / `test_cd_service_api.py` | Rip CD : Win32 IOCTL, TOC/DiscID/CD-Text, extraction FFmpeg 6 formats + paranoid C2/jitter, API localhost-only, Sas, Multi-CD & isolation `remote_app` (404). |
| `python scripts/test_editor_tag_persistence.py` | Persistance réelle des tags Éditeur (Sas `temp_downloads` + Collection, `.mp3`/`.m4a`/`.flac`/`.ogg`/`.opus`, verrous `FILE_LOCKED`). |

| `python scripts/test_complete_matrix.py` | Matrice d'intégration transversale complète backend/API. |

> **Règle de validation** : avant tout commit, vérifier `node -c` / `py_compile`, `audit_codebase.py` (`exit 0`), les tests Python ciblés (**17 suites**) et la suite Electron (**414/414 PASS**, 0 erreur console, 0 pollution des données utilisateur).
