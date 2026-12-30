---
name: promo-video
description: >-
  Workflow et standards de qualite pour produire, adapter et compiler les videos
  promotionnelles de SoundStash dans promo_studio/ (captures lecture seule,
  storyboard declaratif, mode preview interactif et rendu MP4 1080p 60 fps).
---

# Skill Promo Video (SoundStash)

Ce skill encadre la creation et la mise a jour des videos promotionnelles de SoundStash dans `promo_studio/`.

## Regles imperatives

1. **Isolation totale** : ne jamais modifier le code applicatif de SoundStash (`backend/`, `frontend/`, `scripts/`, `package.json`, `main.js`). Tout se passe dans `promo_studio/`.
2. **Lecture seule sur la bibliotheque utilisateur** : ne jamais modifier, tagger, deplacer, supprimer ou ripper de vrais fichiers musicaux.
3. **Zero emoji** dans les scripts, storyboards et textes de rendu ; **zero commit/push**.

## Regles permanentes de qualite editoriale et visuelle

1. **Francais accentue propre** : toujours rediger tous les textes visibles du storyboard (`title`, `subtitle`, `kicker`, `badges`, `mediaLabels`) et les libelles par defaut en francais correctement accentue (`é`, `è`, `ê`, `à`, `ç`, `É`, `È`).
2. **Jamais d'ID technique a l'ecran** : toujours renseigner `mediaLabels` sur chaque scene multi-vues (`split-cards`, `dual-showcase`) afin de ne jamais afficher d'identifiant brut avec underscore (ex. `EDITOR_MULTIDISC`, `ALBUM_LYRICS`).
3. **Zero ecran vide en capture** :
   - Sur les vues de recherche (`workshop_search`), pre-remplir une requete (ex. `"Daft Punk"`) et attendre le rendu des resultats avant de capturer (avec repli propre hors ligne).
   - Pour les vues dependant d'un etat materiel (ex. `rip_cd` avec un vrai CD audio insere), rappeler a l'utilisateur qu'il peut deposer ses visuels dans `promo_studio/assets/custom/<id>.(png|jpg|mp4)`, qui restent toujours prioritaires sur `assets/captured/` et ne sont jamais ecrases.

## Commandes cles

```powershell
# Studio Interactif (preview temps reel + edition live + export storyboard.json)
.\promo_studio\run_promo.ps1 -Mode preview

# Capture automatique + rendu brouillon rapide (720p 30 fps)
.\promo_studio\run_promo.ps1 -Mode draft

# Capture automatique + rendu final haute qualite (1080p 60 fps, +faststart)
.\promo_studio\run_promo.ps1 -Mode final -Audio "<chemin_audio>" -Bpm 122 -Out "<chemin_sortie.mp4>"
```
