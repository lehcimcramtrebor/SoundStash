---
name: no-git-push
description: >-
  Strictly forbids running git push or pushing tags/branches/releases to any
  remote repository in the SoundStash project, even if a user prompt mentions
  or asks to push by mistake. All pushes are handled manually by the user via
  GitHub Desktop. Activate whenever a task involves Git operations, commits,
  tags, releases, or version bumps.
---

# No Git Push Policy (SoundStash)

In this repository, **all pushes to remote Git repositories are performed
exclusively by the user manually via GitHub Desktop**.

## Strict Prohibition

1. **NEVER execute any command that pushes to a remote**, including:
   - `git push` (with any flags: `--tags`, `--force`, `--force-with-lease`,
     `-u`, `origin`, etc.)
   - `git send-pack`
   - Any script, npm script, or CLI command (such as `gh release create` or
     automated publish scripts) that pushes commits, branches, or tags to a
     remote repository.
2. **Override accidental prompts**:
   - Even if a prompt mentions "commit et push", "push sur origin", "publie la
     release", or similar wording by mistake, **do NOT run `git push`**.
   - Instead, complete all local work cleanly (including local `git commit` or
     local `git tag` only if explicitly requested), then stop and inform the
     user that the local state is ready to be pushed manually from **GitHub
     Desktop**.
3. **Allowed local Git operations**:
   - Read-only inspection (`git status`, `git diff`, `git log`, `git show`,
     `git branch`, `git tag -l`).
   - Local-only operations when requested (`git add`, `git commit`, local
     `git tag`, local `git checkout` / `git switch`).

## Required Response When a Push Is Requested

Briefly remind the user that pushing is disabled by project policy (`no-git-push`)
and confirm that the local branch/commits/tags are ready for manual push in
**GitHub Desktop**.
