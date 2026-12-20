# Moteur Audio, Radios Web, Ambiance & Ponts Système — SoundStash (v6.2.0)

> Document de référence des flux audio/radio/vidéo, du graphe DSP Web Audio API, de la file prioritaire, de la reprise de session, du contrôle du direct (timeshifting) et des intégrations Electron.

---

## 1. Architecture Globale & Exclusivité Mutuelle des Flux

| Composant | Fichier(s) | Rôle |
| :--- | :--- | :--- |
| **`window.AudioPlayer`** | `frontend/js/player/audio_player.js` (noyau, 2 630 l.) + 9 extensions modulaires : `audio_fader_and_eq.js` (590 l.), `audio_output_devices.js` (398 l.), `player_session_and_queue.js` (1 046 l.), `player_navigation_and_data.js` (1 379 l.), `player_views_grids.js` (1 374 l.), `player_view_all.js` (1 136 l.), `player_unified_search.js` (1 149 l.), `player_videos_hub.js` (850 l.), `player_now_playing_and_sources.js` (1 835 l.) | Lecteur audio unifié, vues Bibliothèque/Catalogue/Recherche, DSP 10 bandes, file prioritaire, reprise de session, `setSinkId`. |
| **`window.AudioFader`** | `frontend/js/player/audio_fader_and_eq.js` | Fondus audio progressifs sin/cos (`0,5 s`, fade-in / fade-out annulables). |
| **`window.RadioManager`** | `frontend/js/player/radio_manager.js` (1 833 l.) + `backend/radio_manager.py` (1 547 l.) | Annuaire Radio Browser, favoris, bouquets/déclinaisons, contrôle du direct RAM 30 min. |
| **`window.VideoAudioManager`** | `frontend/js/video/video_player.js` (1 251 l.) | Lecteur cinéma 16:9 & concerts, synchronisation audio/FFT avec le Mode Ambiance. |
| **`window.SleepTimer`** | `frontend/js/extras/sleep_timer.js` (220 l.) | Minuteur de veille (fade-out et mode fin d'album). |

**Règle d'exclusivité mutuelle** : lancer une vidéo/clip/concert, lancer la lecture de toute la collection (`playEntireCollection`) ou déclencher le minuteur de veille (`triggerSleep`) arrête impérativement la capture backend des radios web (`POST /api/radio/stop`, arrêt du polling et `isRadioPlaying = false`).

---

## 2. Graphe Web Audio API, DSP 10 Bandes, Loudness & Sorties Windows

- **Initialisation unique** : `setupAudioContext()` crée **une seule fois** le `MediaElementAudioSourceNode` attaché à l'élément `<audio>` (toute seconde création lève une `InvalidStateError` Chromium).
- **Chaîne DSP** :
  - 10 filtres `BiquadFilterNode` pilotés par `EQ_PRESETS` ou les curseurs personnalisés (`onFaderInput`, `applyEqualizerGains`, courbe canvas `renderEqualizerCurve`).
  - Compensation **Loudness physiologique** indépendante (`setLoudness`, `applyLoudnessGains`, `updateLoudnessUI`).
  - `AnalyserNode` FFT temps réel exposé via `getAudioFrequencies()` et `getAudioWaveform()` pour le visualiseur Mode Ambiance à 60 FPS (et partagé avec `VideoAudioManager`).
- **Fondus `AudioFader`** : transitions sinusoïdales (fade-in) et cosinusoïdales (fade-out) traquées dans `activeFades` pour annulation instantanée sur skip/seek. Contournées à l'amorçage d'un flux radio afin d'éviter tout artefact sonore.
- **Sélection de sortie son Windows (`setSinkId`)** : énumération via `navigator.mediaDevices.enumerateDevices()`, catégorisation iconographique (`getDeviceCategory`), flyout accessible depuis les centres de contrôle et persistance dans `localStorage`.

---

## 3. File d'Attente Prioritaire (`userQueue`) & Invariant d'Identité Active (Phase 210)

`playQueueTrack()` conserve volontairement `this.currentIndex` (pour sauvegarder la position dans l'album d'origine via `playbackContext`) tout en activant :
- `this.currentTrackIsFromQueue = true`
- `this.currentQueueTrack = <objet piste prioritaire>`

**Règle absolue (anti-régression surlignage / égaliseur / scroll)** :
- Toutes les vues et sous-systèmes (`updatePlayStateUI`, `openAlbumDetail`, `renderPlayerTab`, `updateActiveTrackInAllContainer`, catalogue `Tout`, recherche dense/unifiée, `scrollToActiveTrack`, `syncSystemMediaState`, `recordCurrentTrackPlay`, `updateHeaderNowPlayingButton`, `AmbientVisualizer.syncState`, `navigateToCurrentlyPlaying`) **doivent** utiliser :
  - `AudioPlayer.getEffectiveCurrentTrack()`
  - `AudioPlayer.getEffectiveActiveAlbumPath()`
  - `AudioPlayer.isAlbumCurrentlyActive(albumPath)`
  - `AudioPlayer.isTrackCurrentlyPlaying({ trackPath, albumPath, trackIndex, title, streamUrl })`
  - `AudioPlayer.getActiveTrackScrollKey()` + attribut DOM `data-track-path`.
- **Interdiction formelle** de retomber sur `this.currentIndex` lorsqu'un titre provient de `userQueue`.

---

## 4. Smart Playback Resume (Audio & Radio — Phases 185, 205, 206)

- **Clé de persistance** : `localStorage["soundstash_saved_playback_session"]`.
- **Sauvegarde continue (`savePlaybackSession`)** : déclenchée de façon throttlée (toutes les 2 s en lecture), à la pause, au changement de piste, au seek, sur `beforeunload`/`pagehide`, avant `confirmQuit` et avant `installUpdate`.
  - Mémorise l'album actif, une fenêtre de **200 pistes** autour de l'index courant (réhydratée intégralement par `hydrateRestoredAllCollection()` pour les collections > 400 titres), `currentIndex`, `currentTime`, `isShuffle`, `repeatMode`, `userQueue`, ainsi que `isRadio: true, currentRadio` pour les flux radio.
- **Restauration silencieuse au démarrage (`restoreSavedPlaybackSession`)** :
  - Pré-charge l'UI (barre de lecture persistante, Grand Écran `En cours d'écoute`, `RadioManager.state.currentStation`) en **état pause** avec toast informatif unique (`notifiedOnRestore`).
  - Pour une radio restaurée, `this.audio.src` reste volontairement vide (`""`) afin de ne consommer aucune bande passante avant que l'utilisateur n'appuie sur Play ou `Espace`.
- **Invariant critique Phase 206** : dans `AudioPlayer.togglePlayPause()` et `AudioPlayer.play()`, tester **en priorité absolue** `if (this.isRadioPlaying && this.currentRadio)` **avant** `if (!this.audio.src)` — sans quoi l'absence de `src` déclenche le repli `playEntireCollection()`. Si la session est restaurée (`_isRestoringSavedSession` ou `!_hasPlayedInCurrentRun`), déléguer à `RadioManager.playStation(this.currentRadio, { forceReload: true })`. Même garde dans `RadioManager.seekOffset()`.

---

## 5. Moteur Radios Web & Contrôle du Direct 30 min (`RadioStreamManager`)

### Architecture Mémoire & Anti-Grésillement
- **Tampon circulaire RAM** : `collections.deque` borné à `MAX_BUFFER_SECONDS = 1800` (**30 minutes**, ~30–40 Mo en RAM, FIFO éphémère, **0 écriture disque/SSD**).
- **Démultiplexeur ICY exact** : lecture stricte via `_read_exact` selon `icy-metaint`, extrayant `StreamTitle` (`Artiste — Titre`) sans jamais injecter d'octets texte dans les trames MP3/AAC.
- **Accumulateur de blocs réguliers** : `TARGET_CHUNK_SIZE = 24576` octets (~1,5 s à 128 kbps) encapsulés dans `RadioChunk` (`seq` strictement monotone, horodatage, durée réelle), supprimant les micro-paquets qui provoquaient des famines/grésillements Chromium.
- **Pré-buffer synchrone** : `RadioStreamManager.start()` attend `_ready_event` (timeout 2,5 s, ~2–3 blocs / ~50 Ko) ; lors de la première connexion à `/api/radio/stream?offset=X`, le backend envoie immédiatement une rafale des derniers blocs.
- **Arrêt propre** : `iter_audio` intercepte `(GeneratorExit, Exception)` pour libérer immédiatement le flux ; `stream_manager.stop()` est appelé sur `shutdown` et `/api/system/graceful-shutdown`.

### Annuaire, Cache Pays & Bouquets
- **Miroirs Radio Browser** : round-robin sur 4 miroirs (`de1`, `all`, `nl1`, `at1.api.radio-browser.info`) + résolution automatique `.m3u` / `.m3u8` / `.pls`.
- **Cache local par pays** : `CONFIG_DIR / "stations_cache/{cc}_stations.json"` (TTL 7 jours), pré-indexé en tâche de fond 6 s après le démarrage (`init_stations_cache_worker`). Secours hors-ligne automatique via `get_all_cached_and_local_stations()` et 13 stations vérifiées `DEFAULT_CURATED_STATIONS`.
- **Bouquets & Déclinaisons (`group_stations_by_brand`)** : regroupement automatique par marque parente (NRJ, FIP, Jazz Radio, RTL2…), accessible dans la modale bouquet, la colonne gauche et la tracklist du Grand Écran (`GET /api/radio/bouquet`), et le popover ancré du Mode Ambiance (`keepAmbient: true`).
- **Résilience UI** : anti-coupure au clic sur la station déjà en cours de lecture ; séquençage anti-écrasement asynchrone `_searchSeq` sur les recherches ; pastilles dynamiques de résultats uniquement sur les sous-filtres pays (`/api/radio/pills-counts`).

---

## 6. Mode Ambiance, Ponts Electron, Raccourcis & Verrous NTFS

### Mode Ambiance (`synthwave_canvas.js` + `ambient_manager.js`)
- Quatre thèmes procéduraux audio-réactifs d'élite (`cyberpunk_city`, `infinite_tetris`, `synthwave`, `vector_wireframe`) + backdrops `.webp` statiques (0 % GPU hors ambiance).
- Dock inférieur élargi (`min(1360px, 95vw)`, jusqu'à `min(1560px, 95vw)` sur ≥ 1680 px) avec **Dock Pin**, popover déclinaisons radio centré dynamiquement et `ScreenWakeLockManager` (`set-display-wake-lock`).
- Suspension automatique des boucles d'animation GPU lorsque la fenêtre est masquée dans le Systray (`window-hidden` / `window-shown`).

### Pont Electron (`main.js` / `preload.js`)
- Switch Chromium `autoplay-policy=no-user-gesture-required` pour garantir la lecture commandée depuis le Systray / MediaSession.
- `window.electronAPI.updatePlaybackState(state)` synchronise le menu contextuel du Systray et les `ThumbarButtons` Windows bilingues FR/EN (mode Audio `Prev / Play-Pause / Next` vs mode Radio `Rewind -15s / Play-Pause / Direct`).
- Événements IPC entrants : `onMediaAction` (`play-pause`, `next`, `prev`, `radio-rewind`, `radio-live`), `onNavigateBack` (bouton latéral souris X1).

### Raccourcis Clavier & Souris (`frontend/js/player/shortcuts.js`)
| Touche / Action | Effet |
| :--- | :--- |
| `Espace` | Lecture / Pause universelle (Audio, Radio ou Vidéo). |
| `←` / `→` | Seek ±5 s (Audio) ou Timeshift radio. |
| `Shift + ←` / `Shift + →` | Piste préc./suiv. (ou `-15s` / retour Direct en mode Radio). |
| `↑` / `↓` ou Molette | Volume ±5 % (`M` pour Mute). |
| `N` | Aller à « En cours d'écoute » / rouvrir la vidéo (sort du Mode Ambiance). |
| `V` | Alterner l'affichage vidéo. |
| `T` / `Shift + T` | Activer/quitter le Mode Ambiance / changer de thème. |
| `Shift + D` | Basculer thème Sombre ↔ Clair. |
| `E` / `L` / `P` | Ouvrir/fermer l'Égaliseur 10 bandes / la File d'attente / le Mode Soirée (PIN). |
| `Backspace` / Souris X1 | Navigation retour hiérarchique. |
| `Shift + W` | Ouvrir/replier le tiroir Atelier. |
| `F11` / `F12` | Plein écran / Réduire la fenêtre. |

### Protocole de Déverrouillage NTFS (avant édition/suppression disque)
Pour éviter toute erreur `WinError 5` / `32` sous Windows lorsqu'un fichier en cours de lecture est renommé, déplacé ou mis à la Corbeille, `collection_edit_mode.js` et `tag_editor.js` invoquent dans l'ordre :
1. `AudioPlayer.releaseAlbumHandle(targetPath)` / `AudioPlayer.suspendPlaybackIfMatching(paths)` ;
2. Mutation disque / Kid3-CLI côté backend ;
3. `AudioPlayer.resumeAfterPathRemap(...)` ou `AudioPlayer.cleanupAfterPathDelete(...)`, puis `AudioPlayer.refreshAfterCollectionMutation()`.
