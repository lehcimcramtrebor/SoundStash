# 🏛️ Architecture Frontend Modulaire — SoundStash v6.2.0 (Socle v3.0+)
> **Guide de référence technique pour les développeurs et les IA locales à contexte restreint.**

---

## 📌 1. Principes Fondamentaux de l'Architecture

L'application frontend de **SoundStash** (architecture modulaire introduite en v3.0.0 et étendue jusqu'en **v6.2.0**) a été intégralement découpée pour éliminer les fichiers monolithiques géants et permettre à n'importe quelle IA locale (avec une fenêtre de contexte de 4k à 16k tokens) d'analyser, comprendre et modifier un composant sans risque d'effet de bord.

1. **Modularité Forte & Responsabilité Unique** : Chaque fichier CSS et JS traite un domaine métier spécifique et délimité.
2. **Compatibilité Ascendante Totale (Non-Module & Inline HTML)** : Tous les gestionnaires d'événements inline du DOM (`onclick="AudioPlayer.play()"`, etc.) continuent de fonctionner sans rupture car les objets et fonctions publiques sont systématiquement exposés sur `window`.
3. **Idempotence des Variables d'État** : Les états partagés sont stockés sur `window` (ex: `window.currentAlbumPath`, `window.isWorkshopDrawerOpen`) afin d'éviter tout conflit de déclaration `let` entre scripts.
4. **Validation Systématique** : Tout changement doit valider la suite de tests automatisée sous Electron réel (`npx electron scripts/test_core_modules.js`) et la concordance SHA256 des builds (`python scripts/deploy_audit_fixes.py`).

---

## 🎨 2. Cartographie des Feuilles de Style CSS (`frontend/css/`)

Le fichier racine `frontend/style.css` (46 lignes) sert uniquement de chef d'orchestre via des directives `@import` vers **14 fichiers spécialisés** :

| Fichier CSS | Taille | Rôle & Composants Cibles |
| :--- | :--- | :--- |
| `frontend/css/variables.css` | 138 lignes | Variables CSS globales (`--bg-primary`, `--accent-color`, `--text-main`, gradients synthwave, tokens de thèmes sombre/clair). |
| `frontend/css/base.css` | 395 lignes | Reset, typographie, boutons de base (`.btn`, `.btn-primary`), barres de défilement personnalisées et animations globales. |
| `frontend/css/layout.css` | 397 lignes | En-tête global (`#main-header`), indicateurs de statut, barre de transport supérieure et conteneurs d'onglets. |
| `frontend/css/modals.css` | 2 104 lignes | Modales génériques, système de dialogue custom (Alert, Confirm, Prompt), modale des paramètres (`#settings-modal`), panneau de migration, updater. |
| `frontend/css/workshop.css` | 3 054 lignes | Tiroir escamotable Atelier (`#workshop-drawer`), grille de recherche en ligne, cartes de résultats, formulaire de téléchargement et logs temps réel. |
| `frontend/css/editor.css` | 1 584 lignes | Interface d'édition de tags Kid3 (`#tab-editor`), tableau des pistes, sélecteur de pochettes, autocomplétion intelligente, modale de reconstitution d'album (`#reconstitute-modal`). |
| `frontend/css/collection_edit.css` | 572 lignes | Contrôles contextuels du Mode Édition Collection (`.col-edit-only`, *Atelier-Gated*), modales `#collection-edit-modal-backdrop` et `#collection-delete-modal-backdrop`. |
| `frontend/css/export.css` | 459 lignes | Onglet Exportation & Baladeur (`#tab-export`), panier persistant, progression FFmpeg et modales de sélection/résultat. |
| `frontend/css/playlists.css` | 996 lignes | Vue Playlists (`#player-view-playlists`), mosaïques de 4 pochettes dynamiques, modale d'ajout à une playlist, formulaires de critères intelligents. |
| `frontend/css/radios.css` | 1 384 lignes | Vue Radios Web (`#player-view-radios`), cartes 16:10, bouquets & déclinaisons (sidebar Grand Écran + modale), pilule `EN DIRECT` et timeshifting. |
| `frontend/css/player.css` | 4 506 lignes | Écran d'accueil permanent (`#player-panel`), vue En cours d'écoute, grille d'albums/artistes, catalogue Tout, tiroir de file d'attente (`#queue-drawer`), barre flottante persistante. |
| `frontend/css/equalizer.css` | 407 lignes | Modale de l'égaliseur 10 bandes DSP (`#player-equalizer-modal`), sliders verticaux, potentiomètre de loudness physiologique, affichage de la courbe de réponse. |
| `frontend/css/video.css` | 1 032 lignes | Hub Vidéo Musical 16:9 (`#player-view-videos`), modale de lecture cinéma in-app (`#video-modal-backdrop`), barres de contrôles vidéo, sélecteurs de qualité MP4. |
| `frontend/css/ambient.css` | 1 023 lignes | Mode Ambiance plein écran immersif (`#ambient-mode-overlay`), canvas audio-réactif, dock soirée élargi, idle auto-hide, popover déclinaisons radio. |

---

## ⚡ 3. Cartographie des Modules JavaScript (`frontend/js/`)

L'arborescence JS regroupe **38 modules autonomes** et un orchestrateur ultra-léger, adossés au squelette **`frontend/index.html`** (1 191 lignes) et aux **8 fragments HTML `frontend/partials/*.html`** assemblés côté serveur par `render_index_html()` dans `backend/app.py` (`GET /`) :

| Fragment HTML (`frontend/partials/`) | Lignes | Contenu |
| :--- | ---: | :--- |
| `workshop_search_download.html` | 404 | Onglets Atelier `#tab-search` et `#tab-download`. |
| `workshop_editor_library_export.html` | 766 | Onglets Atelier `#tab-editor`, `#tab-library` et `#tab-export`. |
| `settings_and_migration_modals.html` | 680 | Modale Paramètres (4 sous-onglets) et modale Migration. |
| `radios_export_workshop_modals.html` | 493 | Modales Radios, App Updater, Export, Aperçu, Reconstitution, MusicBrainz & Théâtre Vidéo. |
| `library_queue_playlist_eq_modals.html` | 713 | Modales Gap Finder, Audit, Jaquettes, Tiroir File d'attente, Playlists & Égaliseur DSP. |
| `system_and_ambient_overlays.html` | 298 | Modales Systray, Party Lock (PIN), Fermeture & Overlay Mode Ambiance. |
| `wizard_and_user_guide_modals.html` | 461 | Assistant d'accueil & Grand Guide Utilisateur (10 chapitres). |
| `sleep_audio_collection_modals.html` | 143 | Minuteur de veille, Flyout sortie son & modales Édition/Suppression Collection. |

```
frontend/
├── app.js                          # (474 lignes)   Orchestrateur principal & cycle de vie
└── js/
    ├── core/                       # Socle universel partagé
    │   ├── i18n.js                 # (452 lignes)   Moteur i18n FR/EN temps réel (chargeur JSON /static/locales/*.json)
    │   ├── icons.js                # (14 lignes)    ICONS_SVG (info, success, warning, danger)
    │   ├── utils.js                # (305 lignes)   escapeHtml, cleanArtistName, formatTime, isPlaylistUrlOrItem
    │   ├── modals.js               # (556 lignes)   showModalAlert, showModalConfirm, showModalPrompt, showToast
    │   ├── websocket.js            # (769 lignes)   setupWebSocket, handleWsEvent, updateSyncWatchIndicator
    │   └── app_updater.js          # (466 lignes)   Vérification, téléchargement et lancement mise à jour in-app
    ├── ambient/                    # Mode immersif audio-réactif
    │   ├── synthwave_canvas.js     # (1 781 lignes) AmbientThemeManager, canvas 2D, presets visuels (4 thèmes)
    │   └── ambient_manager.js      # (892 lignes)   ScreenWakeLockManager, AmbientVisualizer, idle auto-hide, popover radio
    ├── playlists/                  # Playlists personnalisées
    │   └── user_playlists.js       # (2 015 lignes) UserPlaylists, mosaïques dynamiques, critères intelligents, bouton direct Exporter (#btn-export-playlist)
    ├── extras/                     # Fonctionnalités avancées & sécurité
    │   ├── settings.js             # (2 800 lignes) openSettingsModal, configuration, connexion YouTube Electron (`window.soundstashAuth`) + auto-refresh single-flight sur `cookie_expired` + cookies.txt, maintenance, Kid3 audit
    │   ├── sleep_timer.js          # (220 lignes)   SleepTimer (minuteur fade-out & mode fin d'album)
    │   ├── party_lock.js           # (458 lignes)   PartyLock (code PIN, protection contre suppression/édition)
    │   └── user_guide.js           # (217 lignes)   WelcomeWizard, setupUserGuideModal
    ├── workshop/                   # Atelier de recherche, téléchargement & exportation
    │   ├── workbench.js            # (480 lignes)   Tiroir escamotable canopy, switchWorkflowTab, setupTabs
    │   ├── search.js               # (2 340 lignes) setupSearch, filtres, tri, setupAlbumPreview, openAlbumPreview
    │   ├── download.js             # (493 lignes)   setupDownloadForm, downloadItemFromSearch, isYouTubeUrl
    │   └── exporter.js             # (1 178 lignes) Moteur d'exportation UI (panier persistant, sources Playlists/Albums/Vidéos, window.Exporter.addPlaylistToExport, options FFmpeg, modales)
    ├── editor/                     # Édition, reconstitution & édition collection
    │   ├── editor_state_and_suggest.js # (1 106 lignes) État global éditeur, navigation, brouillons, dirty state & suggestions
    │   ├── editor_mb_and_export.js     # (1 121 lignes) Modale MusicBrainz, détection genre iTunes/MB & export unitaire/groupé
    │   ├── editor_batch_and_covers.js  # (878 lignes)   Édition des genres/années par lot & galerie des jaquettes
    │   ├── tag_editor.js               # (1 050 lignes) Orchestrateur unitaire Kid3, sélecteurs sources/types & loadAlbumInEditor
    │   ├── reconstitute.js             # (720 lignes)   openReconstituteModal, enqueuePendingMissingAlbum, submit
    │   └── collection_edit_mode.js     # (1 116 lignes) Mode Édition Collection (Atelier-Gated), modales édition/suppression
    ├── library/                    # Discothèque locale & Corbeille
    │   └── library_manager.js      # (1 195 lignes) setupLibrary, loadLibrary, confirmDeleteCollectionItem
    ├── player/                     # Moteur audio modulaire, DSP, radios web & raccourcis
    │   ├── audio_player.js         # (2 630 lignes) Noyau AudioPlayer, état, identité Phase 210, transport, volume, cycle de vie
    │   ├── audio_fader_and_eq.js   # (590 lignes)   EQ_PRESETS, AudioFader (0,5 s sin/cos), DSP 10 bandes & Loudness ISO 226
    │   ├── audio_output_devices.js # (398 lignes)   Sorties audio Windows multi-périphériques (setSinkId) & flyout
    │   ├── player_session_and_queue.js     # (1 046 lignes) Smart Playback Resume & file d'attente prioritaire (userQueue)
    │   ├── player_navigation_and_data.js   # (1 379 lignes) Scroll, vues/retours, tris, cache albums & refresh bibliothèque
    │   ├── player_views_grids.js           # (1 374 lignes) Grilles Albums, Artistes, Genres & fiche album détaillée
    │   ├── player_view_all.js              # (1 136 lignes) Vue « Tout » catalogue global & recherche dense
    │   ├── player_unified_search.js        # (1 149 lignes) Recherche globale unifiée multi-onglets & Top Match
    │   ├── player_videos_hub.js            # (850 lignes)   Hub Vidéo & Concerts 16:9, badges & passerelle éditeur
    │   ├── player_now_playing_and_sources.js # (1 835 lignes) Grand Écran « En cours », hooks NTFS & sources/playlists
    │   ├── player_local_mix.js     # Mode « Mix local » hors-ligne (auto-queue, profils, boutons icônes inline, garde PartyLock, motifs i18n)
    │   ├── radio_manager.js        # (1 833 lignes) RadioManager, annuaire, favoris, bouquets, timeshift 30 min
    │   └── shortcuts.js            # (330 lignes)   setupPlayerShortcutsAndWheel, suspension GPU
    └── video/                      # Lecteur vidéo clip
        └── video_player.js         # (1 251 lignes) VideoAudioManager, setupVideoModal, openVideoModal
```

---

## 🎯 4. Guide d'Intervention Rapide pour IA Locale

Si vous êtes une IA locale avec un contexte restreint, voici **où intervenir directement selon l'instruction de l'utilisateur** :

### 🎵 1. Modifier la Lecture Audio, les Vues du Lecteur ou le Mini-Dock
- **Fichiers JS** : `frontend/js/player/audio_player.js` (noyau, transport, volume), `player_session_and_queue.js` (reprise session & file prioritaire), `player_navigation_and_data.js` (navigation/scroll/cache), `player_views_grids.js` (grilles Albums/Artistes/Genres), `player_view_all.js` (vue « Tout »), `player_unified_search.js` (recherche unifiée), `player_now_playing_and_sources.js` (Grand Écran & hooks NTFS)
- **Fichier CSS** : `frontend/css/player.css`
- **Objets Clés** : `window.AudioPlayer` (méthodes `playTrackAtIndex`, `setView`, `togglePlayPause`, `setVolume`, `renderPlayerTab`).

### 🎚️ 2. Modifier l'Égaliseur 10 Bandes, le Loudness ou la Sortie Audio Windows
- **Fichiers JS** : `frontend/js/player/audio_fader_and_eq.js` (`EQ_PRESETS`, `AudioFader`, `setupAudioContext`, `applyEqualizerGains`, `setLoudness`) et `frontend/js/player/audio_output_devices.js` (`setSinkId`)
- **Fichier CSS** : `frontend/css/equalizer.css`
- **Méthodes Clés** : `AudioPlayer.openEqualizerModal()`, `AudioPlayer.setEqualizerPreset(key)`.

### 🔍 3. Modifier la Recherche en Ligne ou l'Aperçu d'Album
- **Fichier JS** : `frontend/js/workshop/search.js`
- **Fichier CSS** : `frontend/css/workshop.css`
- **Fonctions Clés** : `setupSearch()`, `performSearch()`, `openAlbumPreview(item)`.

### 📥 4. Modifier le Téléchargement, l'Import Local ou le Tiroir Atelier
- **Fichiers JS** : `frontend/js/workshop/download.js` & `frontend/js/workshop/workbench.js`
- **Fichier CSS** : `frontend/css/workshop.css`
- **Fonctions Clés** : `downloadItemFromSearch()`, `setupDownloadForm()`, `openWorkshopDrawer()`, `closeWorkshopDrawer()`.

### 🏷️ 5. Modifier l'Éditeur de Tags (Kid3, MusicBrainz) ou la Reconstitution
- **Fichiers JS** : `frontend/js/editor/tag_editor.js` (orchestrateur unitaire), `editor_state_and_suggest.js` (état/brouillons/suggestions), `editor_mb_and_export.js` (MusicBrainz/genre/export), `editor_batch_and_covers.js` (lot genres & galerie jaquettes) et `reconstitute.js`
- **Fichier CSS** : `frontend/css/editor.css`
- **Fonctions Clés** : `loadAlbumInEditor(path)`, `setupEditorActions()`, `setupEditorMusicBrainzAndGenre()`, `setupEditorExportActions()`, `openReconstituteModal(albumDir)`.

### 📚 6. Modifier la Discothèque Locale, le Scan ou la Corbeille
- **Fichier JS** : `frontend/js/library/library_manager.js`
- **Fichier CSS** : `frontend/css/player.css` & `frontend/css/layout.css`
- **Fonctions Clés** : `loadLibrary()`, `confirmDeleteCollectionItem()`, `autoConfigureAndScanLibrary()`.

### 📜 7. Modifier les Playlists Utilisateur (Mosaïques, Smart Playlists)
- **Fichier JS** : `frontend/js/playlists/user_playlists.js`
- **Fichier CSS** : `frontend/css/playlists.css`
- **Objet Clé** : `window.UserPlaylists` (`openDetail`, `generateSmartPlaylist`, `renderGrid`).

### 🎬 8. Modifier le Hub Vidéo ou le Lecteur Vidéo Clip
- **Fichiers JS** : `frontend/js/video/video_player.js` & `frontend/js/player/player_videos_hub.js` (méthodes `loadAndRenderVideosCatalog`, `loadAndRenderConcertsCatalog`)
- **Fichier CSS** : `frontend/css/video.css`
- **Objets Clés** : `window.VideoAudioManager`, `window.openVideoModal()`, `window.closeVideoModal()`.

### 🌌 9. Modifier le Mode Ambiance Synthwave ou le Canvas
- **Fichiers JS** : `frontend/js/ambient/synthwave_canvas.js` & `frontend/js/ambient/ambient_manager.js`
- **Fichier CSS** : `frontend/css/ambient.css`
- **Objets Clés** : `window.AmbientThemeManager`, `window.AmbientVisualizer`.

### ⚙️ 10. Modifier les Paramètres, la Veille ou le Mode Soirée
- **Fichiers JS** : `frontend/js/extras/settings.js`, `frontend/js/extras/sleep_timer.js`, `frontend/js/extras/party_lock.js`
- **Fichier CSS** : `frontend/css/modals.css`
- **Objets Clés** : `openSettingsModal()`, `window.SleepTimer`, `window.PartyLock`.

### 🌐 11. Modifier l'Internationalisation Bilingue (FR / EN)
- **Fichier JS** : `frontend/js/core/i18n.js` (moteur pur)
- **Fichiers JSON** : `frontend/locales/fr.json` (manifeste natif), `frontend/locales/en.json` (`exact`, `patterns`, `substrings`, `userGuideHtml`)
- **Objets Clés** : `window.I18n` (`setLanguage`, `syncFromConfig`, `applyLanguageToDOM`, `translateSubtree`, `loadLocale`), `window.t()`.
- **Intégration Electron** : canal IPC `set-app-language` (`preload.js` → `main.js`) pour Systray et `ThumbarButtons`.

### 📻 12. Modifier les Radios Web, Bouquets ou Timeshifting
- **Fichier JS** : `frontend/js/player/radio_manager.js` (+ intégration transport dans `audio_player.js`)
- **Fichier CSS** : `frontend/css/radios.css`
- **Objets Clés** : `window.RadioManager` (`playStation`, `seekOffset`, `updateFilterPillBadges`, bouquets et déclinaisons Grand Écran / Mode Ambiance).

### ✏️ 13. Modifier le Mode Édition Collection ou l'Exporteur Multimédia
- **Mode Édition Collection (Atelier-Gated)** : `frontend/js/editor/collection_edit_mode.js`, `frontend/css/collection_edit.css`, `window.CollectionEditMode`.
- **Exporteur Multimédia (FFmpeg 12 workers)** : `frontend/js/workshop/exporter.js`, `frontend/css/export.css`.

---

## 🔒 5. Procédure Obligatoire de Test & Déploiement

Après toute modification sur les fichiers frontend :

1. **Vérifier la syntaxe JS** :
   ```powershell
   node -c frontend/js/<module>/<fichier>.js
   node -c frontend/app.js
   ```

2. **Lancer la suite de tests automatisée en environnement réel Electron** :
   ```powershell
   npx electron scripts/test_core_modules.js
   ```
   *(Tous les 229+ tests doivent être au vert `[PASS]`, avec 0 erreur console).*

3. **Déployer et synchroniser les builds de production (`app.asar` et répertoires décompressés)** :
   ```powershell
   python scripts/deploy_audit_fixes.py
   ```
   *(Ce script met à jour automatiquement `dist/win-unpacked`, l'installation locale de SoundStash et re-packagera `app.asar` avec vérification de concordance SHA256 à 100%).*
