# Guide d'adaptation Promo Studio (SoundStash)

Ce guide permet a un humain ou un agent IA d'adapter rapidement une video promotionnelle SoundStash a une nouvelle version sans modifier le moteur de capture ni le moteur de rendu.

---

## 1. Architecture du dossier `promo_studio/`

- `storyboard.json` : contrat declaratif principal (metadonnees, captures d'ecran/clips, scenes).
- `capture_app.js` : moteur Electron generique qui lance SoundStash en lecture seule (`1920x1080`) et enregistre chaque entree de `captures` dans `assets/captured/`.
- `promo.html`, `promo.css`, `promo_engine.js` : moteur de rendu deterministe `1920x1080` + interface Studio Interactive (`?preview=1`).
- `render_video.js` : compilateur MP4 frame-par-frame (Electron `capturePage()` pipe vers `bin/ffmpeg.exe`, zero PNG temporaire).
- `preview_server.js` : serveur HTTP local minimal pour le mode Preview interactif.
- `run_promo.ps1` : point d'entree PowerShell unique (`-Mode preview | draft | final`).
- `assets/captured/` : captures automatiques (ecrasees a chaque capture).
- `assets/custom/` : captures manuelles prioritaires (jamais ecrasees par `capture_app.js`).
- `out/` : videos MP4 generees.

---

## 2. Schema complet de `storyboard.json`

### Section `meta`

| Champ | Type | Description |
| :--- | :--- | :--- |
| `appName` | `string` | Nom de l'application (ex. `"SoundStash"`). |
| `version` | `string` | Etiquette de version affichee (ex. `"v8.4.3"`). |
| `tagline` | `string` | Accroche globale. |
| `theme` | `string` | Theme visuel : `"outrun"`, `"minimal-dark"`, `"retro-crt"`, `"clean-light"`. |
| `bpm` | `number` | Tempo musical utilise pour les pulsations visuelles et la duree en temps (`beats`). |
| `audio` | `string` | Fichier audio par defaut relatif a `promo_studio/` (ex. `"music.mp3"`). Ignore s'il est absent. |
| `defaultTransition` | `string` | Transition par defaut : `"cut"`, `"glitch"`, `"slide"`, `"zoom"`. |

### Section `captures`

Chaque entree decrit un ecran a capturer automatiquement dans SoundStash (mode strictement lecture seule) :

| Champ | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` | Identifiant unique (genere `assets/captured/<id>.png` ou `.mp4`). |
| `type` | `string` | `"screenshot"` (PNG `1920x1080`) ou `"clip"` (MP4 `1920x1080` 30 fps). |
| `durationSec` | `number` | Requis pour `clip` (ex. `3.5`). |
| `steps` | `array` | Liste d'actions executees avant la capture. |
| `recordAnimation` | `object` | Optionnel pour `clip` : `{ "type": "scroll", "selector": "#app-scroll-root", "from": 0, "to": 520 }`. |

#### Actions supportees dans `steps`

- `{ "action": "click", "selector": "#id-ou-selecteur", "optional": true }` : clique sur l'element s'il existe.
- `{ "action": "wait", "ms": 800 }` : attend un delai fixe (ou `{ "action": "wait", "selector": ".classe", "timeoutMs": 5000 }` pour attendre un selecteur).
- `{ "action": "evaluate", "script": "(() => { ... })()" }` : execute un script JS lecture seule dans la page.
- `{ "action": "setTheme", "theme": "dark" | "light" }` : bascule le theme SoundStash (`data-theme`).
- `{ "action": "scroll", "selector": "#app-scroll-root", "top": 0 }` : defile un conteneur.
- `{ "action": "openModal", "target": "workshop" | "settings" | "remote" | "ambient" | "close" }` : ouvre ou ferme un grand panneau de SoundStash.
- `{ "action": "selectTab", "tab": "tab-search" | "tab-download" | "tab-cd-rip" | "tab-editor" | "tab-export" | "subtab-remote" | ... }` : active un onglet de l'Atelier ou des Parametres.

### Section `scenes`

| Champ | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` | Identifiant de la scene. |
| `enabled` | `boolean` | Mettre `false` pour masquer la scene sans la supprimer. |
| `template` | `string` | Gabarit de mise en page (voir liste ci-dessous). |
| `durationSec` | `number` | Duree en secondes (ignore si `beats` est defini et > 0). |
| `beats` | `number` | Optionnel : duree calculee automatiquement via `beats * (60 / meta.bpm)`. |
| `transition` | `string` | `"cut"`, `"glitch"`, `"slide"` ou `"zoom"` (sinon `meta.defaultTransition`). |
| `kicker` | `string` | Sur-titre court en majuscules. |
| `title` | `string` | Titre principal de la scene. |
| `subtitle` | `string` | Sous-titre explicatif. |
| `badges` | `string[]` | Tableau de pastilles courtes (2 a 4 mots chacune). |
| `media` | `string[]` | IDs de captures (ex. `"rip_cd"`) ou chemins relatifs (ex. `"assets/custom/demo.png"`). |
| `mediaLabels` | `string[]` | Recommande : libelles lisibles affiches au-dessus des captures (`split-cards`, `dual-showcase`) pour ne jamais exposer d'ID technique avec underscore. |
| `accentColor` | `string` | Optionnel : couleur hexadecimale d'accent specifique a la scene (ex. `"#05d9e8"`). |

---

## 2 bis. Regles permanentes de qualite editoriale et visuelle

1. **Francais accentue obligatoire** : toujours rediger les titres, sous-titres, kickers, badges et `mediaLabels` de `storyboard.json` en francais accentue propre (`é`, `è`, `ê`, `à`, `ç`, `É`, `È`).
2. **`mediaLabels` explicites** : toujours renseigner `mediaLabels` sur les scenes multi-vues (`split-cards`, `dual-showcase`) afin de ne jamais exposer d'ID technique brut avec underscore (`editor_multidisc`, `album_lyrics`, etc.) a l'ecran.
3. **Zero ecran vide en capture** : pour les ecrans de recherche (`workshop_search`), pre-remplir automatiquement une requete (ex. `"Daft Punk"`) et attendre l'affichage des resultats avant la capture ; pour les ecrans dependant d'un etat materiel (ex. `rip_cd` avec un vrai CD insere), signaler a l'utilisateur qu'il peut deposer une capture personnalisee dans `promo_studio/assets/custom/<id>.(png|jpg|mp4)` (toujours prioritaire sur `assets/captured/`).

---

## 3. Themes et gabarits disponibles

### Themes (`meta.theme`)

- `outrun` : grille perspective neon, soleil synthwave retro, particules lumineuses, magenta et cyan.
- `minimal-dark` : studio sombre carbone, lumieres architecturales douces, typographie epuree.
- `retro-crt` : ambiance moniteur CRT phosphore vert/ambre, lignes de balayage et oscilloscope.
- `clean-light` : studio clair editorial, halo pastel, contraste fort et ombres douces.

### Gabarits de scenes (`scene.template`)

1. `intro-hero` : ouverture typographique geante, embleme SoundStash anime, badges de version.
2. `laptop-3d` : maquette ordinateur portable 3D CSS contenant le media principal (clip ou image nette) + bloc editorial.
3. `zoom-feature` : mise en avant cadree avec leger zoom deterministe, titre impactant et pastilles cles.
4. `split-cards` : deux cartes d'ecran cote a cote (`media[0]` et `media[1]`) avec titre et sous-titre.
5. `fullscreen-split` : vue plein ecran immersive avec volet diagonal dynamique comparant deux etats (ex. sombre vs clair) ou clip anime.
6. `dual-showcase` : ecran desktop principal (`media[0]`) associe a une vue compagnon/mobile (`media[1]`).
7. `outro-thumbnail` : composition finale facon miniature YouTube dynamique avec mosaique d'ecrans et appel a l'action.

---

## 4. Adapter a une future version (ex. `v8.4.3`)

1. Copier `promo_studio/storyboard.json` vers `promo_studio/storyboards/v8.4.3.json`.
2. Mettre a jour `meta.version`, les textes (`title`, `subtitle`, `badges`) et ajouter/modifier les `captures` si un nouvel onglet ou ecran apparait.
3. Pour remplacer une capture automatique par un visuel prepare manuellement, deposer le fichier dans :
   - `promo_studio/assets/custom/<id>.mp4` (prioritaire), ou
   - `promo_studio/assets/custom/<id>.png` / `.jpg`.
   `assets/custom/` prend toujours le pas sur `assets/captured/` et n'est jamais ecrase.
4. Previsualiser et ajuster en direct :

```powershell
.\promo_studio\run_promo.ps1 -Mode preview -Storyboard promo_studio/storyboards/v8.4.3.json
```

5. Exporter le JSON ajuste depuis le bouton **Telecharger storyboard.json** du studio, puis compiler la video :

```powershell
# Rendu rapide 720p 30 fps
.\promo_studio\run_promo.ps1 -Mode draft -Storyboard promo_studio/storyboards/v8.4.3.json

# Rendu final 1080p 60 fps avec piste audio personnalisee
.\promo_studio\run_promo.ps1 -Mode final -Storyboard promo_studio/storyboards/v8.4.3.json -Audio promo_studio/music.mp3 -Bpm 122

# Sauter la phase de capture (reutilise les assets existants)
.\promo_studio\run_promo.ps1 -Mode draft -SkipCapture -Duration 6
```
