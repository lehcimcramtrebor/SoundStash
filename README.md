# 🎵 SoundStash v8.4.6

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011%20x64-0078D6.svg)](https://microsoft.com)
[![Electron](https://img.shields.io/badge/Electron-33.2.1-47848F.svg)](https://www.electronjs.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688.svg)](https://fastapi.tiangolo.com/)
[![Python](https://python.org/)](https://python.org/)
[![Tests](https://img.shields.io/badge/Tests-417%2F417%20passed-brightgreen.svg)]()
[![Audio](https://img.shields.io/badge/Audio-Hi--Res%20%7C%20LUFS%20%7C%20Gapless%20%7C%2010--Band%20EQ-orange.svg)]()

**SoundStash** par [Helmicretro](https://github.com/Helmicretro) (développé avec l'assistance d'**Antigravity**) est une station musicale desktop complète pour Windows : lecteur audio sanctuaire haute fidélité, hub vidéo 16:9, et atelier d'acquisition, d'édition et d'organisation de métadonnées.

Entièrement autonome, elle fonctionne en local sans cloud tiers et conserve toutes ses données utilisateur de manière pérenne et sécurisée dans `%APPDATA%\SoundStash` (ou en mode portable isolé).

---

## Nouveautés v8.4.6

- **Mode édition — Jaquette & édition enrichie** : ajout du bouton `Changer la jaquette` (réutilisant le sélecteur HD/local/presse-papier du Sas en isolation complète), détection rapide `Année officielle` et `Détecter genre`, sélecteur de type de dossier (`.album_type`), garde-fou anti-perte de modifications non sauvegardées et synchronisation immédiate du mini-lecteur (`MiniPlayerBridge.pushState`).
- **Parité lecteur** : bouton `Ouvrir le dossier` dans l'Explorateur (Grille Albums, Vue détaillée, Vue Tout, Recherche unifiée, Clips & Concerts) et ajout des 4 actions rapides (`Aléatoire`, `Ensuite`, `+ File`, `+ Playlist`) sur les cartes Albums de la Recherche unifiée.
- **Correctifs & sécurité API** : correction `window.showConfirmModal` -> `window.showModalConfirm` (Paramètres -> Paroles, zéro `window.confirm` résiduel), suppression de 10 routes backend orphelines, confinement de chemins (`_is_safe_audio_path` / dossier absolu) sur `open-folder`, `set-type`, `batch-tags`, `reconstitute`, `album/info` et `export/open-folder`, et protection CSRF JSON (`confirm: true`) sur `/api/temp/clear`, `/api/app/reset` et `/api/logs/clear`.

## Nouveautés v8.2.3

- **Rip CD — Verrouillage des tags pendant l'extraction** : gel centralisé (`setDiscMetadataLocked`) des métadonnées album, du sélecteur MusicBrainz, de la stratégie de conflit et de la sélection/édition des pistes tant qu'un rip est actif, avec retour visuel dédié et déverrouillage automatique au repos.
- **Sas & Éditeur — Garde-fou avant `Intégrer`** : suivi par snapshot normalisé (`hasUnsavedEditorChanges`) couvrant les éditions unitaires et outils groupés, et modale 3 choix (`Sauvegarder et intégrer`, `Intégrer sans sauvegarder`, `Annuler`) bloquant l'intégration en cas d'échec de sauvegarde.
- **Sas & Éditeur — Finitions UI** : déplacement du bouton `Colonnes Genre & Fichier` juste au-dessus du tableau des pistes à côté de `Renuméroter 01..N`, et correction du retour à la ligne des pastilles (`100 % propre`, `Prêt`, `HD`, `Remplace l'existant`) dans la file du Sas.
- **Rip CD & Tests** : suppression de la répétition `~13 ms` sur le palier `Modéré` de `evaluateRipQuality` et alignement du commentaire `Export USB` dans `scripts/tests_electron/07_usb_export_and_ambient.js`.

## Nouveautés v8.2.2

- **Rip CD — Compteurs lisibles & gravité en direct** : remplacement du compteur brut par trois indicateurs explicites (`Propres`, `Corrigés`, `Illisibles`) accompagnés d'un bandeau dynamique à 6 niveaux (`evaluateRipQuality`) et d'une estimation de la durée masquée.
- **Rip CD — Gestion des pistes irrécupérables** : maintien du watchdog anti-blocage actif pendant `force_mask`, mémoire des tentatives par piste sans boucle infinie et constat clair « piste irrécupérable » dans la modale de récupération et le bilan final.
- **Rip CD — Éjection propre & détection automatique** : effacement immédiat de la fiche CD à l'éjection (tout en conservant le rapport final et « Ouvrir dans le Sas ») et analyse automatique au repos lors de l'insertion d'un nouveau CD via `GET /api/cd/rip/drive-presence`.
- **Atelier — Onglets `Télécharger` / `Importer` séparés** : séparation pleine largeur entre le téléchargement d'URL web (`Télécharger`) et l'import de médias locaux vers `_imports` (`Importer`), et libellé raccourci `Export USB`.

## Nouveautés v8.2.1

- **Rip CD** : contrôle réel de la vitesse (SET CD SPEED + SET STREAMING), pause et récupération interactive sur piste rayée, détection d'un album déjà présent en bibliothèque avec remplacement sécurisé à l'intégration depuis le Sas.

## 🚀 Nouveautés v8.2.0

- **Télécommande LAN — Séparation stricte Admin (`owner`) vs Invité (`guest`) & Actions directes** : Suppression de l'ancien « Mode Téléchargement » au profit de boutons d'action toujours visibles. L'**Admin** pilote exclusivement le PC (zéro export vers smartphone ni sélecteur de format mobile ; *Bibliothèque* = Lire + File ; *En ligne* = Lire + File + Télécharger vers le Sas PC). L'**Invité** dispose en *Bibliothèque* de Lire (soumis à validation Admin sauf droit *Lecture directe*), File et Export mobile libre (`Original` / `MP3 320k`), et en *En ligne* de Lire, File et Export mobile soumis à validation Admin (avec progression piste par piste et fermeture auto de la bannière une fois prêt).
- **Permissions Jukebox invité — 9 droits indépendants (`3 × 3`)** : Séparation claire entre **File** (`queue`), **Lecture directe** (`direct_play`), **Suiv./Préc.** (`skip_seek`) et **Lect./Pause** (`playback`) aux côtés de *Volume*, *Radios*, *Ambiance*, *Téléchargement* et *En ligne*.
- **Notifications temps réel sur la Remote Admin & continuité de session** : Les demandes Invité apparaissent en direct sur le smartphone Admin (y compris par-dessus la vue paroles plein écran) avec synchronisation instantanée PC/mobile, et re-scanner le QR Code préserve la session Admin existante.
- **Refonte du tiroir gauche Remote (`#remote-drawer`), poignée File & Bords Plein Écran** : Poignée gauche permanente à 4 états visuels (arrêtée, prête, connectés + compteur, demande en attente orange) en symétrie avec l'icône discrète de la poignée droite File d'attente ; tiroir gauche harmonisé (carte pilote avec copie PIN au clic, *Nouveau PIN*, *Code QR* dépliable, accordéons `▸`/`▾`, grille `3 × 3`, interrupteurs modernes, stepper `− / +` et pied fixe) ; ouverture éphémère des tiroirs par maintien court du curseur sur les bords gauche/droit en **plein écran uniquement** (`F11` / Mode Ambiance) avec fermeture automatique au retrait (+ marge).
- **Fiabilité lecture En ligne & Diagnostic Pare-feu Windows** : Filtrage strict des pistes lisibles (exclusion chaînes/profils), transcodage audio compatible Electron avec remontée réelle des erreurs sur la télécommande, et correction du diagnostic Pare-feu Windows (`Get-NetFirewallRule` sans conflit de `ParameterSet` + vérification effective de la règle TCP avant de confirmer le succès UAC).
- **Manuel Utilisateur & Guide de découverte v8.2.0 (FR & EN)** : Mise à jour complète et paritaire des 6 sections du manuel intégré et du carrousel de découverte.

---

## 🚀 Nouveautés v8.1.0

- **Télécommande LAN — Onglet « En ligne » & Écoute silencieuse PC** : 4e onglet mobile **En ligne** permettant de rechercher des titres/albums en arrière-plan (sans ouvrir l'Atelier ni interrompre le Mode Ambiance sur le PC), de pré-écouter ou mettre en file silencieusement sur le PC avec proxy sécurisé de jaquettes (`ytimg.com` / `googleusercontent.com` / `ggpht.com`), et filtrage strict par rôle (audio uniquement pour les invités, albums/pistes/clips vidéo pour le Propriétaire).
- **Moteur d'Autorisations Admin Unifié (TTL 10 min) & 8e permission `"online"`** : Demandes de lecture instantanée (`play_now`, local/en ligne) et de téléchargement invité « à emporter » (`guest_download`, local/en ligne) synchronisées en temps réel entre la bannière PC repliable en pastille (12 s, au-dessus du Mode Ambiance), les Paramètres et la Remote Admin mobile (résolution atomique premier-gagnant, anti-spam `409`, annulation par l'invité).
- **Téléchargements Invités « À emporter » 100 % Isolés (Zéro Persistance)** : Pipeline isolé dans `temp_guest_exports/<job_id>/` (jamais dans `temp_downloads` ni SQLite, plafond disque 1 Go, packaging fichier ou `.zip` `ZIP_STORED` compatible Safari iOS/Android), tickets jetables strictement liés à la session par cookie `HttpOnly` HMAC-SHA256, et triple purge automatique (démarrage, arrêt UX et arrêt rapide Electron après checkpoint SQLite WAL).
- **Pilotage Sas PC Propriétaire depuis le smartphone** : Envoi d'albums/pistes/clips vers le vrai Sas (`temp_downloads`), suivi de file en direct, fiche mobile d'édition rapide des métadonnées (`Album`, `Artiste`, `Année`, `Genre`, `Type`, détection `409 FILE_LOCKED`), intégration dans Ma Collection ou suppression sécurisée par `sas_id` opaque (**618/618** clés FR/EN, **25/25** tests Remote LAN, **417/417** tests Electron PASS).
- **Paroles synchronisées unifiées (Desktop, Mode Ambiance & Remote Mobile)** : Cascade automatique `Cache SQLite -> Local (.lrc / tags embarqués) -> LRCLIB` (désactivable en mode 100 % local), décalage individuel persistant par piste (`lyrics_offset_ms`), bandeau horizontal style sous-titres réutilisé en Mode Normal et Mode Ambiance (contrôles d'offset et de taille révélés au survol uniquement, raccourci clavier `L` qui remplace l'ancien raccourci de la File d'attente), onglet Paramètres dédié **« Paroles »** (7 rubriques au total), vue plein écran dédiée sur la Télécommande Mobile (lecture seule stricte pour les invités + blocage HTTP `403` côté backend), et correction du seek slider PC/Remote.

---

## 🚀 Nouveautés v8.0.2 (Correctif)

- **Atelier — Persistance des Tags (Sas temporaire & Ma Collection)** : Correction du bug où les colonnes expertes masquées (`.track-genre-input`) réécrasaient le Genre global lors du clic sur **« Sauvegarder les tags »**, propagation intelligente de l'Artiste d'album, persistance complète de tous les champs (`Album`, `Artiste de l'Album`, `Année`, `Genre`, `Type`, `Titre`/`Artiste` de chaque piste) sur `.m4a`, `.mp3`, `.flac`, `.ogg` et `.opus` (réparation du lecteur binaire Vorbis Comment `uint32_le` et priorité Tag-First Truth sur `.album_meta.json`).
- **Gestion des Verrous Audio Windows & Réactivité du Sas** : Libération automatique des handles de lecture/pré-écoute (`AudioPlayer` + deck `AudioGapless`) avant écriture, détection explicite d'un fichier verrouillé sous Windows (`FILE_LOCKED`, jamais silencieux), mise à jour instantanée des vignettes du ruban du Sas sans perte lors du changement d'album et notifications toast bilingues (**602/602** clés FR/EN, **411/411** tests Electron PASS, **17/17** suites Python).

---

## 🚀 Nouveautés v8.0.1 (Correctif)

- **Télécommande LAN — Radios Web** : Synchronisation complète des stations favorites, personnalisées et résultats `RadioManager.state` vers la PWA mobile (`_getRadioPool` dédupliqué, lecture/arrêt `play-radio`/`stop-radio`, resynchronisation instantanée et filet de sécurité backend `radio_manager.load_radios()` dès la connexion).
- **Finition UI & Audit** : Remplacement des 5 derniers symboles texte `✕` par des icônes SVG `icons.js` et couverture complète des routeurs `backend/routers/*.py` dans `scripts/audit_codebase.py` (**409/409** tests Electron PASS, **16/16** suites Python).

---

## 🚀 Nouveautés v8.0.0

- **Fondation SQLite WAL (`backend/db.py`)** : Indexation locale accélérée (`PRAGMA journal_mode=WAL`), migration transparente du cache JSON existant, quarantaine automatique `.corrupt.bak` et arrêt gracieux borné (`<= 500 ms`) exécutant le checkpoint WAL `TRUNCATE` avant fermeture d'Electron.
- **Audio — Normalisation LUFS & Lecture Gapless** : Analyse ReplayGain/LUFS incrémentale en tâche de fond via `ffmpeg` (garde anti-écrêtage True Peak, cibles `-14 / -16 / -18 LUFS`), bus Web Audio `GainNode` dédié et enchaînement sans blanc sur les pistes locales (`audio_gapless.js`).
- **Paroles locales 100 % hors-ligne** : Support des fichiers `.lrc` multi-encodages (`[offset:±ms]`, multi-timestamps) et des tags embarqués (`SYLT`, `USLT`, FLAC, OGG, MP4), affichés dans un tiroir synchronisé cliquable.
- **Intégration Windows native** : Icône System Tray avec option « Réduire dans la zone de notification à la fermeture », boutons barre des tâches en bitmaps RGBA (`setThumbarButtons`) et Mini-lecteur flottant compact exclusif (bascule automatique avec la fenêtre principale).
- **Télécommande mobile LAN & Mode Jukebox (opt-in)** : Mini-serveur FastAPI isolé (`0.0.0.0:8766`, désactivé par défaut), PWA plein écran installable, support **Multi-PC** (nom d'instance dédié), overlay QR Code grand écran (`Q`, y compris en Mode Ambiance), diagnostic & règle Pare-feu Windows UAC en 1 clic, **PIN Invité** temporaire (sessions RAM 12 h max avec pseudo) vs **PIN Propriétaire** permanent (pseudo personnalisé, contournement `PartyLock` et panneau Admin mobile), file Jukebox FIFO & demandes « Jouer maintenant », **7 permissions granulaires** modifiables à la volée (dont **Mode Téléchargement** invité de pistes/albums `.zip` en Original ou MP3 320 kbps compatible Safari iOS), notifications d'activité temps réel sur le PC (au-dessus du Mode Ambiance) et journal de session éphémère en RAM.
- **Export USB v2** : Profils USB nommés stockés en SQLite, synchronisation incrémentale avec prévisualisation Diff (`+ / ~ / = / -`), garde-fou manifeste `.soundstash_usb_manifest.json` protégeant les fichiers personnels tiers, **choix du rangement par playlist** (*Artiste / Album* respectant les vrais numéros de piste d'origine vs *Dossier Playlist* dans `Playlists/<Nom>/`) et ouverture fiable du dossier cible au premier plan Windows.
- **Docteur de bibliothèque & Sauvegarde `.zip` portable** : Détection non destructive des doublons exacts (SHA-256 mis en cache), doublons probables, faible bitrate (formats lossless exclus) et fichiers corrompus avec mise en quarantaine sécurisée ; export/restauration `.zip` portable du profil complet (anti Zip-Slip, anti zip-bomb, contrôle SHA-256, exclusion des cookies/tokens/`remote_instance_id` et instantané pré-restauration).
- **Ergonomie Desktop Responsive & Guides v8.0** : Atelier en panneau flottant centré (`max-width: 1440px`) et grilles 2 colonnes adaptatives du `1024 px` jusqu'à l'ultrawide `21:9`, modale Paramètres à barre latérale fixe en **6 rubriques** avec verrouillage strict du scroll arrière-plan, Manuel utilisateur v8.0 bilingue (FR/EN, **598/598** clés) et **Guide de découverte interactif au démarrage** en 6 cartes vectorielles SVG débrayable.

---

## 🚀 Nouveautés v7.5.0

### 🚗 Export USB / Autoradio Universel & Mise à Jour Incrémentale
- **Compatibilité Autoradio FAT32 / ID3v2.3** : Profil *Autoradio Universel* en 1 clic (MP3 320 kbps CBR avec tags ID3v2.3 forcés même sur source `.mp3`, translittération ASCII stricte `sanitize_car_filename`, pochettes JPEG baseline `500×500`, conteneur AAC `.m4a`, extraction audio des clips `.mp4` hybrides, normalisation volume EBU R128 en option).
- **Détection USB, Écriture Directe & Manifeste Incrémental** : Raccourcis natifs des clés USB amovibles sous Windows, écriture directe à la racine avec préfixe séquentiel `001 - Artiste - Titre` et `.m3u` / `.m3u8` par playlist, jauge visuelle d'occupation, bouton **Ouvrir le dossier** et mise à jour rapide via `.soundstash_usb_manifest.json` préservant intégralement les fichiers personnels tiers.

### ✨ Refonte Complète du Mode Ambiance (5 Univers & Mode Cinéma Ambilight)
- **5 Univers Visuels & Accents Dynamiques** : Ajout du 5e fond statique `subwoofer_{dark,light}.webp` (10 fichiers `.webp` complets), palette d'accents CSS dynamique par univers (`data-ambient-universe`), zéro emoji (100 % icônes SVG `icons.js`), contrastes Mode Clair corrigés sur les Déclinaisons Radio et HUD Tetris décalé sous la barre haute.
- **Mode Cinéma Vidéo & Halo Ambilight** : En grand format centré, retrait des contrôles natifs Chromium, bascule PiP ↔ `center` au clic, assombrissement doux du fond (`0.22`) et halo Ambilight bicolore échantillonné à 4 Hz.
- **Stabilité, Économie GPU & Dock Enrichi** : Suppression de la zone fantôme vidéo hors lecture, anti-veille strictement limitée à la lecture active fenêtre visible, mode veille Canvas ~10 FPS après 1,5 s de pause, boutons **Plein écran (`F11`)**, **File d'attente** au premier plan, **Horloge discrète `HH:MM`**, micro-bandeau **« À suivre »** (8 dernières secondes) et protection `PartyLock` sur la sortie audio et l'égaliseur DSP.

---

## 🚀 Nouveautés v7.4.0

### 📖 Manuel Utilisateur & Assistant d'Accueil Synchronisés (FR / EN)
- **9 Sections Alignées 1:1** : Refonte complète du manuel intégré en français et en anglais (`userGuideHtml`) avec réparation des ancres de navigation latérale et couverture de toutes les fonctionnalités récentes (stockage portable `.soundstash/`, session YouTube CDP + auto-refresh, Mix local hors-ligne, export de playlists hybrides, Radios Web, Mode Sombre/Clair, Mode Soirée et auto-updater).
- **Nettoyage Visuel & Icônes SVG** : Suppression des derniers résidus cyan `#00f0ff`, calibration des contrastes sombre/clair et remplacement intégral des emojis texte par des SVG homogènes de `icons.js` (hydratation automatique après bascule FR/EN).

---

## 🚀 Nouveautés v7.3.0

### 💾 Stockage Portable de Collection (`.soundstash/`) & Écritures Atomiques
- **Données Utilisateur Portables** : Dès qu'un dossier maître de collection (`library_dir`) est configuré, vos **playlists**, **statistiques d'écoute** et **radios perso/favoris** sont automatiquement enregistrées dans `<library_dir>/.soundstash/` (synchronisables via Google Drive, OneDrive ou disque externe).
- **Chemins Relatifs Multi-PC** : Les pistes audio, clips vidéo et pochettes locales sont sérialisés avec des jetons `@library/` et `@video/` afin de fonctionner instantanément même si la lettre de lecteur ou le chemin change sur un autre PC.
- **Migration 100 % Non Destructive** : Copie automatique depuis `CONFIG_DIR` uniquement si la cible est absente dans `.soundstash/` (les anciens fichiers locaux ne sont jamais supprimés et un `.soundstash/` existant n'est jamais écrasé).
- **Écritures Atomiques Compatibles Google Drive** : Sauvegardes via fichier temporaire `.tmp`, `fsync()` et `os.replace()` avec retry court en cas de verrou transitoire Windows/cloud.
- **Indicateur Discret & Rechargement à Chaud** : Pastille **« Sauvegarde portable active (.soundstash) »** dans **Paramètres → Collection Musique**, avec bascule dynamique sans redémarrage.

---

## 🚀 Nouveautés v7.2.1

### 🔄 Renouvellement Automatique de Session YouTube au Démarrage & Unification Esthétique
- **Auto-vérification & Auto-refresh Silencieux au Démarrage** : 2 secondes après le lancement de l'interface (non bloquant), si une session `cookies.txt` est configurée en mode Electron, SoundStash vérifie en direct sa validité auprès de YouTube et renouvelle silencieusement les cookies expirés via le mutex partagé `_autoRefreshPromise` (toast discret en cas de succès, badges Paramètres + Atelier synchronisés, zéro action hors Electron ou en mode anonyme, compatible Mode Soirée `PartyLock`).
- **Unification Esthétique Sombre & Clair (v7.2.0 / v7.2.1)** : Harmonisation des tokens `--accent`, suppression du néon cyan dans l'Atelier et les modales, mini-mosaïques de pochettes 2×2 sur Artistes & Genres, registre SVG unifié (`icons.js`) et Mode Ambiance strictement préservé.

---

## 🚀 Nouveautés v7.1.0

### 🔑 Connexion YouTube Intégrée & Rafraîchissement en 1 Clic (Zéro Extension)
- **Connexion Directe sans Blocage Google** : Plus besoin d'installer d'extension navigateur pour générer `cookies.txt`. Depuis **Paramètres → Système → Session YouTube**, cliquez sur **« Se connecter à YouTube »** : SoundStash ouvre votre vrai navigateur Chromium installé (Google Chrome, Microsoft Edge ou Brave) dans un **profil isolé dédié** (`<userData>/youtube-auth-profile`), récupère automatiquement vos cookies de session via CDP local (100 % natif, zéro dépendance, aucun drapeau d'automatisation) dès votre retour sur YouTube Music, puis synchronise et vérifie immédiatement la session pour `yt-dlp`.
- **Rafraîchissement Silencieux en 1 Clic** : Le bouton **« Rafraîchir la session »** renouvelle vos jetons YouTube en arrière-plan (`--headless=new`) sans même avoir à ressaisir vos identifiants.
- **Déconnexion Propre & Secours Manuel** : Le bouton **Supprimer** efface simultanément `cookies.txt` côté backend et le profil navigateur isolé. L'import manuel de `cookies.txt`, le test en direct et l'accès dossier restent disponibles dans l'accordéon **« Méthode manuelle / avancée »**.

### 📑 Exportation de Playlists Personnalisées (Audio & Vidéo)
- **Source Playlists dans l'Onglet Exportation** : Sélectionnez directement vos playlists personnalisées (y compris hybrides audio + vidéo) au même titre que vos albums et vidéos dans la modale **« Ajouter du contenu »** (onglets *Tout / Playlists / Albums / Vidéos*).
- **Bouton « Exporter » dans Chaque Fiche Playlist** : Un bouton dédié dans l'en-tête de chaque playlist ajoute ses éléments au panier d'exportation et ouvre l'onglet Exportation pour valider la destination et le format avant lancement.
- **Mêmes Règles & Dédoublonnage Strict** : Transcodage FFmpeg, nommage, arborescence, pochettes et M3U8 strictement identiques à l'export standard, avec dédoublonnage inter-sources (albums + playlists) et gestion non bloquante des fichiers manquants.

### 🛡️ Sécurité, i18n & Tests
- **Respect Intégral du Mode Soirée (`PartyLock`)** sur l'exportation de playlists et la gestion de la session YouTube.
- **Parité Bilingue FR / EN Complète** (`140/140` clés) et **283/283 tests Electron PASS** en bac à sable isolé (0 erreur console).

---

## 🚀 Nouveautés v7.0.0

### ✨ Mode « Mix local » — Auto-Queue Intelligente 100 % Hors Ligne
- **Prolongation Automatique Sans Cloud** : À partir de n'importe quel morceau de votre bibliothèque, SoundStash enchaîne automatiquement des titres cohérents en analysant **localement** vos genres (12 familles musicales + `genre_service`), l'époque, la durée (filtrage des interludes/jingles et formats longs) et vos statistiques d'écoute réelles (`playback_stats.json`), sans aucune dépendance externe.
- **3 Profils de Mix Nommés** :
  - 🎯 **Fidèle** : même genre ou sous-genre strict, fenêtre d'année serrée (±3 à 5 ans).
  - ⚖️ **Équilibré** : famille de genres élargie, fenêtre ±10 ans, belle variété d'artistes et bonus sur vos titres appréciés.
  - 🧭 **Redécouverte** : privilégie les titres jamais écoutés, peu joués ou oubliés depuis longtemps.
- **Zéro Coupure & Reprise Transparente sur l'Album** :
  - Activer le Mix depuis la piste en cours ou depuis le centre de contrôle ne redémarre jamais le morceau (`currentTime` préservé).
  - Toute tentative de couper un Mix actif (lancer un autre album, piste, playlist, radio, vidéo ou désactiver le Mix) ouvre une **modale légère de confirmation** sans interrompre la musique.
  - Désactiver le Mix ré-ancre proprement la lecture sur l'album du titre en cours (en préservant vos ajouts manuels `+ File`).
- **Transparence & Contrôle Total** : Badge `✨ Mix` avec motif lisible traduit FR/EN au survol (*même genre, ±2 ans, jamais écouté…*), promotion manuelle (`📌`), boutons **Régénérer** / **Vider auto**, accès direct par bouton icône discret sur chaque piste, réglages dédiés (**Paramètres > Audio / Mix local**), et respect intégral du **Mode Soirée (`PartyLock`)**.

### 🎧 Expérience Lecteur & Interface
- **Onglet « En cours d'écoute » Toujours Synchronisé** : Découplage complet entre l'album affiché dans « En cours d'écoute » et la file/playlist réellement jouée. À chaque changement de titre (Mix local, aléatoire global, playlist multi-albums, file prioritaire), la pochette, les infos et la tracklist de l'album réel se mettent à jour sans casser la suite de la lecture.
- **Bascule Intelligente vers « En cours d'écoute »** : Lancer une lecture audio depuis Albums, Artistes, Genres, Playlists ou Recherche bascule automatiquement vers « En cours d'écoute », tandis que l'onglet **« Tout »** vous laisse librement parcourir le catalogue.
- **Barre « Catalogue Intégral » Ancrée (`sticky`)** : Dans l'onglet « Tout », la barre d'actions (*Aléatoire Toute la collection*, *Tout lire* et compteur) reste visible en permanence pendant le défilement, en thème sombre comme en thème clair.

### 🏗️ Architecture, Performances & Fiabilité
- **Refonte Modulaire Complète** : Découpage du backend (`backend/routers/` en 6 routeurs FastAPI, `backend/tagger_pkg/` en 11 sous-modules, `backend/local_mix.py`) et du frontend (`frontend/locales/*.json` pour l'i18n, partials HTML modulaires, extensions dédiées `player_local_mix.js`).
- **Suite de Tests Isolée (264/264 PASS)** : Bac à sable temporaire complet (`SOUNDSTASH_CONFIG_DIR` + `userData` Electron) garantissant zéro pollution des données utilisateur pendant les tests.

---

## 🚀 Nouveautés v6.2.0

### ✏️ Mode Édition de Collection (Activé depuis l'Atelier) & Synchronisation Tags ➔ Fichiers
- **Mode Édition Verrouillé depuis l'Atelier** : Désactivé par défaut au démarrage (et coupé automatiquement en **Mode Soirée**), le Mode Édition s'active exclusivement via le bouton **`Mode Édition`** dans l'en-tête de l'Atelier. Une pastille **`✏️ Mode Édition actif · ✕ Quitter`** apparaît dans l'interface principale pour garder un contrôle visuel permanent.
- **Renommage, Déplacement & Réorganisation depuis l'Interface Principale** : Renommez des **artistes**, **genres**, **albums** ou **titres**, déplacez une piste vers un autre album/artiste ou réorganisez la tracklist (glisser-déposer, flèches `▲`/`▼`, renumérotation `01..N`) directement depuis les grilles, le Détail Album, la vue `Tout`, les résultats de recherche, `En cours d'écoute` et le Hub Vidéo.
- **Suppression Sécurisée avec Prévisualisation & Cascade** : Modale de confirmation détaillant l'emplacement, la taille, le nombre de fichiers et les nettoyages en cascade (dernier titre d'un album ou dernier album d'un artiste). Envoi vers la **Corbeille Windows** par défaut, avec option explicite de **suppression définitive**.
- **Moteur Backend Atomique (`backend/collection_editor.py`)** : Toutes les modifications sont sérialisées avec `LibrarySync` et mettent à jour instantanément les tags `kid3-cli` (sessions batch isolées avec `select none`), les fichiers et dossiers sur disque (renommage deux phases sans collision, respect de la hiérarchie `Artiste / Album / XX - Titre.ext`), l'indexothèque, les playlists utilisateur, les statistiques d'écoute et la signature `LibraryWatcher`.
- **Continuité de Lecture & Verrous NTFS** : Libération ciblée des handles audio avant suppression/renommage et reprise automatique au même timecode après déplacement.

### 🐛 Corrections de Bugs
- **Indicateur de lecture & égaliseur animé sur les morceaux intercalés (« Ensuite » / « + File »)** : La piste réellement jouée depuis la file prioritaire est désormais correctement surlignée et animée dans toutes les vues (`Détail Album`, `Tout`, `En cours d'écoute`, `Playlists`, `Mode Ambiance`, `MediaSession` et bouton header), avec reprise exacte de l'album d'origine à la fin de la file.
- **Icône SVG « Tags par lot »** : Correction du chemin SVG `local_offer` tronqué dans `frontend/index.html` (`0` erreur console JavaScript).

---

## 🚀 Nouveautés v6.1.3

### 🛡️ Sécurité, Stabilité & Cohérence Générale (Audit Complet)
- **Sécurité Fichiers & Réseau** : Renforcement des contrôles sur la corbeille, les migrations et les scripts d'installation (protection ZipSlip, blocage SSRF/schémas non autorisés sur le proxy de pochettes, validation stricte des URL externes dans Electron et quoting des chemins Windows avec espaces dans les scripts `.bat`).
- **Bibliothèque, Tags & Export** : Suivi automatique des statistiques d'écoute et des playlists utilisateur lors du déplacement ou du renommage d'albums (y compris changement de casse sous Windows), prise en charge des sous-dossiers multi-disques dans la réparation de pochettes (`kid3-cli`), échappement propre des caractères spéciaux dans les tags/requêtes MusicBrainz, décodage ID3v2.4 corrigé, nettoyage sûr des sous-dossiers vides de `temp_downloads`, et respect immédiat de l'annulation pendant l'exportation.
- **Lecteur Audio, Radios Web, Vidéo & Ambiance** : Gestion sécurisée des fondus audio interrompus, réinitialisation complète à la fin du minuteur de veille, blocage du raccourci `Espace` lorsqu'une modale est ouverte, harmonisation du timeshifting radio (`seekRelative` / `seekOffset`), correction du contexte d'empilement (`z-index`) en plein écran vidéo in-window, correction du thème `subwoofer` et suppression des collisions d'ID HTML sur les badges Vidéos/Concerts.
- **Interface, Modales, Electron & Thèmes** : Remplacement des derniers dialogues natifs (`prompt`/`confirm`) par les modales asynchrones de l'app, fermeture cohérente via `Échap`, alignement de `config.example.json` sur les 29 champs d'`AppConfig`, définition des variables CSS manquantes (modes sombre et clair), déduplication des clés `i18n` et fiabilisation du démarrage backend / barre des tâches Electron.

---

## 🚀 Nouveautés v6.1.2

### 📻 Accès Universel aux Déclinaisons Radio (Grand Écran & Mode Ambiance) & Résilience Réseau
- **Déclinaisons Radio Accessibles dans la Colonne de Gauche du Grand Écran** : Lorsque vous écoutez une station appartenant à un réseau ou disposant de déclinaisons thématiques ou locales (ex: *Chante France*, *RTL2*, *NRJ*, *FIP*, *Skyrock*...), un nouveau panneau dédié s'affiche directement dans la colonne d'informations de gauche (sous les actions et métadonnées). Vous pouvez naviguer et basculer instantanément d'une déclinaison à l'autre en un clic tout en gardant un œil sur le direct.
- **Accès Direct aux Déclinaisons depuis le Mode Ambiance (Centre de Commandes)** : En plein écran immersif (Mode Soirée / Ambiance), une nouvelle pilule lumineuse interactive `📻 X déclinaisons` apparaît dans le centre de commandes (dock inférieur). Un clic ouvre un popover glassmorphic suspendu permettant de zapper entre toutes les antennes du bouquet sans jamais quitter le visualiseur ni interrompre l'expérience visuelle.
- **Synchronisation Instantanée & Universelle de l'Affichage** : Lors du changement de déclinaison, tous les composants d'affichage se synchronisent en temps réel : pochette de station, flux audio, métadonnées du direct (titre/artiste ICY), badge égaliseur animé, et mise à jour simultanée du Grand Écran et du Mode Ambiance.
- **Moteur de Recherche Radio Résilient (Zero-Loss Cache Fallback)** : Intégration d'un système de secours automatique sur le cache local pour les recherches de stations. Même en cas d'indisponibilité ou d'erreur 503 des serveurs miroirs mondiaux Radio-Browser, vos recherches (ex: `rtl2`, `fip`, `jazz`) restent instantanées, complètes et ne disparaissent plus jamais intempestivement de l'écran.
- **Résolution Ciblée du Bouquet RTL2** : Clarification et fiabilisation des flux officiels du réseau RTL2 (Direct National HD & antenne régionale Mulhouse) directement indexés et accessibles.

---

## 🚀 Nouveautés v6.1.1

### 📻 Perfectionnement de l'Écosystème Radios Web & Fluidité d'Écoute
- **Pastilles de Décompte Ciblées sur les Sous-Filtres Radio** : Lors d'une recherche textuelle, les pastilles de correspondances s'affichent désormais avec précision directement sur les pilules de sous-filtres en bas de barre d'outils (**⭐ Mes Favoris**, **🌍 Top Mondial**, **🇫🇷 France**, **🇧🇪 Belgique**, **🇩🇪 Allemagne**...) et reflètent en direct le nombre exact de bouquets et stations trouvés par catégorie. L'onglet supérieur général reste ainsi totalement épuré.
- **Zéro Coupure lors du Clic sur une Radio Déjà en Écoute** : Si vous cliquez sur la carte ou le bouton d'écoute d'une radio que vous êtes déjà en train d'écouter (dans la grille principale, dans une déclinaison de bouquet ou après une recherche), la diffusion audio n'est plus interrompue ni rechargée depuis le réseau : SoundStash vous redirige immédiatement et en toute fluidité vers la page dédiée de lecture (**Grand Écran**).
- **Reprise de Session Radio au Démarrage (Smart Playback Resume)** : Correction de l'enchaînement de reprise où appuyer sur lecture après un redémarrage pouvait déclencher la collection locale au lieu du flux radio mémorisé.
- **Affichage Dynamique des Déclinaisons de Réseau** : Suppression de l'ascenseur interne (« scroll dans le scroll ») sur la liste des stations d'un même bouquet dans le Grand Écran, la liste adoptant sa hauteur naturelle de manière unifiée avec la page.

---

## 🚀 Nouveautés v6.1.0

### 📻 Intégration Complète des Radios Web & Contrôle du Direct (Timeshifting)
- **Annuaire Mondial Libre (Radio Browser)** : Accédez directement depuis l'application à plus de 45 000 stations de radio à travers le monde. Filtrez instantanément par pays (🇫🇷 France, 🇬🇧 UK, 🇺🇸 USA, 🇩🇪 Allemagne, 🇨🇭 Suisse, 🇯🇵 Japon...), par genre (🎸 Rock, 🎷 Jazz, 🎧 Électro, ☕ Lo-Fi / Chill, 🎻 Classique, 📰 Infos...) ou effectuez une recherche par mot-clé.
- **Contrôle du Direct (Timeshifting jusqu'à 30 minutes)** : Ne ratez plus jamais un solo ou une info importante ! SoundStash maintient un tampon glissant et éphémère de 30 minutes en mémoire vive. Reculez ou avancez instantanément par sauts rapides (`-15s` / `+15s`), naviguez librement dans le temps via la barre de progression, et revenez au direct d'un simple clic sur le badge **`⚡ Revenir au direct`**.
- **Pause Active sans perte de flux** : Mettez la radio en pause pour un appel ou un café : SoundStash continue d'enregistrer le flux en arrière-plan et vous reprendrez exactement là où vous vous êtes arrêté en cliquant sur Play.
- **Affichage des Métadonnées en Direct (*Now Playing*)** : Décodage en temps réel des en-têtes ICY (Shoutcast / Icecast) affichant l'artiste et le titre du morceau en cours de diffusion dans le lecteur et le mini-dock flottant.
- **Gestion des Favoris & Stations Personnalisées** : Marquez vos stations préférées d'une étoile (⭐) pour les retrouver instantanément en tête de liste, ou ajoutez manuellement vos propres flux (MP3, AAC, OGG ou fichiers de playlist `.m3u` / `.pls`) avec outil de test de connexion intégré.
- **Extraction Magique vers l'Atelier (`💾 Sauvegarder ce morceau`)** : Vous adorez le titre qui vient de passer à la radio ? Un clic sur le bouton de sauvegarde extrait le morceau depuis le tampon vers le dossier temporaire de l'Atelier, prêt à être tagué et exporté dans votre collection personnelle.
- **Égaliseur 10 Bandes & DSP Actifs** : Toutes les radios bénéficient nativement de la chaîne audio haute-fidélité de SoundStash (égaliseur 10 bandes, presets DSP Rock/Jazz/Vocal, contrôle du volume au clavier/molette et touches multimédias Windows).

---

## 🚀 Nouveautés v6.0.0

### 🌍 Internationalisation Intégrale (Français & English) — Détection Automatique & Bascule à Chaud
- **Détection transparente selon l'environnement utilisateur (`Auto`)** : Dès le premier lancement, SoundStash détecte automatiquement la langue de votre système d'exploitation / environnement (`navigator.language` & `app.getLocale()`) et affiche l'intégralité de l'application en **Français** ou en **Anglais** sans aucune configuration préalable.
- **Sélecteur de langue avec bascule instantanée à chaud (sans rechargement)** : Choisissez à tout moment entre **`🌐 Automatique (selon le système)`**, **`🇫🇷 Français`** et **`🇬🇧 English`** depuis **Paramètres > Système** ou directement depuis l'assistant de premier démarrage (**Welcome Wizard**). L'interface complète bascule instantanément et réversiblement en temps réel (`Hot-Switch`), sans interrompre la lecture audio ou vidéo en cours.
- **Couverture 100 % de l'application (`frontend/js/core/i18n.js`)** : Traduction intégrale de tous les espaces — **Sanctuaire Musical & Hub Vidéo 16:9**, **Mode Ambiant Plein Écran**, **Égaliseur 10 bandes & Presets DSP**, **Atelier de Recherche, File d'Attente & Éditeur de Tags**, **Outils de Bibliothèque** (Doublons, Reconstitution d'Albums, Nettoyage des Tags, Galerie des Jaquettes), **Paramètres**, **Modales, Infobulles & Notifications Toast**.
- **Guide Utilisateur (`❓ Aide`) intégralement bilingue** : Les 10 chapitres complets du manuel interactif intégré (Présentation, Démarrage, Recherche, Téléchargement, Éditeur & Tags, Bibliothèque, Lecteur & Égaliseur, Mode Ambiant, Paramètres & Cookies, Raccourcis Clavier) sont disponibles intégralement en français et en anglais.
- **Intégration native Windows / Electron (`main.js`)** : Localisation dynamique du menu de la zone de notification (**System Tray**), des boutons de contrôle média de la barre des tâches Windows (**Taskbar Thumbar Buttons**), de l'écran de démarrage (**Splash Screen**) et des boîtes de dialogue natives du système.

---

## 🚀 Nouveautés v5.1.0

### 🔍 Refonte du Moteur & de l'Interface de Recherche de l'Atelier (Albums, EPs, Singles, Vidéos)
- **Enrichissement automatique par la discographie officielle de l'artiste** : Lors d'une recherche d'artiste en filtre `Albums`, `EPs` ou `Singles`, SoundStash sonde en parallèle la page officielle de l'artiste sur YouTube Music et fusionne sa discographie studio officielle complète (Albums Studio, EPs, Singles) tout en pénalisant les albums hommages, karaoké et reprises non sollicités.
- **Extraction de la carte « Résultat Principal » (`musicCardShelfRenderer`)** : Détection et intégration native du résultat vedette (album ou artiste exact) et surclassement systématique des miniatures en haute définition (`544×544`).
- **Classification déterministe Album vs EP vs Single** : Réconciliation croisée entre le tag officiel d'en-tête YouTube Music (`Album`, `EP`, `Single`) et le nombre de pistes (1-3 pistes = `Single`, 4-6 pistes = `EP`, ≥ 7 pistes = `Album`), alignant le badge de chaque carte, son bouton d'action et son filtre.
- **Nouveaux filtres et sous-pilules dynamiques** : Ajout des filtres dédiés `📀 EPs officiels` et `💿 Singles officiels`, barre de 5 sous-pilules (`Tous`, `💿 Albums Studio`, `📀 EPs`, `💿 Singles`, `⚡ Singles & EPs`) synchronisées instantanément sans requête réseau superflue, et pilules de filtrage rapide par catégorie en mode `Tous les types` avec compteurs en temps réel.
- **Protection des pistes audio Live & Durcissement « Artiste strict »** : Les morceaux audio officiels (`ATV`) contenant *Live* restent classés comme pistes audio, et le mode `🎯 Artiste strict` écarte désormais automatiquement les artistes hommages (*Tribute to...*, *Hommage à...*) tout en résolvant l'artiste lors d'une recherche combinée *« Artiste + Album »*.

### 📥 Fiabilisation des Téléchargements, des Tags & de l'Éditeur de l'Atelier
- **Résolution InnerTube proactive des albums officiels (`MPREb_` / `OLAK`) & Persistance `.album_meta.json`** : Avant chaque téléchargement d'album, d'EP ou de single officiel, SoundStash résout et sauvegarde la tracklist de référence dans `.album_meta.json` (nombre total de pistes, titres, artistes, durées et année officielle) et verrouille un dossier de destination unique et déterministe dans `temp_downloads`, éliminant toute scission d'un même album en plusieurs dossiers lorsque certaines pistes ont un tag d'album hétérogène sur YouTube.
- **Préservation des featurings natifs YouTube Music & Extraction `Artiste - Titre`** : Correction de l'ordre des règles `--parse-metadata` de `yt-dlp` (`%(artist,creator,channel,uploader)s:%(artist)s` avant `%(title)s:%(artist)s - %(title)s`) afin de ne jamais écraser les artistes et featurings natifs de piste par le nom de la chaîne YouTube (`- Topic`), et indexation exacte des crédits par numéro de piste réel dans `uniformize_album`.
- **Transmission complète des métadonnées depuis la Recherche & File d'attente enrichie** : `downloadItemFromSearch` transmet désormais systématiquement l'album, l'artiste, l'année et la qualité vidéo (`video_quality`) pour tous les types de médias ; la file d'attente affiche `Artiste — Titre` ainsi que la résolution vidéo (`MP4 · 1080p`), et réinitialise proprement la barre de progression à `0%` entre deux tâches consécutives.
- **Persistance intégrale des brouillons & Isolation de la Galerie des Jaquettes** : Mémorisation du type manuel d'album (`manual_type`) et des numéros de pistes MusicBrainz dans les brouillons de l'Éditeur et lors du `Tout exporter`, prise en charge des types `video` et `clip` sur `/api/album/set-type`, et isolation complète de la Galerie des Jaquettes (`🖼️ Jaquettes`) pour ne jamais altérer l'album en cours d'édition dans l'onglet individuel.

---

## 🚀 Nouveautés v5.0.4

### ⏯️ Mémorisation & Reprise Transparente de Session Musicale (Smart Resume)
- **Sauvegarde automatique et continue de votre écoute** : Lorsque vous fermez SoundStash ou installez une mise à jour, l'application mémorise intégralement l'état de votre écoute (morceau actif, position exacte à la seconde près, album, playlist ou catalogue complet « Tout », mode Aléatoire, mode Répétition et file d'attente prioritaire).
- **Reprise instantanée en 1 touche (`Espace` ou `▶`)** : Dès la réouverture de l'application, votre titre vous attend dans le centre de commandes inférieur exactement là où vous l'aviez laissé. Une simple pression sur la **barre d'espace** (ou un clic sur **Play**) relance immédiatement la musique avec fondu doux sans perdre le fil de votre session.
- **Notification intelligente de première réouverture** : Lors de la première réouverture suivant une sauvegarde de lecture, une notification discrète vous informe que votre morceau est prêt à reprendre à son horodatage exact.

---

## 🚀 Nouveautés v5.0.3

### 🎧 Écoute Sanctuarisée & Alerte Cookies Contextualisée (Atelier uniquement)
- **Zéro interruption au lancement en mode écoute** : La vérification de session YouTube (`cookies.txt`) s'effectue désormais de manière totalement silencieuse au démarrage de l'application. Vous pouvez lancer SoundStash uniquement pour écouter votre musique sans jamais être interrompu par une fenêtre d'alerte sur le Lecteur Audio.
- **Déclenchement contextuel à l'ouverture de l'Atelier** : La modale d'alerte *« Session YouTube Expirée »* (avec accès direct en 1 clic aux Paramètres) ne s'affiche désormais **qu'au moment où vous ouvrez l'Atelier** (`openWorkshopDrawer`) pour effectuer des recherches ou des téléchargements.
- **Badges de statut toujours synchronisés** : Les indicateurs visuels de session dans l'Atelier et les Paramètres restent pré-vérifiés et à jour en temps réel dès l'arrière-plan.

### 🛠️ Consolidations & Correctifs Techniques
- **Repli automatique sur expiration de cookies fiabilisé** : Correction du flux de relance en mode anonyme dans `downloader.py` lors de l'expiration d'une session en cours de téléchargement.
- **Extraction parallèle des pochettes & Restauration RGB** : Parallélisation asynchrone (`asyncio.as_completed`) de l'extraction des couvertures embarquées et conversion automatique des profils avec transparence (`RGBA`, `LA`, `P` ➔ `RGB`) lors de la réparation JPEG haute qualité.
- **Destinations rapides d'exportation & Détection de concerts** : Résolution complète des sous-dossiers par défaut (`Bureau`, `Musique`, `Téléchargements`) dans l'Atelier d'exportation et discrimination stricte des concerts via le marqueur explicite `is_concert`.

---

## 🚀 Nouveautés v5.0.2

### 💎 Reconstitution d'Album Haute Fidélité (Flux 256K AAC / itag 141)
- **Alignement avec la session active** : Le module de reconstitution d'album transmet désormais automatiquement les cookies de session YouTube Music lors du téléchargement des pistes substituées.
- **Priorité au flux studio natif** : Sélection prioritaire du conteneur AAC 256 kbps (`itag 141`), alignant le débit des substituts (~259k - 260k) sur le reste de l'album officiel.

### 🛡️ Navigation Sanctuaire & Fluidité de Défilement
- **Maintien intégral du scroll en téléchargement** : Débouncing intelligent (500 ms) des notifications WebSocket `library_updated` et préservation chirurgicale de la position de défilement pendant l'arrivée de nouvelles pistes (plus aucun retour forcé en haut de page).
- **Isolation déterministe des vues de détail** : Le niveau de défilement de la grille des albums et playlists est sanctuarisé lors des consultations de détails d'albums avec retour au pixel près.
- **Élimination définitive du scintillement de sélection** : Règle de visibilité sécurisée empêchant toute micro-oscillation ou conflit de scroll lors du clic sur une piste d'album.

---

## 🚀 Nouveautés v5.0.1

### 🔊 Nouveau Visualiseur Audio « Cyber Subwoofer » 3D (Mode Ambiance)
- **Modèle physique réactif & noble** : Subwoofer 3D incliné avec perspective ~ -18°, châssis métallique gunmetal/chrome, 8 boulons hexagonaux, suspension en caoutchouc toroïdale et membrane conique concave avec 6 anneaux concentriques nets.
- **Dôme central ultra-brillant** : Dust cap avec reflet spéculaire courbé élégant et débattement mécanique fluide calé sur les basses et percussions.
- **Réactivité acoustique calibrée** : Piston mécanique fluide (~20-25 px sur les drops) animé par la combinaison des attaques percussives (`kick` et transitoires) et de la pression des sous-basses (`20 Hz - 350 Hz`).
- **Ondes de choc & Lasers d'horizon** : Génération d'ondes de choc néon concentriques sur les frappes rythmiques franches, triple faisceau laser traversant l'horizon avec oscilloscope temps réel connecté à `waveform`.
- **Tours LED spectrales & Étoiles diamant** : 32 colonnes spectrales (16 gauche + 16 droite) avec *peak hold*, étoiles de diamant spéculaires à 4 branches sur la couronne et nuée stellaire 3D de 90 particules.
- **Stabilisation & Protection Anti-Flood** : Optimisation des écouteurs de recherche et dédoublonnage strict des toasts de notification.

---

## 🚀 Nouveautés v5.0.0

### 📦 Atelier d'Exportation Multimédia Hautes Performances (Multi-threading)
- **Exportation universelle audio & vidéo** : Exportez tout ou partie de votre collection vers n'importe quel dossier ou support externe (clé USB, smartphone, baladeur audiophile).
- **Parallélisation multi-cœurs (jusqu'à 12 threads simultanés)** : L'export tire parti de l'intégralité du processeur (`ThreadPoolExecutor` à concurrence dynamique), garantissant des transferts et transcodages ultra-rapides sans goulot d'étranglement.
- **Transcodage audio & préservation de qualité** :
  - **Mode copie brute** : conservation intégrale des conteneurs (`.m4a`, `.flac`, `.opus`, `.mp3`) et métadonnées d'origine.
  - **Mode conversion FFmpeg haute fidélité** : conversion vers MP3 (128 / 192 / 256 / 320 kbps), AAC, OGG Vorbis, FLAC (lossless) et OPUS avec tags injectés.
- **Hiérarchies de dossiers personnalisables** :
  - `Artiste / Album / Titre` (organisation hiérarchique classique).
  - `Artiste - Album / Titre` (regroupement par dossier d'album).
  - À plat `Artiste - Album - Titre` (idéal pour autoradios et lecteurs sans navigation arborescente).
- **Séparation automatique & Playlists M3U8** :
  - Répartition nette en sous-dossiers dédiés `Audio/` et `Vidéo/`.
  - Génération automatique d'une playlist universelle `Playlist_Export.m3u8` encodée en UTF-8 avec directives `#EXTINF`.
- **Sélecteur interactif d'albums et pistes avec panier persistant** :
  - Recherche instantanée par nom d'artiste, album ou piste.
  - Dépliage accordéon des albums pour cocher ou décocher des pistes individuelles à la volée.
  - Sélecteur de vidéos intégré.
  - Sauvegarde et restauration automatique du panier de sélection (`export_selected_items.json`) pour ne jamais perdre son travail de sélection.
- **Estimation de stockage en temps réel & Progression WebSocket** :
  - Calcul dynamique de l'espace disque requis et de l'espace disponible sur la destination avec alerte visuelle en cas de saturation.
  - Barre de progression fluide en temps réel avec statistiques (pistes traitées, vitesse, temps restant estimé).

### 🛠️ Refonte Ergonomique de l'Atelier
- **Fusion et lisibilité accrue** : Réorganisation des sous-onglets de l'Atelier pour une productivité maximale.
- **Accès direct « Tags par lot »** : Accès direct au taggage groupé sans intermédiaire redondant.
- **Cohérence stylistique et fluidité** : Interface modernisée avec icônes contextuelles, boutons d'action rapide et retour visuel instantané.

---

## 🚀 Nouveautés v4.2.3

### ⚡ Détection Magique de l'Année Officielle Intégrée au Téléchargement
- **Recherche automatique au téléchargement** : chaque album téléchargé déclenche désormais la recherche de sa véritable date de sortie studio originale via MusicBrainz `release-group` (`first-release-date`) avec repli ultra-rapide sur l'API iTunes.
- **Fin des années d'upload YouTube erronées** : les années parasites (dates de rééditions numériques, remasters tardifs ou uploads YouTube de 2015/2017/2021) sont automatiquement remplacées par la première parution historique.
- **Écriture physique réelle Kid3** : application instantanée et pérenne sur chaque piste physique en session directe par flux (`set date` + `set year` pour les conteneurs QuickTime `.m4a`/AAC et tags ID3 `.mp3`). Synchronisation instantanée du fichier `.album_meta.json` et de l'indexothèque.

### 🏷️ Onglet « Tags par Lot » & Édition Rapide Multi-Champs
- **Évolution de l'onglet** : l'ancien sous-onglet « Genres par lot » devient **« Tags par lot »** et permet d'appliquer simultanément ou séparément l'**Artiste**, le **Genre** et l'**Année** sur une sélection d'albums.
- **Bouton Magique Unitaire `⚡` & Détection Groupée** : bouton éclair sur chaque ligne d'album et bouton d'action par lot `⚡ Années officielles` pour corriger rapidement sa collection sans ressaisir manuellement.
- **Ergonomie & Espacement** : élargissement des colonnes Genres et Année, masquage des steppers natifs de Chromium (spin-buttons) pour éliminer toute troncature du 4e chiffre (ex: `2020` 100% visible).

### 🛡️ Verrouillage Hermétique du Scroll Arrière-Plan dans l'Atelier
- **Arrière-plan sanctuaire immobile** : au survol et à l'ouverture de l'Atelier, le lecteur audio et la discothèque en arrière-plan ne bougent plus d'un millimètre (`overflow: hidden` sur `body` et `html` + `overscroll-behavior: contain`).
- **Capture intelligente de molette** : le contenu interne de l'Atelier (recherches, tableaux, logs) défile avec une fluidité totale, mais dès que les extrémités sont atteintes ou que la souris survole l'en-tête/les zones statiques, la propagation de l'événement `wheel` est immédiatement neutralisée.
- **Mémorisation de position** : la position exacte de scroll de la collection est sauvegardée et restaurée au pixel près à la fermeture de l'Atelier.

---

### 🎯 Dissociation Intelligente des Albums Homonymes par Artiste
- **Élimination des faux positifs « Déjà dans ma collection »** : le moteur de reconnaissance (`SmartMatcher`) vérifie désormais strictement la compatibilité d'artiste avant de comparer les titres d'albums. Deux albums portant le même nom mais composés par des artistes distincts (ex. *Metropolis* de *Marvel83'* vs *Metropolis* de *Timecop1983*) ne sont plus jamais confondus.
- **Score déterministe** : lorsque les artistes sont identifiés et sans lien de parenté, le score de similarité est immédiatement verrouillé à `0.0`. L'album recherché s'affiche comme neuf et téléchargeable directement en un clic.
- **Préservation des variantes légitimes** : prise en charge native des collaborations (*Marvel83' & Timecop1983*), des variantes typographiques (*AC/DC* / *AC DC*), des chaînes YouTube thématiques (*- Topic*, *- Thème*) et des compilations multi-artistes (*Various Artists*).
- **Sécurisation des dossiers temporaires et des prévisualisations** : la vérification empêche également les fausses alertes de « pistes manquantes » dans la modale d'album et les collisions dans le répertoire temporaire.

### ⚡ Résilience & Déblocage du Moteur de Téléchargement
- **Correction d'un blocage silencieux de file** : résolution d'une collision de portée de variable interne (`UnboundLocalError`) liée à la vérification de session YouTube dans `backend/downloader.py`.
- **Tolérance aux pannes renforcée** : sécurisation intégrale de la boucle de file d'attente avec journalisation complète des traces d'erreurs (`exc_info=True`) et notification temps réel via WebSocket pour éviter tout gel du worker d'arrière-plan.

---

## 🚀 Nouveautés v4.2.1

### ⚡ Visibilité & Clarté de la File de Téléchargement (Batch)
- **Affichage permanent du téléchargement en cours** : le panneau de la file d'attente ne disparaît plus quand il n'y a qu'un seul téléchargement. Il met désormais en valeur la tâche active avec un badge `⚡ En cours` et son titre, éliminant tout doute sur le lancement de l'opération.
- **Libellés de notification intelligents** : le message de confirmation distingue désormais clairement un téléchargement qui démarre immédiatement (*« « Album » en cours de téléchargement ! »*) d'un album mis en attente après un autre (*« « Album » ajouté à la file d'attente ! »*).
- **Annulation directe depuis la file** : bouton d'annulation rapide directement présent sur l'élément en cours dans la file d'attente.

### 🛡️ Réconciliation Dynamique des Boutons de Téléchargement
- **Élimination définitive du blocage « En file d'attente »** : les boutons du Lecteur Audio, de la modale d'album et des cartes de recherche vérifient désormais en temps réel l'état effectif de la file WebSocket. Si un téléchargement s'achève ou est annulé, le bouton est automatiquement dégrisé et redevient immédiatement cliquable.
- **Repli automatique anti-expiration des cookies (Fallback transparent)** : si vos cookies YouTube expirent en plein téléchargement, SoundStash tente automatiquement et sans interruption un repli en accès standard anonyme (pour récupérer les pistes publiques sans planter), tout en avertissant l'utilisateur de renouveler sa session pour la haute fidélité.

---

## 🚀 Nouveautés v4.2.0

### 🎧 Sanctuarisation Intégrale de la Lecture dans l'Onglet « Tout »
- **Clic sur une piste non-destructif** : cliquer sur un titre dans le catalogue ou la recherche dense lance immédiatement l'écoute sans restreindre la file au seul album cliqué. La collection intégrale demeure active en toile de fond.
- **Respect absolu des options utilisateur (Aléatoire & Répétition)** :
  - **Aléatoire préservé** : si le mode Aléatoire (`🔀`) est actif, le titre cliqué est joué puis la lecture continue de brasser aléatoirement l'ensemble de votre discothèque.
  - **Séquentiel continu** : si l'Aléatoire est désactivé, la lecture avance naturellement piste par piste, puis enchaîne automatiquement avec l'album suivant du catalogue sans coupure.
  - **Répétition intacte** : les modes Répéter (`🔁` Tout / `🔂` Titre) ne sont plus jamais écrasés ni réinitialisés par un clic ou par l'activation du shuffle.
- **Métadonnées fidèles** : l'album d'origine réel de chaque morceau s'affiche en grand sur la barre persistante et dans le mode Ambiance (remplaçant le libellé générique « Toute la Collection »).

### 🌌 Restauration Déterministe de la Lecture en Cours (« N ») & Mode Ambiance
- **Retour direct sur l'écran d'écoute** : à la fermeture du Mode Ambiance (bouton fermer ou raccourci clavier), votre vue de lecture en cours (« En cours d'écoute » ou détail d'album) est instantanément réancrée avec recentrage automatique de la piste active.
- **Touche `N` universelle** : utilisable directement depuis le Mode Ambiance pour quitter instantanément le visualiseur plein écran et basculer sur les détails du titre en cours.
- **Navigation arrière protégée** : les boutons souris précédent / retour arrière ne ferment plus les détails d'albums en sourdine pendant le visionnage du visualiseur Synthwave.

### 🏷️ Détection Fine des Genres Musicaux (Apple Music / iTunes)
- **Élimination du tag générique « Music »** : correction automatique des tags hérités des imports YouTube (qui classent tout arbitrairement sous la catégorie unique « Music »).
- **Interrogation automatique de l'API Apple Music / iTunes** : identification précise et intelligente des véritables styles musicaux (*Synthwave, Heavy Metal, French Pop, Progressive Rock, Trip Hop, etc.*) lors de la récupération et de l'uniformisation d'albums.

### 🎛️ Centre de Commandes Standard Flottant Permanent
- **Visibilité permanente de la barre de lecture** : le centre de commandes inférieur (`#persistent-player-bar`) reste désormais présent en continu, même à l'arrêt ou au démarrage de l'application, prêt à lancer la musique en 1 clic.
- **Sanctuarisation du Mode Ambiance** : masquage propre et automatique de la barre standard en Mode Ambiance pour laisser place nette au dock immersif dédié.

### 📐 Finitions Visuelles & Ergonomie du Cadre
- **Zéro distorsion au survol** : suppression du zoom/décalage sur le bouton « En cours d'écoute » qui tronquait ses arrondis et sa bordure supérieure.
- **Marges respirantes sur les playlists** : harmonisation des tuiles de playlists avec 12px de marge interne élégante (identique aux albums).
- **Fin naturelle du cadre de contenu** : suppression des grands rectangles noirs vides sous les listes courtes (Clips, Genres, Artistes).
- **Cadre supérieur compact et stable** : hauteur fixe de 173px sans renvoi à la ligne en mode fenêtré, et largeur minimale portée à 1100px sanctuarisant la disposition spacieuse à 5 colonnes.

---

## ✨ Nouveautés v4.1.2

### 🔀 Logique de Lecture & Aléatoire Perfectionnée dans l'Onglet « Tout »
- **Matrice Aléatoire & Répétition claire et intuitive** :
  - **Aléatoire désactivé (`🔀` OFF)** : lecture séquentielle stricte (piste suivante dans la liste).
  - **Aléatoire activé (`🔀` ON)** : brasse l'ensemble de la discothèque (équivalent direct à « Aléatoire collection »).
  - **Rester dans l'album en cours grâce à la Répétition (`🔁`)** :
    - **`🔁` Activé + `🔀` OFF** : boucle sur l'album en cours en lecture séquentielle ordonnée (repart à la piste 1 à la fin).
    - **`🔁` Activé + `🔀` ON** : lecture aléatoire confinée strictement à l'intérieur de cet album.
    - **`🔂` Répéter 1** : rejoue la même piste en boucle.
- **Enchaînement séquentiel automatique entre albums** :
  - Si la répétition est désactivée (`repeatMode: "none"`), la fin d'un album enchaîne directement avec l'album suivant selon le tri actif du catalogue.
- **Application immédiate de tous les tris du catalogue** :
  - Réactivité instantanée de l'intégralité des modes de tri de l'onglet « Tout » (Artiste, Album, Genre, Année, Nombre de pistes, etc.) avec réordonnancement immédiat du DOM sans blocage.

---

## ✨ Nouveautés v4.1.1

### 🎬 Envoi de Vidéos vers la File d'Attente (Clips & Concerts)
- **Options complètes de file d'attente sur les vidéos** : boutons dédiés « Lire ensuite (priorité) » et « + File (Ajouter à la file d'attente) » intégrés directement sur chaque carte de clip vidéo, concert et résultat de recherche vidéo.
- **Enchaînement et lecture mixte fluide** : les vidéos en file d'attente s'intercalent naturellement avec vos pistes audio, ouvrent automatiquement la vidéo et enchaînent avec la suite de votre écoute sans interruption.

### ✋ Réorganisation des Playlists par Glisser-Déposer (Drag & Drop)
- **Poignée de saisie à barres (`☰`) à droite de chaque piste** : déplacez vos titres à la souris pour réorganiser l'ordre exact de vos playlists personnalisées.
- **Indicateurs visuels dynamiques** : surbrillance immédiate de la position cible (ligne d'insertion supérieure ou inférieure) et mise à jour 0ms de l'affichage avec renumérotation automatique.
- **Sauvegarde et synchronisation instantanée** : le nouvel ordre est immédiatement enregistré et propagé en direct dans le lecteur si la playlist est en cours d'écoute.

### 📑 Actions Playlists dans l'Onglet « Tout » (Catalogue Intégral) & Envoi d'Albums
- **Envoi de morceaux vers une playlist depuis l'onglet « Tout »** : bouton dédié `+ Playlist` sur chaque piste individuelle de tous les blocs d'albums et lignes de recherche denses du catalogue continu.
- **Envoi d'albums entiers vers une playlist en 1 clic** : bouton `+ Playlist` sur la barre latérale de chaque album du catalogue complet pour injecter instantanément l'intégralité de ses pistes.
- **Synchronisation temps réel universelle (Zéro Ctrl+F5)** :
  - **Mise à jour immédiate de la vue détail de playlist** (tableau DOM, compteurs, durées cumulées, badges audio/vidéo).
  - **Mise à jour en continu de la grille des cartes de playlists** et du badge de décompte du sous-onglet.
  - **Synchronisation en direct du lecteur audio et de la file d'attente** : si la playlist modifiée est activement jouée, sa liste interne, le panneau de lecture (`PlayerTab`) et le tiroir latéral (`QueueDrawer`) sont rafraîchis en temps réel sans interrompre le morceau en cours d'écoute.

---

## ✨ Nouveautés v4.1.0

### 🔍 Recherche Globale Unifiée & Intelligente
- **Moteur de recherche unifié et transversal** : accessible depuis n'importe quel onglet du lecteur via la barre de recherche supérieure ou les raccourcis `/` et `Ctrl+F`.
- **Résultats multi-catégories instantanés** : agrégation en temps réel de tous vos médias musicaux et audiovisuels :
  - **⭐ Meilleur résultat (Top Match)** : mise en avant dynamique du résultat le plus pertinent sous forme de carte grand format interactive.
  - **🎵 Titres** : recherche stricte par nom de morceau pour éviter la pollution par les artistes ou noms d'albums, avec jaquette compacte (44×44px), métadonnées complètes et bouton d'action directe.
  - **💿 Albums** : grille carrée d'albums correspondants avec lecture d'album en 1 clic.
  - **🎬 Clips & Concerts** : vignettes 16:9 avec badges de durée et de type, lancement direct sans quitter l'interface.
  - **🎤 Artistes** : cartes d'artistes avec compteur d'albums et accès direct à la discographie.
  - **🏷️ Genres & 📑 Playlists** : exploration rapide de vos classifications et sélections personnalisées.
- **Filtres par pilules réactives** : basculez en un clic entre `[Tout]`, `[Titres]`, `[Albums]`, `[Clips & Concerts]`, `[Artistes]`, `[Genres]` et `[Playlists]`.
- **Navigation non-destructive** : mémorisation de l'onglet et de la position de scroll précédents. Sortie instantanée via la touche `Échap`, la croix `✕` ou le bouton contextuel `← Revenir`.

---

## ✨ Nouveautés & Fonctionnalités Clés (v4.0.0)

### 1. 🎧 Lecteur Audio Sanctuaire & Expérience d'Écoute
- **Double colonne ergonomique** sanctuarisée (largeur minimale 1040px) avec file d'attente intuitive (« Lire », « Ensuite », « + File »).
- **Sélecteur de sortie son Windows 11 en direct** : basculez instantanément votre flux audio vers votre casque, vos haut-parleurs ou votre écran HDMI/DisplayPort depuis la barre de lecture et le dock du Mode Ambiance sans aucune micro-coupure.
- **Navigation ergonomique fluide & Souris X1 / Backspace** : pile de navigation intelligente avec boutons retour contextuels précis (`← Revenir aux albums (Artiste / Genre)`), support natif du bouton précédent de la souris (Bouton 4 / X1) et fermeture progressive des tiroirs et modales.
- **Égaliseur 10 bandes** haute précision avec 10 presets DSP (Basses profondes, Voix claire, R&B, Rock, etc.).
- **Correction physiologique (Loudness contour)** : compensation dynamique pour préserver l'équilibre basses/aigus à faible volume.
- **Fondu audio (Audio Fader / Crossfade)** paramétrable pour des transitions musicales sans rupture.
- **Mode Ambiance immersif** plein écran avec visualiseur procédural réactif (4 univers rétro-futuristes).
- **Mode Soirée (Party Lock)** verrouillable par code PIN à 4 chiffres pour sanctuariser la lecture lors d'événements tout en laissant la navigation et la file d'attente libres.
- **Minidock persistant** : lecture continue et contrôles accessibles partout lors de la navigation dans l'atelier ou la bibliothèque.
- **Diffusion Réseau** : Intégration Chromium Media Router pour diffuser directement vers les Smart TVs (LG WebOS, Chromecast, DLNA).
- **Badges de format et débit audio** : affichage discret et élégant du format et du débit réel (FLAC, AAC 256k, MP3 320k) aligné avant la durée des pistes.

### 2. 🌐 Catalogue Global « Tout » & Fluidité Extrême
- **Vue continue « Tout » sans pop-in** : exploration fluide de l'ensemble de votre collection sans découpage saccadé.
- **Virtualisation CSS native** (`content-visibility: auto`) : calcul et peinture limités aux éléments visibles dans le viewport, garantissant 60 FPS constants même sur des bibliothèques de 5 000+ pistes.
- **Préchargement silencieux en arrière-plan (Prefetch)** : catalogue indexé et pré-rendu en tâche de fond dès l'ouverture de l'application, rendant l'onglet disponible instantanément au clic.
- **Recherche globale ultra-rapide (< 1ms)** : indexation normalisée en temps réel pour filtrer immédiatement titres, albums ou artistes, avec surlignage des termes trouvés.
- **Tri multi-modes dynamique** : tri instantané par artiste, titre, genre, année, nombre de pistes ou durée.

### 3. 🎬 Hub Vidéo Musical & Concerts 16:9
- **Double univers vidéo dédié** : séparation automatique et intelligente entre les **Clips musicaux** et les **Concerts intégraux**.
- **Lecteur vidéo haute performance** : sélecteur de résolutions (jusqu'à la 4K / 2160p à 60 FPS) et contrôle de la vitesse de lecture (0.5x à 2.0x).
- **Picture-in-Picture & Mode Cinéma** : mini-lecteur flottant persistant et mode plein écran avec masquage automatique des contrôles en période d'inactivité.
- **Mixage synchronisé** : pont audio transparent entre le flux vidéo et l'infrastructure audio du lecteur.

### 4. 🏷️ Atelier d'Organisation "Tag-First" & Reconstitution
- **Reconstitution intelligente d'albums (v4.0.0)** : modale 960px dédiée comparant les fichiers disque avec la discographie officielle, extraction automatique du cœur de titre pour les bandes originales (OST / Soundtracks) et recherche/téléchargement de pistes manquantes en 1 clic avec conservation des tags d'origine.
- **Surveillance continue en direct (Windows Explorer Sync)** : surveillance continue par `LibraryWatcher` de votre bibliothèque et du dossier `temp_downloads`. Tout ajout, déplacement ou suppression effectué depuis l'Explorateur Windows est reflété instantanément sans recharger l'application (F5).
- **Atelier et zone de transit dédiée** : téléchargez ou importez vos médias dans un dossier temporaire dédié (`temp_downloads`), vérifiez leur structure, écoutez-les et éditez leurs métadonnées avant l'exportation finale vers votre bibliothèque musicale (`Library`).
- **Gestion des cookies YouTube (`cookies.txt`)** : importateur sécurisé 100% local avec guide pas-à-pas intégré dans les paramètres pour contourner sans effort les restrictions réseau.
- **Nettoyage automatique des bruits et tags superflus** : suppression des mentions parasites (`(Official Audio)`, `[Clip Officiel]`, `4K Remaster`, etc.).
- **Normalisation Kid3-CLI** : standardisation des métadonnées ID3v2, Vorbis et MP4 pilotée par moteur natif.
- **Pochettes HD & Métadonnées certifiées** : intégration automatique de jaquettes haute définition et tags officiels.
- **Support des albums multi-disques** : gestion transparente des disques multiples (`Disc 1`, `Disc 2`, etc.).

### 5. 🗂️ Bibliothèque Modulaire, Playlists & Smart Playlists
- **Vues spécialisées** : **Albums**, **Tout**, **Artistes** (grille réactive commutable 3 ou 4 colonnes), **Genres**, **Clips**, **Concerts** et **Listes** (Playlists).
- **Smart Playlists Illimitées & Multi-genres stricts (v4.0.0)** : génération dynamique de listes thématiques (par genre ou décennie) avec sélection jusqu'à l'intégralité des pistes disponibles et suggestion exclusive des tags de genre réels.
- **Tuiles d'albums enrichies** : affichage du tag de genre directement sous le nom de l'album avec filtrage direct au clic, badges de type (Album, Single, EP, Rip Audio).
- **Playlists Mixtes auto-guérissantes** : listage exclusif de titres physiquement présents sur le disque, élimination automatique des fichiers supprimés et reconstitution dynamique en temps réel via WebSocket.

---

## ⌨️ Raccourcis Clavier & Ergonomie

| Raccourci | Action |
|---|---|
| `Espace` | Lecture / Pause |
| `Flèche Gauche` / `Flèche Droite` | Recul / Avance rapide (5 secondes) |
| `Flèche Haut` / `Flèche Bas` | Volume (+ / - 5%) |
| `Molette de la souris` | Réglage précis du volume sur la barre de lecture ou le mini-lecteur |
| `M` | Couper / Rétablir le son (Mute) |
| `V` | Alterner l'affichage de la vidéo (Mode standard et Mode ambiance) |
| `L` | Basculer le mode de répétition (Désactivé / Répéter tout / Répéter la piste) |
| `Ctrl + F` | Activer instantanément la barre de recherche |
| `Échap` | Fermer le volet ouvert / Quitter le mode plein écran |

---

## 🏗️ Architecture du Projet

```
SoundStash/
├── backend/                  # Serveur local FastAPI (API REST, gestionnaires audio/vidéo)
│   ├── app.py                # Point d'entrée de l'API & orchestration
│   ├── catalog_manager.py    # Indexation et synchronisation du catalogue musical
│   ├── video_manager.py      # Gestionnaire du hub vidéo (clips & concerts)
│   ├── tagger.py             # Moteur de taggage et normalisation Kid3-CLI
│   └── ytm_service.py        # Connecteur d'indexation musicale (recherche de discographie, métadonnées)
├── frontend/                 # Interface Web moderne modulaire (Vanilla JS & CSS découplé)
│   ├── css/                  # 11 modules CSS spécialisés (player, layout, tagger, eq...)
│   └── js/                   # 20 modules JS (audio_player, tagger, ambient, video, playlists...)
├── scripts/                  # Outils d'automatisation, tests unitaires et bootstrap
│   ├── bootstrap_dependencies.py # Script de récupération 1-clic des binaires requis
│   └── test_core_modules.js      # Suite d'assurance qualité Electron (409 tests E2E & unitaires)
├── build/                    # Icônes et métadonnées d'empaquetage Windows
├── bin/                      # (Local) Exécutables d'exécution : yt-dlp, ffmpeg, ffprobe, kid3
├── python_runtime/           # (Local) Environnement Python 3.11 embarqué
├── main.js                   # Processus principal Electron & IPC
├── preload.js                # Pont de communication sécurisé Electron
├── SoundStash.bat            # Lanceur Windows 1-clic direct
├── Build_Environment.bat     # Assistant de configuration, vérification & compilation 1-clic
├── requirements.txt          # Dépendances Python
├── package.json              # Dépendances Node & scripts npm
└── THIRD_PARTY_LICENSES.md   # Mentions légales & rétribution des projets tiers
```

---

## 🚀 Installation & Développement

### Prérequis
- Windows 10 ou 11 (64-bit)
- [Node.js](https://nodejs.org/) (v18+)
- [Python](https://www.python.org/) (v3.11+)

### 1. Cloner le dépôt
```bash
git clone https://github.com/Helmicretro/SoundStash.git
cd SoundStash
```

### 2. Configuration & Bootstrap Automatisé (Recommandé)
Double-cliquez simplement sur **`Build_Environment.bat`** à la racine du projet. Ce script tout-en-un s'occupe de :
- Vérifier la présence de Node.js et Python 3.11 sur votre système.
- Installer les modules npm et les paquets Python (`requirements.txt`).
- Télécharger et configurer l'ensemble des outils autonomes dans `bin/` (`yt-dlp`, `ffmpeg`, `kid3`, `rcedit`) ainsi que le runtime embarqué pour la compilation.
- Vous offrir un menu 1-clic pour tester, lancer en dev ou compiler vos versions portables et installateurs.

---

### Alternative manuelle en ligne de commande :

```bash
# Installation des dépendances
npm install
pip install -r requirements.txt

# Téléchargement des outils externes autonomes
python scripts/bootstrap_dependencies.py

# Lancement en mode développement
npm start
```
*Ou double-cliquez directement sur `SoundStash.bat`.*

---

## 📦 Compilation & Empaquetage

Pour générer les exécutables Windows finaux autonomes :

```bash
# Générer l'installateur NSIS classique (.exe) et la version Portable
npm run dist

# Générer uniquement la version Portable autonome
npm run dist:portable

# Générer uniquement l'installateur NSIS
npm run dist:installer
```
Les exécutables générés se trouvent dans le dossier `dist/`.

---

## 🧪 Tests & Assurance Qualité

SoundStash intègre une suite de validation modulaire complète pour certifier l'intégrité fonctionnelle :

```bash
npx electron scripts/test_core_modules.js
```
*Valide l'intégrité des 152 tests unitaires couvrant le lecteur audio, le catalogue, le tagger, l'égaliseur et les playlists.*

---

## ⚖️ Licence, Crédits & Rétributions Open-Source

- **SoundStash** est sous licence [MIT](LICENSE) - Copyright (c) 2026 Helmicretro.
- **Conception & Développement** : Conçu et développé par [Helmicretro](https://github.com/Helmicretro) en pair programming avec l'assistance de l'IA **Antigravity** (Google DeepMind).
- **Projets Tiers** : Ce logiciel s'appuie sur d'excellents projets open-source dont **yt-dlp**, **FFmpeg**, **Kid3**, **Electron**, **FastAPI**, et bien d'autres.
- Pour consulter la liste exhaustive des licences, auteurs et clauses de conformité LGPL/GPL, veuillez vous référer à [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/a57c41e7-8665-4e14-82d8-fce750a46408" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/a6a99456-d27c-4bdf-852b-463362012970" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/57a4ba1c-088c-44bc-848a-1ab0a292db92" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/cdcb2d3f-3c51-4703-bbde-c7cde2f46305" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/c188eb99-044c-4926-a129-4518d0268c58" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/f3b5e76c-4b2e-483f-a1e9-20f86311362d" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/5013e98c-eb54-41e6-8c31-6e90adf6d8f8" />

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/bbd76cfd-e9f4-4297-be00-cc85ad2125d3" />

<img width="1919" height="1079" alt="image" src="https://github.com/user-attachments/assets/4cb2727b-e607-4563-a1e6-ac7a722ed802" />
