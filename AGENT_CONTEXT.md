# SoundStash — Contexte Agent IA (Index Compact)
**Dernière mise à jour** : 2026-12-21 · **Version** : v7.2.1 · **Phase** : v7.2.1 — Auto-refresh YouTube silencieux au démarrage, Unification esthétique & alignement version

> **Point d'entrée unique pour tout agent IA** reprenant le travail sur SoundStash.
> Ce fichier est volontairement maintenu **court (< 250 lignes)**. Les détails d'architecture et l'historique complet vivent dans `docs/` et `.gemini/rules/`.

---

## ⚠️ Protocole de Mise à Jour Documentaire (Obligatoire)

1. Effectuer la modification dans le code et lancer les vérifications adaptées (`py_compile`, `node -c`, tests).
2. **Ne jamais faire grossir `AGENT_CONTEXT.md` au-delà de 250 lignes** :
   - Nouvelle **règle métier / contrainte technique pérenne** → mettre à jour la section concernée ici et/ou la fiche `docs/*.md` du domaine.
   - Récit détaillé d'une **nouvelle phase** → ajouter l'entrée en tête de `docs/CHANGELOG_ARCHIVE.md`.
   - Mettre à jour la ligne **`**Dernière mise à jour**`** en haut de ce fichier.

---

## 📚 Index Documentaire — Quand lire quelle fiche

| Besoin | Fichier de référence |
| :--- | :--- |
| **Updater in-app, fermeture NSIS, versioning** *(règle sanctuarisée)* | [.gemini/rules/app-updater.md](.gemini/rules/app-updater.md) & [docs/APP_UPDATER_ARCHITECTURE.md](docs/APP_UPDATER_ARCHITECTURE.md) |
| **Backend Python (26 modules + `tagger_pkg/`), 150 routes API, `yt-dlp`, Kid3, MusicBrainz, sync, `local_mix.py`** | [docs/ARCHITECTURE_BACKEND.md](docs/ARCHITECTURE_BACKEND.md) |
| **Frontend modulaire (38 JS, 14 CSS), guide d'intervention rapide** | [docs/ARCHITECTURE_FRONTEND.md](docs/ARCHITECTURE_FRONTEND.md) |
| **AudioPlayer, DSP 10 bandes, file prioritaire, Radios Web 30 min, Ambiance, raccourcis** | [docs/AUDIO_ENGINE.md](docs/AUDIO_ENGINE.md) |
| **Historique intégral Phases 1–211 & audit initial** *(investigation uniquement)* | [docs/CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md) |

---

## 1. Présentation, Stack & Lancement

**SoundStash** est une application de bureau Electron (Windows) permettant d'écouter sa discothèque et des radios web avec contrôle du direct (30 min), de télécharger depuis YouTube Music, de retagger avec Kid3-CLI et d'exporter une collection organisée.

| Couche | Technologie |
| :--- | :--- |
| Interface | Electron 33 + HTML/CSS/JS vanilla (`frontend/`, globals `window.*`) |
| Backend | FastAPI + Uvicorn (`backend/app.py`, port `8000`) |
| Runtime Python | Embarqué dans `python_runtime/python.exe` |
| Outils embarqués | `bin/yt-dlp.exe` (`nightly@2026.12.18.232715`), `bin/ffmpeg.exe`, `bin/ffprobe.exe`, `bin/kid3/kid3-cli.exe` |
| APIs externes | YouTube Music Innertube (`WEB_REMIX`), MusicBrainz REST, Apple Music/iTunes Genre, Radio Browser |
| Logging | `backend/logger.py` → `logs/soundstash.log` (rotatif 5 Mo × 3, UTF-8) |

```text
main.js (Electron) → spawn python_runtime/python.exe -m uvicorn backend.app:app --port 8000
```
- **Rechargement** : toute modification de `backend/*.py` exige un **redémarrage complet d'Electron**. Les fichiers `frontend/*` sont servis sans cache (`NoCacheStaticFiles`).
- **`CONFIG_DIR` portable** (`backend/config.py`) : racine du projet en développement vs `%APPDATA%\SoundStash` en mode packagé (`_is_packaged == True`).

---

## 2. Règles Absolues & Invariants Critiques

### Build, Packaging & Updater *(sanctuarisé)*
- ❌ **NE JAMAIS lancer `npm run dist:*`** ni aucune compilation/build Electron sans demande explicite de l'utilisateur.
- ✅ **Installeur NSIS (`install-update` IPC)** : `spawn(installerPath, [], { detached: true, stdio: 'ignore' })` + `child.unref()`, `mainWindow.removeAllListeners('close')`, `hide()`, `tray.destroy()`, arrêt Python via **`taskkill /pid ${pid} /F` SANS `/T`** (*prohibition formelle de `/T`*), puis `app.exit(0)` à 400 ms.
- ✅ **Source unique de version** : `package.json` → `scripts/afterPack.js` → `backend/version.json` → `get_current_app_version()` / `#app-installed-version` (normalisation SemVer `re.sub(r'^[vV\.\s]+', '', tag)`).

### Vérité Tag-First, Rangement & Collection
- ✅ **Vérité Tag-First** : les tags audio font foi sur les dossiers/fichiers (`LibrarySync` / `VideoSync`). Toute mutation (`collection_editor.py`) passe sous `_sync_mutation_guard()` (`LibrarySync._sync_lock` + `.sync_fingerprint.json` + événement `library_updated`, garantissant `actions_count == 0`).
- ✅ **Albums studio** : titres purs et intacts (sauf `(feat. X)` injecté par MusicBrainz).
- ✅ **Singles / Rips** : dans `Singles & Rips` avec `(Nom Album Origine)` dans le titre.
- ✅ **Playlists** : suffixe **`[Playlist]`** obligatoire dans le nom du dossier.
- ✅ **Vidéos / Clips MP4** : dossier racine séparé (`video_export_dir` / `Vidéos SoundStash/`), jamais dans la musique.
- ✅ **Concerts & œuvres longues (≥ 20 min)** : rangés dans `Artiste/Concerts` (sans muter en vidéo les pistes audio officielles `MUSIC_VIDEO_TYPE_ATV` « Live »).
- ✅ **Multi-CDs** : agrégation virtuelle et aplatissement physique harmonisé ; retrait universel de `- Topic` / `- Thème`.
- ✅ **Sas spéciaux** : `_imports` (glisser-déposer auto-classé), `_external`, `_Hors_Analyse` ; exclusion stricte des résidus `.part`.
- ✅ **Déverrouillage NTFS** : toujours appeler `AudioPlayer.releaseAlbumHandle()` / `suspendPlaybackIfMatching()` avant renommage, retag Kid3 ou mise à la Corbeille Windows (Corbeille par défaut).

### Recherche Innertube, `yt-dlp`, Cookies & Kid3-CLI
- ✅ **Discrimination stricte** : `OLAK` / `MPREb_` = albums officiels (jamais des playlists `PL...`) ; sous-types `1–3 = single`, `4–6 = ep`, `≥ 7 = album`.
- ✅ **Qualité & Cookies** : priorité **AAC 256 kbps (`itag 141`)** si `cookies.txt` valide (y compris en reconstitution `integrate_substitute_track`), sinon mode anonyme avec pauses anti rate-limit (`cooldown_album=30s`, `cooldown_single=10s`).
- ✅ **Alerte cookies expirés** : jamais intrusive au démarrage sur le Lecteur ; affichée **uniquement** à l'ouverture de l'Atelier (`notifyExpiredCookiesOnWorkshopOpen`).
- ✅ **`yt-dlp` sécurisé** : appel direct `create_subprocess_exec`, `--windows-filenames`, `--newline`, `--parse-metadata` préservant l'artiste natif, lecture stdout par chunks de 4 096 o (`split [\r\n]`), détection dossier en 5 étapes, déduplication 3 niveaux, diagnostics défis JS (`yt_dlp_outdated`).
- ✅ **Anti-régression `yt-dlp`** (`backend/tool_updater.py`) : `_parse_version_tuple()` contourne le cooldown 24h si le binaire embarqué est plus ancien que `last_version`.
- ✅ **Kid3-CLI** : session batch `stdin` avec **`select none` obligatoire avant chaque `select`**, guillemets échappés et timeout 30s.
- ✅ **MusicBrainz** : rate-limit strict **1 req/s** (`sleep(1.1)`), User-Agent obligatoire, cache mémoire `_MB_TRACK_ARTISTS_CACHE`, alignement sur `pos_key` et total `.album_meta.json`.

### Audio, Radios Web, UI, Sécurité & i18n
- ✅ **File prioritaire `userQueue` (Phase 210)** : `playQueueTrack()` préserve `currentIndex` ; l'UI doit utiliser `getEffectiveCurrentTrack()` / `isTrackCurrentlyPlaying()` et `data-track-path` sans jamais retomber sur `currentIndex` quand `currentTrackIsFromQueue === true`.
- ✅ **Reprise session Radio (Phase 206)** : dans `togglePlayPause()` et `play()`, intercepter `if (this.isRadioPlaying && this.currentRadio)` **avant** `if (!this.audio.src)` pour éviter de lancer toute la collection.
- ✅ **Radios Web (`RadioStreamManager`)** : tampon circulaire RAM FIFO 30 min (`1800s`, 0 écriture SSD), démultiplexeur ICY `_read_exact`, accumulateur `24576` octets ; handlers `/api/radio/*` conservés en `def` synchrone (threadpool FastAPI).
- ✅ **Exclusivité mutuelle** : lancer une vidéo, la collection ou le `SleepTimer` coupe obligatoirement le flux radio (`/api/radio/stop`).
- ✅ **Mode Édition Collection** : toujours désactivé au démarrage, *Atelier-Gated* et automatiquement verrouillé par `PartyLock.lock()` (PIN Mode Soirée).
- ✅ **Architecture Frontend** : pas de bundler/ESM cassant les handlers inline `onclick="..."` — API exposées sur `window` ; hiérarchie Z-Index sanctuarisée (Header `1500`, Tiroir Atelier `200 000`, Modales `300 000+`).
- ✅ **Bilinguisme FR/EN** : `window.I18n` / `window.t()` réversible à chaud (`#cfg-language`, `#wizard-language-select`) + IPC `set-app-language` (Systray & `ThumbarButtons`).

---

## 3. Architecture Condensée du Dépôt

```text
SoundStash/
├── AGENT_CONTEXT.md           # Ce fichier (index compact < 250 lignes)
├── main.js / preload.js       # Electron 33, Systray, Thumbar, IPC, Updater
├── package.json               # Version centrale (7.2.1) & scripts npm
├── electron-builder.json      # Config packaging portable / NSIS
├── Build_Environment.bat      # Bootstrap, tests & menu build
├── backend/                   # 25 modules Python + 9 routeurs APIRouter (voir docs/ARCHITECTURE_BACKEND.md)
│   ├── app.py                 # Point d'entrée FastAPI épuré (147 l., startup/shutdown, /ws/logs, /static)
│   ├── ws_manager.py / schemas.py / deps.py  # Socle WebSocket, 55 modèles Pydantic & helpers partagés
│   ├── routers/               # 9 routeurs métier (system, search_download, streaming_covers, workshop_albums, library_collection, videos, playlists_stats, radio, exporter)
│   ├── config.py / logger.py  # Config portable & logging rotatif
│   ├── tagger.py              # Façade (98 l.) ré-exportant backend/tagger_pkg/ (11 modules : text_utils, musicbrainz, covers, album_info, uniformize, export…)
│   ├── downloader.py / ytm_client.py / genre_service.py
│   ├── library_indexer.py / library_sync.py / library_curator.py / library_migrator.py
│   ├── collection_editor.py / cover_restorer.py / video_indexer.py / video_sync.py
│   ├── playlist_manager.py / playback_stats.py / local_mix.py / radio_manager.py / exporter.py
│   ├── app_updater.py / tool_updater.py / version.json
├── frontend/                  # Interface (voir docs/ARCHITECTURE_FRONTEND.md)
│   ├── index.html             # Squelette DOM (1 173 l.) assemblant 8 partials côté serveur
│   ├── partials/              # 8 fragments HTML (onglets Atelier, modales, overlay Ambiance, guide)
│   ├── app.js / style.css     # Orchestrateur JS & point d'entrée @import CSS
│   ├── css/                   # 14 feuilles CSS spécialisées
│   ├── js/                    # 38 modules JS (core, ambient, playlists, extras, workshop, editor, library, player, video)
│   ├── locales/               # Dictionnaires i18n JSON (fr.json, en.json)
│   ├── assets/backdrops/      # 8 fonds .webp actifs
│   └── playlist_covers/       # 23 pochettes SVG prédéfinies
├── bin/                       # yt-dlp.exe, ffmpeg.exe, ffprobe.exe, kid3/kid3-cli.exe (ignorés Git)
├── python_runtime/            # Python embarqué (ignoré Git)
├── scripts/                   # afterPack.js, bootstrap_dependencies.py, test_core_modules.js, test_client_script.js, deploy_audit_fixes.py, ...
├── docs/                      # Fiches thématiques & changelog archivé
└── .gemini/rules/             # Règles sanctuarisées (app-updater.md)
```

---

## 4. Commandes Utiles (PowerShell)

```powershell
# Vérifier la syntaxe Python / JavaScript après modification
python -m py_compile backend/app.py backend/downloader.py backend/tool_updater.py
node -c frontend/app.js frontend/js/player/audio_player.js

# Suite de tests modulaires sous Electron réel (229 tests, 0 erreur console attendue)
npx electron scripts/test_core_modules.js

# Suivre / vider les logs applicatifs
Get-Content "logs\soundstash.log" -Wait -Encoding UTF8
Set-Content "logs\soundstash.log" -Value ""

# Synchronisation dev SRC / DIST / INST + app.asar (SHA256) — uniquement si nécessaire
python scripts/deploy_audit_fixes.py
```
