# Development Rules

Global rules for machines set up for software development, linked to
`~/.claude/rules/dev.md` by this repo's `install.sh` with the `dev` toolkit. The
base rules every machine gets are the global `~/.claude/CLAUDE.md`, which lives
in the private dotfiles repo.

## Testing

- **Never hit real external APIs in tests.** Always mock AI clients, payment providers,
  email services, and any other third-party API. Tests that make real network calls are
  fragile, slow, and can cause side effects.
- **Run the full test suite after editing tests**, not just the file you changed. Cross-test
  contamination (shared state, fixture ordering, monkey-patching) only shows up at the suite level.

## CI and Deploy Watchers

- **Give `gh run list --commit` the full SHA** (`git rev-parse HEAD`). A short
  SHA matches nothing and returns an empty list with no error, so a watcher
  polling it never finishes.

## Issue Tracking (Tickets)

Repos with a `.tickets/` directory track work in tk; read `~/.claude/tk.md`
before using it.

## Living Document

CLAUDE.md is the source of truth for project conventions. When writing code:

1. Follow the patterns documented in CLAUDE.md
2. If you notice a recurring pattern not yet listed, point it out to the user
3. On user confirmation, add the pattern to `CLAUDE.local.md` (project-specific conventions that evolve during development)
4. Keep entries concise: every line should prevent a future inconsistency
