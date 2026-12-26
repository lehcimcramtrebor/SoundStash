# Moteur Audio, Streaming, Radios Web, Mode Ambiance & Ponts Système — SoundStash (v7.5.0)

> Document de référence des flux audio/streaming/radio/vidéo, du graphe DSP Web Audio API, de la file prioritaire, du Mix local, de la reprise de session, du contrôle du direct 30 min, du Mode Ambiance 5 univers + Mode Cinéma Ambilight et des intégrations Electron.

---

## 1. Architecture Globale & Exclusivité Mutuelle des Flux

| Composant | Fichier(s) | Rôle |
| :--- | :--- | :--- |
| **`window.AudioPlayer`** | `frontend/js/player/audio_player.js` + 9 extensions modulaires (`audio_fader_and_eq.js`, `audio_output_devices.js`, `player_session_and_queue.js`, `player_navigation_and_data.js`, `player_views_grids.js`, `player_view_all.js`, `player_unified_search.js`, `player_videos_hub.js`, `player_now_playing_and_sources.js`) | Lecteur audio unifié, vues Bibliothèque/Catalogue/Recherche, DSP 10 bandes, file prioritaire, reprise de session, `setSinkId`, pré-écoute in-place `{ keepWorkshopOpen: true }` et prefetch `N+1`. |
| **`window.LocalMixManager`** | `frontend/js/player/player_local_mix.js` + `backend/local_mix.py` | Auto-queue **Mix local** 100 % hors-ligne (3 profils, 12 familles de genres, plafond artiste, garde `PartyLock`). |
| **`window.AudioFader`** | `frontend/js/player/audio_fader_and_eq.js` | Fondus audio progressifs sin/cos (`0,5 s`, fade-in / fade-out annulables). |
| **`window.RadioManager`** | `frontend/js/player/radio_manager.js` + `backend/radio_manager.py` | Annuaire Radio Browser, favoris, bouquets/déclinaisons, contrôle du direct RAM 30 min. |
| **`window.VideoAudioManager`** | `frontend/js/video/video_player.js` | Lecteur cinéma 16:9 & concerts, synchronisation audio/FFT & Mode Cinéma Ambiance (PiP ↔ `center`). |
| **`window.SleepTimer`** | `frontend/js/extras/sleep_timer.js` | Minuteur de veille (fade-out et mode fin d'album). |

**Règle d'exclusivité mutuelle** : lancer une vidéo/clip/concert, lancer la lecture de toute la collection (`playEntireCollection`) ou déclencher le minuteur de veille (`triggerSleep`) arrête impérativement la capture backend des radios web (`POST /api/radio/stop`, arrêt du polling et `isRadioPlaying = false`).

---

## 2. Graphe Web Audio API, DSP 10 Bandes, Pré-écoute Rapide & Sorties Windows

- **Initialisation unique** : `setupAudioContext()` crée **une seule fois** le `MediaElementAudioSourceNode` attaché à `<audio>` (toute seconde création lève une `InvalidStateError` Chromium).
- **Chaîne DSP** : 10 filtres `BiquadFilterNode` (`EQ_PRESETS` + courbe canvas), compensation **Loudness physiologique** indépendante et `AnalyserNode` FFT temps réel partagé avec `AmbientVisualizer` et `VideoAudioManager`.
- **Pré-écoute en ligne accélérée (`/api/stream` + `/api/stream/prefetch`)** :
  - Backend : pool `httpx.AsyncClient` partagé, résolution `yt-dlp` single-flight (`_inflight_stream_resolutions`) transmettant les `http_headers` anti-403 et préservant le support HTTP `Range` (requis par l'égaliseur Web Audio API).
  - Frontend : `prefetchOnlineTrack(videoId)` (cache TTL 30 min) déclenché automatiquement à l'ouverture de la modale « Pistes » (1re piste), au survol/focus 150 ms des boutons Play/Casque et au démarrage (`playing`) d'une piste en ligne pour pré-chauffer `N+1`.
  - **Pré-écoute in-place & indicateur live** : `{ keepWorkshopOpen: true }` maintient l'Atelier ouvert avec `#persistent-player-bar` au premier plan (`z-index: 200110`) ; `syncPreviewPlayingState()` synchronise l'égaliseur CSS 3 barres `.preview-eq-bars` et le toggle Play/Pause dans la modale « Pistes ».
- **Sortie son Windows (`setSinkId`)** : énumération via `navigator.mediaDevices.enumerateDevices()`, flyout accessible depuis les centres de contrôle (protégé par `PartyLock` en Mode Ambiance) et persistance `localStorage`.
- **Formatage temps sécurisé** : `AudioPlayer.formatTime(sec)` vérifie `Number.isFinite(sec)` (retourne `"LIVE"` en flux infini ou `"0:00"` — fin de `Infinity:NaN`).

---

## 3. File d'Attente Prioritaire (`userQueue`), Mix Local & Reprise de Session

- **Invariant d'identité active (Phase 210)** : `playQueueTrack()` conserve `this.currentIndex` mais active `currentTrackIsFromQueue = true` + `currentQueueTrack`. Toutes les vues **doivent** utiliser `AudioPlayer.getEffectiveCurrentTrack()`, `getEffectiveActiveAlbumPath()`, `isAlbumCurrentlyActive()`, `isTrackCurrentlyPlaying()` et `getActiveTrackScrollKey()` (jamais `this.currentIndex` directement).
- **Mix local hors-ligne (`LocalMixManager`)** : boutons icônes SVG inline `.btn-track-start-mix` (sans clic droit), priorité stricte à la file manuelle, promotion/retrait/régénération auto, motifs i18n et protection `PartyLock`.
- **Smart Playback Resume (`localStorage["soundstash_saved_playback_session"]`)** : sauvegarde throttlée (2 s), pause, skip, seek, fermeture/update ; restauration silencieuse en pause au démarrage (pour une radio restaurée, `this.audio.src` reste `""`). **Invariant Phase 206** : dans `togglePlayPause()` et `play()`, tester `if (this.isRadioPlaying && this.currentRadio)` **avant** `if (!this.audio.src)`.

---

## 4. Moteur Radios Web & Contrôle du Direct 30 min (`RadioStreamManager`)

- **Tampon circulaire RAM** : `collections.deque` borné à `1800 s` (**30 minutes**, 0 écriture SSD), démultiplexeur ICY exact (`_read_exact`), blocs réguliers `24576 o` (`RadioChunk`), pré-buffer `_ready_event` (2,5 s) et arrêt propre sur `shutdown`.
- **Annuaire, Cache & Bouquets** : 4 miroirs Radio Browser en round-robin, résolution `.m3u/.m3u8/.pls`, cache pays `CONFIG_DIR/stations_cache/{cc}_stations.json` (TTL 7 j), 13 stations secours `DEFAULT_CURATED_STATIONS`, regroupement par marque (`group_stations_by_brand`) avec popover ancré en Mode Ambiance (`keepAmbient: true`, contrastes sombre & clair vérifiés).

---

## 5. Mode Ambiance (5 Univers + Mode Cinéma Ambilight), Ponts Electron & NTFS

### Mode Ambiance (`synthwave_canvas.js` + `ambient_manager.js` + `ambient.css` + `video.css`)
- **5 univers procéduraux audio-réactifs & 10 fonds `.webp` (`frontend/assets/backdrops/`)** :
  - `synthwave` (cyan `#00f0ff` / magenta `#ff6ec7`)
  - `subwoofer` (cyan électrique `#22d3ee` / violet néon `#a855f7` — fonds `subwoofer_dark.webp` & `subwoofer_light.webp`)
  - `cyberpunk_city` (cyan `#00f0ff` / jaune cyber `#facc15`, pluie/étoiles adaptatives 21:9 & 32:9)
  - `vector_wireframe` (vert phosphore `#00ff88` / émeraude `#10b981`)
  - `infinite_tetris` (vert rétro `#22c55e` / ambre `#f59e0b`, HUD `SCORE/LEVEL` décalé sous `y >= 102`)
  - Accents dynamiques pilotés par `data-ambient-universe` sur `#ambient-mode-overlay` (avec variantes contrastées en `[data-theme="light"]`, zéro emoji texte).
- **Mode Cinéma Vidéo & Halo Ambilight 4 Hz** : retrait des `controls` natifs Chromium en Ambiance, clic PiP ↔ `center` avec badge i18n, atténuation du canvas à `0.22` (~18 FPS) et échantillonnage Ambilight à 4 Hz sur mini-canvas offscreen `16×9`.
- **Stabilité, Économie GPU & Anti-Veille (`ScreenWakeLockManager`)** :
  - `#video-modal-backdrop:not(.active)` neutralisé (`display: none; pointer-events: none`) hors lecture vidéo.
  - Mode veille GPU ~10 FPS sans `ctx.shadowBlur` après 1,5 s de pause ; suspension totale sur `window-hidden` / `document.hidden`.
  - `shouldPreventSleep()` strictement égal à `Boolean(ambient && playback && !document.hidden)`, garde d'idempotence sans spam IPC et mise à jour sur `visibilitychange` (`hidden`/`visible`).
- **Dock enrichi, Auto-hide & `PartyLock`** : boutons SVG **Plein écran (`F11`)**, **File d'attente (`L`, `z-index: 10050`)** et **Horloge discrète `HH:MM`** persistée ; micro-bandeau **« À suivre »** sur les 8 dernières secondes ; suspension de `ambient-idle` (3,5 s) tant qu'un popover, tiroir, modale ou drag slider est actif ; curseur maintenu visible sur le dock épinglé ; `PartyLock.requestUnlock` sur Sortie audio Windows et Égaliseur DSP.

### Pont Electron (`main.js` / `preload.js` / `youtube_auth.js`)
- Switch `autoplay-policy=no-user-gesture-required` ; `updatePlaybackState` synchronise Systray et `ThumbarButtons` Windows FR/EN (Audio vs Radio) ; IPC `set-display-wake-lock`, `set-app-language`, `onMediaAction`, `onNavigateBack`, `window.soundstashAuth` (Chrome/Edge/Brave + CDP natif).

### Raccourcis Clavier & Souris (`frontend/js/player/shortcuts.js`)
| Touche / Action | Effet |
| :--- | :--- |
| `Espace` | Lecture / Pause universelle (Audio, Radio ou Vidéo). |
| `←` / `→` | Seek ±5 s (Audio & Vidéo `#video-modal-player`) ou Timeshift radio. |
| `Shift + ←` / `Shift + →` | Piste préc./suiv. (ou `-15s` / retour Direct en mode Radio). |
| `↑` / `↓` ou Molette | Volume ±5 % sur Audio ou Vidéo active (`M` pour Mute). |
| `N` / `V` | « En cours d'écoute » (quitte Ambiance) / Alterner affichage vidéo. |
| `T` / `Shift + T` | Activer/quitter le Mode Ambiance / changer d'univers. |
| `Shift + D` / `Shift + W` | Basculer thème Sombre ↔ Clair / Ouvrir/replier l'Atelier. |
| `E` / `L` / `P` | Égaliseur 10 bandes / File d'attente / Mode Soirée (PIN). |
| `Backspace` / Souris X1 | Navigation retour hiérarchique. |
| `F11` / `F12` | Plein écran / Réduire la fenêtre. |

### Protocole de Déverrouillage NTFS (avant édition/suppression disque)
1. `AudioPlayer.releaseAlbumHandle(targetPath)` / `AudioPlayer.suspendPlaybackIfMatching(paths)` ;
2. Mutation disque / Kid3-CLI côté backend ;
3. `AudioPlayer.resumeAfterPathRemap(...)` ou `AudioPlayer.cleanupAfterPathDelete(...)`, puis `AudioPlayer.refreshAfterCollectionMutation()`.
