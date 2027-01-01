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

## Working Beside Other Agents

Several sessions often work in one repo at once. Assume so unless told otherwise.

- **Change code in a worktree, not the main checkout**, for anything beyond a
  small fix the user is watching: a branch of its own under `.worktrees/<name>`.
  Set it up the way the project's CLAUDE.md says (dependencies, links).
- **Before merging into the base branch, merge the base into yours** and run
  the project's check on the result. Other work has landed since you branched.
- **When a branch is merged, remove it and its worktree** without being asked.
  Never remove one you did not create: another session may be in it.
- **Run the tests your change could break, not every test**, while working on
  one ticket, when the project has a command for that. Every test runs once
  per batch, before the push.
- **Report what was not checked.** When handing work back, to a lead agent or
  the user, use the report in `~/.claude/tk.md` (DONE, SEEN, NOT CHECKED,
  DIFFERS, SHARED). "Tests pass" says nothing about what nobody ran or looked at.
- **Before a batch is pushed, it gets one check its authors did not make**:
  `/code-review` on the whole change, and a run of the product where it can be
  run. A second agent rereading each small diff is not that check.

## Issue Tracking (Tickets)

Repos with a `.tickets/` directory track work in tk; read `~/.claude/tk.md`
before using it. It holds the ticket format, which says what each ticket owns
and builds on so that tickets can be built in parallel, and `tk lanes` shows
which can run side by side. `/orchestrate` runs a batch that way.

## Living Document

CLAUDE.md is the source of truth for project conventions. When writing code:

1. Follow the patterns documented in CLAUDE.md
2. If you notice a recurring pattern not yet listed, point it out to the user
3. On user confirmation, add the pattern to `CLAUDE.local.md` (project-specific conventions that evolve during development)
4. Keep entries concise: every line should prevent a future inconsistency
