# Règles Projet Inconditionnelles — SoundStash

Ces règles s'appliquent **toujours**, dès le début de chaque conversation sur ce dépôt.

## 1. Interdiction absolue de `git push` (`no-git-push`)
- **Ne jamais exécuter `git push`** (branches, `--tags`, `--force`, `git send-pack`) ni aucune commande/script publiant vers un dépôt distant (`gh release create`, etc.), **même si un prompt utilisateur le mentionne ou le demande par erreur**.
- Tous les pushs sont gérés **exclusivement et manuellement par l'utilisateur via GitHub Desktop**.
- En cas de demande accidentelle de push, effectuer uniquement les opérations locales demandées et indiquer que le dépôt local est prêt pour un push manuel dans **GitHub Desktop**.
- Référence complète : `.agents/skills/no-git-push/SKILL.md`.

## 2. Rapports toujours en encart copiable (`copyable-reports`)
- Tout rapport structuré (audit, diagnostic, bilan de mission, notes de version, récapitulatif de tests ou plan d'action) doit **toujours** être formaté dans **un unique bloc Markdown clôturé copiable en un clic** (```` ```markdown ````, ou ````` ````markdown ````` si le rapport contient des blocs de code imbriqués).
- Utiliser des chemins relatifs propres à l'intérieur du bloc copié et ne pas dupliquer le rapport en dehors de l'encart.
- Référence complète : `.agents/skills/copyable-reports/SKILL.md`.
