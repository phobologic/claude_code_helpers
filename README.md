# Claude Code Dotfiles

Personal Claude Code dotfiles — global skills, a ticket format built for parallel
agents, code review filed as tickets, language plugins, tool rules, and working style rules for `~/.claude/`.

## What's Here

| Directory / File | Purpose |
|-----------------|---------|
| `skills/` | Global skills: `/spec`, `/orchestrate`, `/review`, `/design-sprint`, `/playwright-explore`, `/epic-tree`, `/ticket-triage`, `/setup-python-project`, `/setup-js-project`, `/setup-go-project`, `/use-railway`, `/use-sqlalchemy`, `/load-shared-rule`, `/pdf-read` |
| `agents/` | Sub-agents for `/design-sprint` (design-designer, design-evaluator) |
| `languages/` | Per-language Claude Code plugins (Go, Python, JS/SvelteKit) — auto-formatting hooks + coding rules |
| `plugins/` | General-purpose Claude Code plugins — workflow automation and tool integrations |
| `mods/` | Claude Code mods (`ticket-panes`, `worktree-snapshots`, `project-nudge`, `clockwork-owl`): hooks modules that change Claude Code's own interface or behaviour, installed from their own marketplace by `install.sh`. See [`mods/README.md`](mods/README.md) |
| `optional_rules/` | Shared opt-in rules, wired into a project with `/load-shared-rule` |
| `tools/` | Per-tool rule files (Railway, SQLAlchemy) — loaded via `.claude/rules/` symlinks |
| `bin/` | Utility scripts: tk plugins (`tk-lanes`, `tk-show-multi`, `tk-epic-status`, `tk-triage`, `tk-set`, `tk-backlog`) and `git-auto-commit.sh` |
| `tests/` | Dependency-free tests for `bin/tk-lanes` (on throwaway ticket folders) and `bin/pdf-read` (on small PDFs the test writes; needs poppler and swift) |
| `CLAUDE.dev.md` | Global rules for development machines (testing, working beside other agents, tk, living document), loaded as `~/.claude/rules/dev.md` |
| `install.sh` | Links the chosen toolkit (`base` or `dev`) into `~/.claude/` and `~/.local/bin/`, and registers the mods |
| `Makefile` | `make install`, `make update`, `make test` |

## Installation

Install the private dotfiles repo first: it writes `~/.config/machine.env`, which
says what the machine is, and owns `~/.claude/settings.json`. Then:

```bash
git clone https://github.com/you/claude_code ~/git/claude_code
cd ~/git/claude_code
make install                # toolkit from CLAUDE_TOOLKIT in ~/.config/machine.env
make install TOOLKIT=base   # or choose it for this run
```

Later, `make update` pulls (only on a clean tree) and installs again. Run
`make install` after adding or removing a skill, `bin/` script or rules file: each
is its own link, so a new one isn't visible until then.

`install.sh` stops with "install the private dotfiles repo first" when
`machine.env` is missing. The toolkit comes from `--toolkit`, then the
`CLAUDE_TOOLKIT` environment variable, then `machine.env`. Every run converges: a
link the toolkit doesn't want is removed if it points into this repo, so switching
from `dev` to `base` (or deleting a skill) cleans up. Real files and links pointing
elsewhere are left alone.

**`base`** (any machine):
- `~/.claude/skills/herdr` → `skills/herdr`
- the `claude-mods` marketplace, and `worktree-snapshots` and `project-nudge`
  installed at user scope (skipped when already installed)

**`dev`** (machines used for software development) adds:
- `~/.claude/rules/dev.md` → `CLAUDE.dev.md` *(loads in every session)*
- `~/.claude/tk.md` → `tk.md`
- `~/.claude/skills/<name>` → `skills/<name>`, one link per skill
  (`~/.claude/skills` is a real directory, so Claude Code's synced account skills
  under `skills/synced` stay out of the repo)
- `~/.claude/agents/` → `agents/`
- `~/.claude/optional_rules/` → `optional_rules/` *(opt-in rules for `/load-shared-rule`)*
- `~/.claude/rules/go.md` → `languages/go/rules/CLAUDE.md` *(path-scoped to `*.go` files)*
- `~/.claude/rules/python.md` → `languages/python/rules/CLAUDE.md` *(path-scoped to `*.py` files)*
- `~/.claude/rules/js.md` → `languages/js/rules/CLAUDE.md` *(path-scoped to `*.ts`/`*.svelte` files)*
- `~/.local/bin/tk-show-multi` → `bin/tk-show-multi` *(tk plugin)*
- `~/.local/bin/tk-epic-status` → `bin/tk-epic-status` *(tk plugin)*
- `~/.local/bin/tk-triage` → `bin/tk-triage` *(tk plugin)*
- `~/.local/bin/tk-set` → `bin/tk-set` *(tk plugin)*
- `~/.local/bin/tk-backlog` → `bin/tk-backlog` *(tk plugin: the repo's standing backlog epic, and duplicate search)*
- every other `bin/` script into `~/.local/bin/` the same way
- the `ticket-panes` mod at user scope (a switch to `base` uninstalls it)
- `.tickets/` in `~/.config/git/ignore`, so ticket files are never accidentally
  committed (a switch to `base` leaves the line)

A repo that shouldn't get the dev rules can drop them in its own
`.claude/settings.json` with `"claudeMdExcludes": ["**/.claude/rules/dev.md"]`.

**Settings are not here.** `~/.claude/settings.json` is an ordinary file that Claude
Code owns and edits in place (plugin installs, `/config`). The private dotfiles repo
tracks the pieces you choose (a base file, a home or work overlay, and a `dev`
overlay with the plugins this toolkit's `dev` profile needs) and merges them into
that file with a sync script, keeping what Claude Code added. Settings can't be in a
public repo: they hold private context such as auto mode's description of private
repos. The same repo holds the global `~/.claude/CLAUDE.md` (working-style rules for
any use of Claude Code) and the hook scripts the settings turn on.

## Skills

Skills are invoked with `/skill-name` in Claude Code. After `make install` with the
`dev` toolkit the following are available globally:

| Skill | Description |
|-------|-------------|
| `/spec [idea]` | Turn a rough idea into a `tk` epic of tickets cut to be built in parallel. Reads the code and design docs first, asks each product decision one at a time with a recommendation, and writes tickets in the format in `tk.md` |
| `/orchestrate <epic-id> \| <id> [id ...]` | Build tickets in parallel: one agent per ticket in its own worktree (Herdr panes where available, else subagents), with the session as lead. It picks what can run side by side with `tk lanes`, checks and merges each ticket into a batch branch, then runs the full suite and `/code-review high` once on the whole batch before merging it into the branch you started on. Never pushes |
| `/review [level] [target]` | Claude Code's `/code-review`, with every finding filed as a `tk` ticket for `/orchestrate` |
| `/design-sprint [--scan] [-- guidance]` | Multi-agent GAN-style design sprint producing a frontend spec |
| `/playwright-explore <url> [scenario:<name>] [roles:…] [time:…] [-- scenario]` | Spawn simulated users to explore a running app and file `tk` tickets |
| `/epic-tree [--all] [epic-id ...]` | Show a tree of epics with open/closed ticket counts per level |
| `/setup-python-project [name]` | Scaffold a new Python project with uv, ruff, pytest, and GitHub Actions CI |
| `/setup-js-project [name]` | Scaffold a new SvelteKit project with Biome, Prettier, Vitest, and GitHub Actions CI |
| `/setup-go-project [name]` | Scaffold a new Go project with Makefile, golangci-lint, GitHub Actions CI, and two-layer git hooks |
| `/use-railway` | Symlink Railway CLI rules into the current project |
| `/use-sqlalchemy` | Symlink SQLAlchemy/Alembic rules into the current project |
| `/load-shared-rule <name>` | Wire a shared opt-in rule from `~/.claude/optional_rules/` into the current project's `.claude/rules/` |
| `/ticket-triage` | Filter, sort, and review open tickets — use instead of inline Python/jq |
| `/pdf-read <book> [section or term]` | Read sections of large, complex-layout PDF books (rulebooks, manuals) as clean Markdown, cached for reuse. `bin/pdf-read` indexes the book once (outline, page labels, search text), and the skill pairs pdftotext with page renders to fix sidebars and column order. Book aliases and watermark patterns come from a wrapper's config file. macOS (PDFKit) plus poppler |

## Common Workflows

The skills are designed to compose. Four loops account for the bulk of real-world
usage:

**Feature kickoff** — turn an idea into running code:

```
/spec "your idea"  →  /orchestrate <epic-id>  →  git push
```

**Backlog grooming** — work down the open ticket list:

```
/epic-tree  →  /ticket-triage  →  /orchestrate <ids…>
```

**Post-review cleanup** — act on review findings:

```
/review  →  /orchestrate <review-epic-id>
```

**Build + validate + fix** — after a feature lands, poke it with simulated users:

```
/orchestrate  →  /playwright-explore  →  /ticket-triage  →  /orchestrate
```

## Tickets Built for Parallel Agents

There is no ticket engine here. An earlier one (a workflow script with separate
implementer, verifier and reviewer agents per ticket) was retired once a lead
session handing tickets to agents did the same job with far less machinery; it is
at the `run-tickets-final` tag. What is left is the part that makes parallel work
go well: how a ticket is written.

The format is in [`tk.md`](tk.md). Each ticket says:

- **Owns / Touches**: the files it creates or reworks, and the shared files it only
  adds a line to. Two tickets that own the same file never run at once; any number
  may touch one.
- **Produces / Consumes**: the contracts between tickets. A dependency exists only
  where one ticket consumes what another produces.
- **Acceptance criteria**, a **Check** (the command to run and what to look at in
  the running product), and what is **out of scope**.

`tk lanes [epic]` reads those lines and prints which open tickets can run side by
side now, which are held behind another on a file, which wait on a dependency,
which need the owner (`decision`, `needs-human`), and which lack the format.

```
/spec "your idea"
   ├─ Reads the code and design docs
   ├─ Asks each product decision, one at a time, with a recommendation
   ├─ Cuts the work: a seam ticket first, then slices that own separate files
   ├─ Has a fresh subagent attack the plan, then asks for your sign-off
   └─ Creates one tk epic and its tickets; deps only from Produces / Consumes
         │
/orchestrate <epic-id>
   ├─ tk lanes: picks what runs side by side; asks you the open decisions
   ├─ One agent per ticket, each in its own worktree and branch
   ├─ Each agent reports DONE / SEEN / NOT CHECKED / DIFFERS / SHARED
   ├─ The lead reads each diff, merges one ticket at a time, starts what that unblocked
   └─ Once per batch: the full suite, /code-review on the whole change, a run of
      the product. Then a report of what is merged and what nobody checked
```

The rules every dev session follows around this (work in a worktree, merge the
base in first, remove finished branches, say what was not checked) are in
`CLAUDE.dev.md`.

## Review Skills

### `/review` — /code-review, Filed as Tickets

Runs Claude Code's built-in `/code-review`, then files each finding as a `tk`
ticket under a new review epic, ready for `/orchestrate`. It takes the same level
and target as `/code-review`:

```bash
/review                          # current branch's diff plus uncommitted changes, at high
/review xhigh                    # the same, at extra-high effort
/review high feature/login       # a branch
/review 42                       # a PR
/review xhigh src/auth.py src/db # specific paths
```

Filing:

- Findings that one fix would cover become one ticket listing every location.
- Each ticket gets a priority (0-3) judged from the reported failure scenario,
  and acceptance criteria, so the fix can be checked.
- A finding an open ticket already covers becomes a note on that ticket
  (`tk backlog find` first).
- Pre-existing medium and low findings in a diff review go to the repo's backlog
  epic, so the review epic holds only what the change should fix.
- A finding whose right fix is the owner's choice is tagged `decision`, and
  `/orchestrate` asks about it before any agent works on it.

`/review` doesn't take `ultra`, `--fix` or `--comment`; run `/code-review` for
those. It replaced `/multi-review` (four specialist reviewer agents), which found
about a third as many of the most serious bugs on the same code for about four
times the tokens.

## Third-Party Tool: tk

[tk](https://github.com/dleemiller/tk) is the issue tracker this config is built around.
Tickets are markdown files stored in `.tickets/` (local-only, gitignored).

### tk Plugins

`install.sh` installs these tk plugins into `~/.local/bin/`:

**`tk lanes [epic-id ...] [--json]`**: which open tickets can run side by side now,
from the Owns and Touches lines of the ticket format: ready tickets that collide on
no file, tickets held behind another on a file, tickets waiting on a dependency,
tickets that need the owner, and tickets that lack the format.

**`tk show-multi <id> [id2 ...]`** — show multiple tickets at once, separated by `---`.
Handy for loading several tickets' context in one call.

**`tk epic-status`** — overview of all open epics with their child tickets grouped by
priority. Also shows unclaimed tickets not belonging to any epic.

**`tk triage [flags]`** — filter and sort tickets for review with multi-key sorting and
confidence extraction. Handles all the cases where you'd otherwise reach for inline
Python or jq:

```bash
tk triage --priority 2 --sort type,created --limit 10   # P2 tickets, bugs first, oldest first
tk triage --type bug --sort confidence                  # bugs ranked by extracted confidence
tk triage --epic pbp-rods --sort priority,created       # all tickets in an epic
tk triage --json --full                                 # structured JSON with full body
```

Confidence is extracted from ticket bodies automatically, handling all formats seen in
practice: `95%`, `0.95`, `85/100`, `high`. The `--sort confidence` flag puts
highest-confidence tickets first, unrated tickets last.

**`tk set <id> [flags]`** — update one or more attributes on a ticket in place.
Avoids the need for `tk edit` (which blocks agents) or manual `sed` on ticket files:

```bash
tk set pbp-xxxx --priority 1
tk set pbp-xxxx --type bug --priority 0
tk set pbp-xxxx --tags ui,backend
tk set pbp-xxxx --parent pbp-rods
tk set pbp-xxxx --parent none        # clear parent
```

Supports: `--priority`, `--type`, `--status`, `--assignee`, `--parent`, `--tags`.
Multiple flags apply in one call. Partial ID matching works as with other tk commands.

## Design Sprint

`/design-sprint` runs a multi-agent GAN-style design process to produce a frontend
design specification. Three independent designer agents propose across three rounds
of increasing concreteness; a persistent evaluator scores each round and issues a
shared brief; the team lead synthesises the final spec.

```bash
/design-sprint                              # spec for current codebase
/design-sprint --scan                       # screenshot running app first (via playwright-cli)
/design-sprint --output docs/my-spec.md    # custom output path (default: docs/design-spec.md)
/design-sprint -- dark theme, brutalist     # free-form guidance passed to all designers
/design-sprint --scan -- mobile-first       # combine flags
```

### How it works

```
Round 1: three designers propose independently (high-level direction)
          ↓ evaluator scores, issues shared brief
Round 2: three designers refine (layout + component detail)
          ↓ evaluator scores, issues shared brief
Round 3: three designers detail (spacing, type, color, states)
          ↓ evaluator synthesises → team lead writes final spec
```

Scoring weights: Design Quality 35% · Originality 30% · Functionality 25% · Craft 10%

Output is a markdown spec at `docs/design-spec.md` (or `--output` path) ready to hand
to `/spec`, which turns it into tickets for `/orchestrate`.

## Playwright Explore

`/playwright-explore` spawns a team of Playwright-driven agents to explore a running
web app as simulated users. Execution runs in **waves**: each wave, the team lead
hands out focused assignments, collects findings, and then **recycles** the agents
before the next wave — this prevents context exhaustion on long runs.

```bash
/playwright-explore http://localhost:3000
/playwright-explore http://localhost:3000 -- focus on the checkout flow
/playwright-explore http://localhost:3000 roles:host,player1,player2
/playwright-explore http://localhost:3000 time:30m
/playwright-explore http://localhost:3000 scenario:checkout-flow
```

**Two modes:**

- **Ad-hoc** (default) — routes are discovered from the source code, and agents
  improvise based on the guidance you pass after `--`.
- **Catalog** (`scenario:<name>`) — loads a predefined scenario from
  `docs/test-scenarios.md` in the target repo. Useful for reproducible runs and
  scenarios that need specific setup/teardown.

**Roles** control what each agent is trying to do. The first role is always the
session initiator (sets up state, shares join links); the rest are joiners.
Default roles: `participant-1, participant-2, participant-3`.

**`time:`** bounds the full run (e.g. `time:30m`, `time:2h`). Without it the team
lead decides when to stop based on diminishing returns.

Findings are deduplicated and filed as `tk` tickets with reproduction steps.
Browser snapshots land in `.playwright-cli/snapshots/`. Run after major feature
work or before a release to catch UX issues and broken flows.

## Project Scaffolding

`/setup-python-project` and `/setup-js-project` scaffold new projects with
opinionated defaults. Run in an empty directory or pass a project name.

```bash
/setup-python-project              # uses current directory name
/setup-python-project my-api       # creates my-api/ with full scaffold
/setup-js-project my-app           # SvelteKit scaffold
```

- **Python**: `uv` for package management, `ruff` for lint + format, `pytest`
  for testing, pre-commit hooks, and a GitHub Actions CI workflow.
- **JS**: SvelteKit with TypeScript strict mode, Biome for JS/TS lint + format,
  Prettier for Svelte files, Vitest for testing, pre-commit hooks, and CI.

Both skills finish with an initial commit so the scaffold is ready to push.

## Language Plugins

Language plugins provide **auto-formatting hooks** (goimports for Go, ruff for
Python, Biome + Prettier for JS/TS/Svelte). Python and JS also run complexity
checks on changed files (radon for Python, Biome's complexity lint for JS).
Coding convention rules are installed globally by `make install` with the `dev` toolkit, no extra step.

To activate formatting hooks in a specific project:

**Step 1 — add the marketplace once per machine:**
```
/plugin marketplace add ~/git/claude_code/languages
```

**Step 2 — install in your project:**
```
/plugin install claude-go@claude-languages
/plugin install claude-python@claude-languages
/plugin install claude-js@claude-languages
```

See [`languages/README.md`](languages/README.md) for plugin structure details.

## General Plugins

General-purpose workflow plugins live in `plugins/`. Each is installed per-project from the `phobos-plugins` marketplace.

**Step 1 — add the marketplace once per machine:**
```
/plugin marketplace add ~/git/claude_code/plugins
```

**Step 2 — install in your project:**
```
/plugin install claude-worktree@phobos-plugins
```

### `claude-worktree`

Improves git worktree behavior by replacing Claude Code's default worktree creation with one that supports two config files:

- **`.worktreelinks`** — paths that are **symlinked** into each worktree (shared state: changes anywhere are visible everywhere). Use for `.tickets/`, shared config.
- **`.worktreeinclude`** — paths that are **copied** into each worktree (independent per-worktree snapshot). Use for `.env`, per-worktree overrides.

Both files are newline-delimited lists of repo-relative paths. Lines starting with `#` are treated as comments. Trailing slashes are stripped automatically.

```
# .worktreelinks — shared across all worktrees
.tickets/
.claude/rules/

# .worktreeinclude — per-worktree copies
.env
.claude/settings.local.json
```

**First-time setup:** on the first message after installing the plugin in a repo that has `.worktreeinclude` but no `.worktreelinks`, Claude will walk you through migrating entries to the right file. Once `.worktreelinks` exists (even empty) the prompt won't appear again.

**Agent team workaround (currently inert):** Claude Code's `isolation: "worktree"`
parameter was [silently ignored](https://github.com/anthropics/claude-code/issues/33045)
for team agents. The plugin includes a `PreToolUse` hook (`agent-worktree-guard.sh`)
that pre-created the worktree at `.worktrees/<agent-name>` before the agent spawned.
The hook gates on the `Agent` call carrying **both** `isolation: "worktree"` and a
non-empty `team_name`. Since `team_name` was removed from the tool, that gate never
matches and the hook is a no-op on every spawn. `/orchestrate` does not depend on it:
the lead creates every worktree explicitly with `worktree-init`. The hook needs a new trigger condition (or removal) before it does anything again.

**Safety net:** the `SessionStart` hook retroactively symlinks `.worktreelinks` entries in worktrees created before the plugin was installed.

**`.gitignore` note:** git's trailing-slash patterns (e.g. `.tickets/`) match real directories but not symlinks. For any directory entry in `.worktreelinks`, add both forms to `.gitignore`:

```
.tickets/   # matches the real directory in the main repo
.tickets    # matches the symlink in worktrees
```

The plugin warns automatically when it detects a missing bare entry.

See [`plugins/README.md`](plugins/README.md) for plugin structure details.

## Tool Rules

CLI reference and conventions for deployment and database tooling. Rules are loaded
per-project via `.claude/rules/` symlinks. Use the global skills to set them up:

```
/use-railway      # Railway CLI conventions (run in your project)
/use-sqlalchemy   # SQLAlchemy async + Alembic conventions (run in your project)
```

Claude will create the symlink automatically. See [`tools/README.md`](tools/README.md) for details.

## Resources

- [Claude Code Documentation](https://docs.anthropic.com/en/docs/claude-code)
- [Claude Code GitHub Repository](https://github.com/anthropics/claude-code)
