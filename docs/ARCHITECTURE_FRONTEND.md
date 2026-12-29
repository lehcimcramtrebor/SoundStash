# Architecture Frontend Modulaire — SoundStash (v8.0.0)

> Guide de référence technique couvrant les 16 feuilles CSS, les 8 fragments HTML, les 45 modules JS, l'Atelier 4 onglets (Sas & Éditeur 1-clic, Export USB v2), le Mini-lecteur, la Télécommande LAN (`remote.html`), la Maintenance (Docteur & Backup `.zip`), le Mode Ambiance 5 univers et les conventions de validation.

---

## 1. Principes Fondamentaux

1. **Modularité Forte & Zéro Bundler** : chaque fichier CSS et JS traite un domaine métier délimité ; tous les objets publics sont exposés sur `window` pour compatibilité totale avec les gestionnaires inline.
2. **Design System v8.0.0** : accent unifié rouge/corail `--accent` (zéro néon `#00f0ff` résiduel hors univers Mode Ambiance), thèmes Sombre & Clair (`[data-theme="light"]`, bascule `Shift+D`), **zéro emoji texte** (icônes SVG exclusives via `frontend/js/core/icons.js`).
3. **Internationalisation FR / EN stricte** : dictionnaires JSON (`frontend/locales/fr.json` & `en.json`, 416/416 clés paritaires) chargés par `frontend/js/core/i18n.js` (`t()`, `tk()`, `data-i18n`).
4. **Validation Systématique** : `node -c`, `python scripts/audit_codebase.py` (`?v=8.0.0`, 0 déréférencement DOM dangereux) et suites Electron (`scripts/test_core_modules.js`, `scripts/test_usb_export_e2e.js`).

---

## 2. Feuilles de Style CSS (`frontend/css/`)

`frontend/style.css` orchestre via `@import` **14 feuilles spécialisées** :

| Fichier CSS | Rôle & Composants Cibles |
| :--- | :--- |
| `variables.css` | Tokens globaux Sombre/Clair (`--accent`, `--accent-soft/subtle/border`, `--surface-pill*`, `--badge-neutral-*`, `--focus-ring`). |
| `base.css` | Reset, typographie, boutons de base, scrollbars et animations globales. |
| `layout.css` | En-tête global (`#main-header`), filtres contextuels, barre de transport et conteneurs. |
| `modals.css` | Dialogues custom (`Alert`, `Confirm`, `Prompt`), Paramètres (`#settings-modal`), Migration, Updater, Manuel Utilisateur (9 sections). |
| `workshop.css` | Tiroir escamotable Atelier (`#workshop-drawer`), recherche en ligne, spinner `.is-loading-stream`, égaliseur `.preview-eq-bars` / `.is-playing-track`, carte live `#temp-live-download-card`, console plafonnée. |
| `editor.css` | **Sas & Éditeur** (`#tab-editor`) : ruban horizontal `#temp-albums-grid.temp-albums-ribbon`, état vide guidé, en-tête compact `Type : Auto`, barre repliable **Outils avancés**, tableau des pistes & reconstitution. |
| `collection_edit.css` | Mode Édition Collection (`.col-edit-only`, *Atelier-Gated*), modales édition/suppression. |
| `export.css` | **Export USB / Externe** (`#tab-export`) : sélecteur de portée, 3 cartes de profils, pilules clés USB amovibles, jauge d'occupation et réglages avancés repliables. |
| `playlists.css` | Vue Playlists (`#player-view-playlists`), mosaïques 4 pochettes, Smart Playlists, bouton Exporter. |
| `radios.css` | Vue Radios Web (`#player-view-radios`), cartes 16:10, bouquets, pilule `EN DIRECT` (`.radio-live-dot`) et timeshifting. |
| `player.css` | Lecteur permanent (`#player-panel`), vue En cours, grilles Albums/Artistes/Genres (mosaïques 2×2), vue Tout, file d'attente (`#queue-drawer`, `z-index: 10050`), **Mix local**, barre persistante (`z-index: 200110`). |
| `equalizer.css` | Égaliseur 10 bandes DSP (`#player-equalizer-modal`), Loudness physiologique et courbe canvas. |
| `video.css` | Hub Vidéo 16:9 (`#player-view-videos`), lecteur cinéma `#video-modal-backdrop` (désactivé `:not(.active)` hors lecture vidéo), Mode Cinéma Ambiance (PiP ↔ `center` + Ambilight). |
| `ambient.css` | **Mode Ambiance** (`#ambient-mode-overlay`) : 5 univers avec accents dynamiques (`data-ambient-universe`), dock soirée (Plein écran, File, Horloge, Volume, Sortie audio), bandeau « À suivre », contraste `[data-theme="light"]`. |

---

## 3. Fragments HTML (`frontend/partials/`) & Modules JS (`frontend/js/`)

`frontend/index.html` (assemblé côté FastAPI par `render_index_html()` avec les **8 fragments HTML** de `frontend/partials/`) charge **45 modules JS** (`?v=8.0.0`) :

| Fragment HTML (`frontend/partials/`) | Contenu |
| :--- | :--- |
| `workshop_search_download.html` | Onglets Atelier `#tab-search`, `#tab-download` et `#tab-cd-rip` (**Rip CD** dedie). |
| `workshop_editor_library_export.html` | Onglets Atelier `#tab-editor` (**Sas & Éditeur** unifié) et `#tab-export` (**Export USB / Externe** 3 profils). |
| `settings_and_migration_modals.html` | Paramètres (Collection + indicateur `.soundstash/`, Connexion YouTube CDP, Mix local, Diagnostic) & Migration. |
| `radios_export_workshop_modals.html` | Modales Radios, App Updater, Export (panier + bilan avec **Ouvrir le dossier**), Aperçu Pistes, Reconstitution, MusicBrainz & Théâtre Vidéo. |
| `library_queue_playlist_eq_modals.html` | Gap Finder, Audit, Jaquettes, Tiroir File d'attente, Playlists & Égaliseur DSP. |
| `system_and_ambient_overlays.html` | Modales Systray, Party Lock (PIN), Fermeture & Overlay Mode Ambiance (dock enrichi + bandeau « À suivre »). |
| `wizard_and_user_guide_modals.html` | Assistant d'accueil & Manuel Utilisateur (9 sections FR/EN alignées 1:1, 0 emoji). |
| `sleep_audio_collection_modals.html` | Minuteur de veille, Flyout sortie audio & modales Édition/Suppression Collection. |

### Modules JavaScript Clés (`frontend/js/`)
- **`core/`** : `i18n.js`, `icons.js` (registre SVG unifié `UI_ICONS_SVG` / `getUiIconSvg` / `hydrateUiIcons`), `utils.js`, `modals.js`, `websocket.js` (debounces module `_wsTempUpdatedTimer` 300 ms / `_wsLibraryUpdatedTimer` 450 ms, séparation `temp_updated` / `library_updated`, carte live `#temp-live-download-card`, console `#console-output` mise à jour en place et plafonnée à 250 lignes), `app_updater.js`.
- **`workshop/`** :
  - `workbench.js` : tiroir Atelier a **5 onglets** (*Rechercher*, *Télécharger*, *Rip CD*, *Sas & Éditeur* portant `#temp-count-badge`, *Export USB / Externe*) avec redirection transparente de `tab-library`/`tab-temp`.
  - `cd_ripper_ui.js` : controleur `window.CdRipperUI` pour l'onglet dedie `#tab-cd-rip` (detection paresseuse lecteur optique, MusicBrainz/CD-Text, 6 formats avec `aac_256` par defaut, modes `standard`/`paranoid`, garde `PartyLock`, progression WS temps reel, modale rapport qualite `.cd_rip_report.json`).
  - `search.js` : enrichissement asynchrone des compteurs (`/api/search/enrich-counts`), pré-enrichissement avant insertion DOM sur « Voir plus », pré-écoute in-place `{ keepWorkshopOpen: true }`, clic Artiste direct avec retour & restauration du scroll, `prefetchOnlineTrack()` (modale + survol 150 ms), `syncPreviewPlayingState()` (égaliseur animé `.preview-eq-bars` + toggle Play/Pause).
  - `download.js` : file d'attente, formulaires URL/import local et annulation propre.
  - `exporter.js` : **3 profils 1-clic** (*Autoradio Universel*, *Qualité Originale / Baladeur*, *Personnalisé* avec réglages avancés repliables), détection clés USB (`/api/export/removable-drives`), jauge d'occupation dynamique, portée *Panier* / *Toute ma collection*, *Mise à jour rapide* (incrémental) & *Normaliser le volume*, polling HTTP coupé tant que WS est connecté, garde `PartyLock`.
- **`editor/`** : `editor_state_and_suggest.js` (`fetchTempAlbumsDedup`, état vide guidé, ruban visuel), `editor_mb_and_export.js` (intégration **1 clic** sans popup bloquante + `skip_uniformize: true` après `/api/album/retag` + toast *Écouter*), `editor_batch_and_covers.js`, `tag_editor.js` (sélecteur compact `Type : Auto`, auto-détection genre, barre repliable **Outils avancés**), `reconstitute.js`, `collection_edit_mode.js`.
- **`library/`** : `library_manager.js` (réconciliation DOM non destructive par `data-path` dans `#temp-albums-grid`, badge `#temp-count-badge` sans clignotement).
- **`player/`** : `audio_player.js` (noyau, garde `Number.isFinite` dans `formatTime`, prefetch piste `N+1`, synchro `syncPreviewPlayingState`), `audio_fader_and_eq.js`, `audio_output_devices.js`, `player_session_and_queue.js`, `player_navigation_and_data.js`, `player_views_grids.js`, `player_view_all.js`, `player_unified_search.js`, `player_videos_hub.js`, `player_now_playing_and_sources.js` (support `{ keepWorkshopOpen: true }`), `player_local_mix.js`, `radio_manager.js`, `shortcuts.js` (raccourcis audio/radio/vidéo).
- **`ambient/`** : `synthwave_canvas.js` (5 univers dont `subwoofer`, `data-ambient-universe`, HUD Tetris sous `y >= 102`, pluie 21:9/32:9, mode veille GPU ~10 FPS en pause, atténuation Mode Cinéma), `ambient_manager.js` (`ScreenWakeLockManager` strict, auto-hide suspendu sur popover/tiroir/modale/drag, boutons Plein écran / File / Horloge, bandeau « À suivre », halo Ambilight 4 Hz, `PartyLock`).
- **`video/`**, **`playlists/`**, **`extras/`** : `video_player.js` (Mode Cinéma sans `controls` natifs en Ambiance, clic PiP ↔ `center`), `user_playlists.js`, `settings.js` (auth YouTube CDP + auto-refresh démarrage/téléchargement), `sleep_timer.js`, `party_lock.js`, `user_guide.js`.

---

## 4. Guide d'Intervention Rapide

| Besoin | Fichiers cibles |
| :--- | :--- |
| Lecture audio, vues Lecteur, Mix local, File | `frontend/js/player/audio_player.js`, `player_*.js`, `frontend/css/player.css` |
| Égaliseur 10 bandes, Loudness, Sortie audio | `frontend/js/player/audio_fader_and_eq.js`, `audio_output_devices.js`, `frontend/css/equalizer.css` |
| Recherche, Pré-écoute in-place, Modale Pistes | `frontend/js/workshop/search.js`, `frontend/css/workshop.css` |
| Téléchargement, WS live, Staging UI | `frontend/js/workshop/download.js`, `frontend/js/core/websocket.js`, `frontend/js/workshop/workbench.js` |
| Sas & Éditeur 1-clic, Kid3, MusicBrainz | `frontend/js/editor/*.js`, `frontend/js/library/library_manager.js` (filtre Sas `Tous / Web / CD` + pastille qualite CD), `frontend/css/editor.css` |
| Rip CD Audio (onglet dedie `#tab-cd-rip`) | `frontend/js/workshop/cd_ripper_ui.js`, `frontend/partials/workshop_search_download.html`, `frontend/css/workshop.css` |
| Export USB / Externe (3 profils, clés USB) | `frontend/js/workshop/exporter.js`, `frontend/css/export.css`, `frontend/partials/workshop_editor_library_export.html` |
| Mode Ambiance (5 univers, Cinéma, Dock) | `frontend/js/ambient/*.js`, `frontend/css/ambient.css`, `frontend/css/video.css`, `frontend/assets/backdrops/*.webp` |
| Radios Web, Bouquets, Timeshifting | `frontend/js/player/radio_manager.js`, `frontend/css/radios.css` |
| Playlists, Paramètres, Auth YouTube, i18n | `frontend/js/playlists/user_playlists.js`, `frontend/js/extras/settings.js`, `frontend/js/core/i18n.js`, `frontend/locales/{fr,en}.json` |

---

## 5. Procédure de Validation Frontend

1. **Syntaxe JS** : `node -c frontend/js/<domaine>/<fichier>.js` (et `frontend/app.js`).
2. **Audit statique & cache-busters** : `.\python_runtime\python.exe scripts\audit_codebase.py` (`exit 0`, 100 % `?v=8.0.0`, parité FR/EN).
3. **Suites Electron réelles** :
   - `npx electron scripts/test_core_modules.js` (**339+ PASS**, 0 erreur console, bac à sable isolé).
   - `npx electron scripts/test_usb_export_e2e.js` (validation E2E Export USB dark/light).
