# AGENTS.md

## Commit workflow

After modifying or adding files, before ending the turn:

1. Propose a commit message for the change, following Conventional Commits
   (`feat:`, `fix:`, `docs:`, `chore:`, ...).
2. Ask the user whether they agree with the message. If not, revise and ask again.
3. Ask the user whether they want to commit. Run `git commit` only after an explicit yes.
