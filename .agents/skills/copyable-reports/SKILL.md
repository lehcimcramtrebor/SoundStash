---
name: copyable-reports
description: >-
  Always format reports, audits, mission recaps, changelogs, and test summaries
  for the SoundStash project inside a single copyable fenced Markdown code block
  so the user can copy them in one click. Activate systematically whenever
  producing any structured report or end-of-task summary in this repository.
---

# Copyable Reports (SoundStash)

Whenever you present a structured report in this project — including audit
reports, end-of-mission summaries, diagnostic findings, release notes, or test
validation recaps — format the entire report inside a **single fenced Markdown
code block** so the chat interface provides a one-click **Copy** button.

## Formatting Rules

1. **Wrap the full report in a fenced `markdown` block**:
   - Use ```` ```markdown ```` by default.
   - If the report itself contains fenced code snippets (triple backticks),
     wrap the outer report block with **four backticks** (````` ````markdown `````)
     so nested code blocks render cleanly without breaking the outer copyable
     container.
2. **Keep the copied content self-contained and clean**:
   - Use clear Markdown headings (`##`, `###`), bullet lists, and tables.
   - Prefer clean relative repository paths (e.g., `backend/remote_control.py`,
     `frontend/js/extras/settings.js`) inside the copyable block rather than
     machine-specific `file:///C:/...` URIs so the pasted report stays readable
     anywhere (GitHub, notes, changelog, PRs).
   - Keep prose concise and factual; avoid filler text inside the block.
3. **Outside the block**:
   - Keep any text outside the copyable block to at most a short 1-line
     introduction or follow-up question (do not duplicate the report outside
     the block).
4. **When to apply**:
   - **Always apply** for: audits, bug/root-cause analyses, implementation
     summaries, test & validation reports, release/version bump recaps, and
     action plans.
   - **Skip** for: short 1–2 sentence replies, simple factual answers, or
     quick clarifying questions.

## Recommended Report Template

````markdown
## Rapport — <Titre concis>

### Résumé
- <Point clé 1>
- <Point clé 2>

### Fichiers concernés
- `chemin/vers/fichier.ext` — <rôle / modification>

### Vérifications & Tests
- `<commande>` : PASS (<résultat>)

### Suite / Questions ouvertes
- <Action en attente ou validation demandée>
````
