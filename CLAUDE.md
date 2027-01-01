# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Purpose

This repository is the Claude Code toolkit layered on top of `~/.claude/`:
global skills, sub-agents, the tk ticket format and its helpers, mods, language plugins for
auto-formatting, tool rules for deployment and database conventions, and the dev rules
(`CLAUDE.dev.md`, linked to `~/.claude/rules/dev.md`). `install.sh` installs one of two
toolkits: `base` (the herdr skill and the `worktree-snapshots` and `project-nudge` mods,
for any machine) or `dev` (everything, for machines used for software development).

The private dotfiles repo installs first on every machine. It writes
`~/.config/machine.env` (`CLAUDE_TOOLKIT=base|dev` is the line this repo reads), links
the global `~/.claude/CLAUDE.md` and the hook scripts, and owns `~/.claude/settings.json`:
that file is a real local file Claude Code edits, and the dotfiles repo merges its tracked
settings pieces into it with a sync script. A rule that applies to any use of Claude Code
goes in the dotfiles repo's global `CLAUDE.md`; one that only matters when writing
software goes in `CLAUDE.dev.md`. Keep each rule in exactly one of them. Settings must
stay in the dotfiles repo because this repo is public and the settings hold private
context (auto mode's description of private repos).

## Repository Structure

```
skills/         Global skills (spec, orchestrate, review, use-railway, …)
agents/         Sub-agents for design sprints
languages/      Per-language Claude Code plugins (go, python) — hooks + rules
mods/           Claude Code mods (ticket-panes, worktree-snapshots, project-nudge, clockwork-owl), installed from their own marketplace
plugins/        General-purpose plugins (claude-worktree), from the phobos-plugins marketplace
optional_rules/ Shared opt-in rules, symlinked into a project by /load-shared-rule
tools/          Per-tool rules files (railway, sqlalchemy) — loaded via .claude/rules/ symlinks
bin/            Utility scripts (tk plugins, worktree-init, pdf-read, etc.)
tests/          Tests for tk-lanes and pdf-read (plain python3)
README.md       User-facing overview and skill reference
tk.md           tk command reference and the ticket format, linked to ~/.claude/tk.md
CLAUDE.dev.md   Dev rules, symlinked to ~/.claude/rules/dev.md
install.sh      Links the base or dev toolkit and registers the mods; converging
Makefile        make install / make update / make test
```

## Installation

Install the private dotfiles repo first, then `make install` here. `make update` pulls
(clean tree only) and installs again. `install.sh` stops if `~/.config/machine.env` is
missing, and takes the toolkit from `--toolkit`, then `$CLAUDE_TOOLKIT`, then that file.

- **base:** `~/.claude/skills/herdr`; the `claude-mods` marketplace plus
  `worktree-snapshots` and `project-nudge` at user scope
- **dev:** also `~/.claude/skills/<name>` per skill, `~/.claude/{tk.md,agents,optional_rules}`,
  `bin/*` into `~/.local/bin/`, `~/.claude/rules/{dev,go,python,js}.md`, the
  `ticket-panes` mod, and `.tickets/` in the global git ignore

Every run converges: any symlink in those places that points into this repo and isn't
wanted by the toolkit is removed (dev to base, a deleted skill or script). Real files and
links elsewhere are never touched. `~/.claude/skills` is a real directory because Claude
Code writes claude.ai account skills into `~/.claude/skills/synced`; the first run after
the old whole-directory link moves that folder out of the repo.

### Deployed by `make install`

Changing any of these needs `make install` to take effect:
- adding or removing a skill or a `bin/` script (each is its own link)
- adding or removing a rules file (`CLAUDE.dev.md`, `languages/*/rules/CLAUDE.md`)
- the toolkit lists in `install.sh` (what each toolkit links, which mods it installs)

Edits inside an already linked file or directory show up without it, and so do new
agents (`agents/` is linked whole). `install.sh` also uninstalls mods this repo no
longer has (its `RETIRED_MODS` list).

To add language auto-formatting hooks to a project:
```
# Step 1 — add the marketplace once per machine:
/plugin marketplace add ~/git/claude_code/languages

# Step 2 — install in your project:
/plugin install claude-go@claude-languages
/plugin install claude-python@claude-languages
```

## Architecture

### Skills
- Skills are stored in the `skills/` directory, one subdirectory per skill with a `SKILL.md`
- Invoked with `/skill-name` or automatically by Claude when context matches the description
- Skills with `disable-model-invocation: true` are user-only (for side-effect workflows)
- See the [Claude Code skills docs](https://code.claude.com/docs/en/skills) for format details

### Sub-Agents
- Sub-agents are stored in the `agents/` directory, one file each
- They serve `/design-sprint` (design-designer, design-evaluator). `/spec` and `/orchestrate` brief general-purpose agents in their own text and have no agent files
- Code review has no agents of its own: `/review` runs Claude Code's built-in `/code-review`

### Language Plugins
- Each language in `languages/` is a Claude Code plugin
- Plugins provide PostToolUse hooks for auto-formatting (goimports, ruff, biome/prettier)
- Installed per-project with `/plugin install` — no `settings.json` editing required
- Rules (coding conventions) are loaded globally via `~/.claude/rules/` symlinks set up by `install.sh`
- Rules are path-scoped: Go rules only load for `*.go` files, Python rules for `*.py` files, JS rules for `*.ts`/`*.svelte` files
- See `languages/README.md` for details

### Mods
- `mods/` is a plugin marketplace (`claude-mods`) of mods: hooks modules that change Claude Code's own interface or behaviour
- `make install` registers the marketplace and installs the toolkit's mods at user scope (see Installation); by hand it is `claude plugin marketplace add ~/git/claude_code/mods` once, then `claude plugin install <mod>@claude-mods --scope user` (every session) or `--scope project`
- Installed mods are read from this folder, so an edit here takes effect with `/reload-plugins`
- A mod watches or guards tool calls through `classic.PreToolUse` (before the call; it can deny) and `classic.PostToolUse` / `classic.PostToolUseFailure` (after), never a `tool.call` or `tool.run` hook on a tool it doesn't own: such a hook, even one that only passes the call on, turns off moving that tool to the background and its live output in every session the mod is loaded in. A `tool.run` hook on the mod's own registered tool is fine
- `ticket-panes`: makes tk tickets clickable. A reply block that mentions tickets (a tk-id-shaped word with a `<tickets dir>/<word>.md`, ids only in fenced code not counted) gets a dim `tickets:` row of buttons, at most 8 then `+N more`. In a main session in Herdr's desktop app (`HC_TERMINAL_ID` set and the herdr-app window showing that terminal; the older herdr TUI is not supported) a button opens one side pane per session, split right with `herdr-app do pane.split` and narrowed to 30%, running a Claude agent for the ticket (its hc terminal labeled `ticket-panes.agent=tp-<id>`) that resumes the ticket's one recorded conversation (`/clear` there starts a new one); another ticket switches the pane while its agent is idle, and toasts `click again to switch anyway` while it works. The side session shows the ticket in a band above its prompt, gets its rules and the ticket in its system prompt (not where an organization manages Claude Code: `prompt.compose` and `session.compact` hooks don't run there for a plugin a person installs), hears of ticket changes as a note on the next message, and is guarded: Edit, Write and NotebookEdit only under `.tmp/`, and no commit-making git (`pull` included). The pane runs its program directly, so herdr-app closes it when that program exits. Outside Herdr, and from inside a side pane, a button opens a read-only ticket pane closed with Esc. Clicks need the fullscreen layout. Other plugins open tickets with `$.ticketPanes.open({ id })`. See `mods/README.md` for the limits and what each toast means
- `worktree-snapshots`: before each Bash command, `bin/snapshot.py` saves the session checkout's tracked and untracked (not ignored, at most 1 MB) files as a commit on `refs/snapshots/bash` (`bash-<name>` in a linked worktree), one reflog entry per snapshot with the command as its message, built in a temporary index so staging is untouched. Skips when the files match `HEAD` or the newest snapshot; snapshots aren't chained, and each new one expires entries older than 3 days, so git's gc reclaims them. Never asks or stops a command; the first failure in a session is a toast. `bin/snapctl.py` (`list`, `show`, `diff`, `cat`, `grep`, `restore`; entries by position or id; `grep` lists a match identical across entries once) and the mod's `snapshots` skill find and restore work: `restore` takes named paths only, never deletes, and saves the current state first. The skill must not carry an `allowed-tools` line (it made the skill load with no body in `claude -p`); read-only rules are the user's own, by exact path
- `project-nudge`: a band above the prompt that says what to do next, from the repo's own `.claude/nudge/run` (one JSON object: `{"version": 1, "nudge": null}` or a title, lines and an optional command) and `.claude/nudge/trust` (the repo files `run` relies on). Nothing runs until the person allows that checkout; Allow pins the git blob hashes of `run`, `trust` and each listed file as the band showed them (none if they changed since) in `~/.claude/project-nudge.json`, and any later change stops the script and asks again. Symbolic links and paths outside the repo are refused; the script runs with `PYTHONSAFEPATH=1`, `PYTHONDONTWRITEBYTECODE=1` and `GIT_OPTIONAL_LOCKS=0`. Runs once at launch, after each main-loop turn (never a subagent's) in the background so no turn waits on it, and on `/clear`, resume and compaction, where its `context` goes to Claude. It stays off in a side session (`CLAUDE_SIDE_SESSION` set) and in a linked git worktree. The bundled `nudge-setup` skill (`/project-nudge:nudge-setup`) writes the script and holds the full contract
- `clockwork-owl`: a half-block pixel owl in a `BesidePrompt` cell, floating above the prompt's right edge (fullscreen terminal only, off in the desktop app; a float reaches only 8 rows up, so he can't sit higher), off in a side session. The sprite is a `Client` (`hooks/owl-client.tsx`): a click slides him off the right edge and back in tipped on his side, peeking with both eyes, and quiets him (`/owl toggle` too; the slide runs on the Client's frame clock), and his pupils follow the pointer while it is over him; on `ui.fault` he falls back to plain `Text`. Moods follow the session; remarks are rationed (one per 4 minutes): canned lines in `hooks/voice.ts`, plus a Haiku line from an activity digest after a main-loop turn at most every 12 minutes and 20 times a session. A repo's `.claude/owl.local.json` (personal, wins) and `.claude/owl.json` (committed), data only and parsed in `hooks/config.ts`, add a voice note, lines and rules on any tool's calls. The bundled `owl-setup` skill writes them and checks each rule with the mod's `owl_check` tool. It watches tool calls only through the classic Pre/PostToolUse events, never a broad `tool.call` or `tool.run` hook, which would turn off backgrounding and live output for every tool it may match. Not in either toolkit yet: installed by hand
- Check a mod with `claude plugin validate mods/<mod>` and `claude plugin test mods/<mod>`; `worktree-snapshots` also has `python3 mods/worktree-snapshots/bin/snapshot.test.py` and `snapctl.test.py`. See `mods/README.md`

### Tool Rules
- `tools/` contains plain markdown rule files for deployment and database tooling
- Rules are loaded per-project by symlinking into `.claude/rules/`
- Use `/use-railway` or `/use-sqlalchemy` commands to set up symlinks automatically
- See `tools/README.md` for details

## Available Skills

### Spec and Execution
- `/spec [idea]` - Turn a rough idea into one `tk` epic of tickets cut to be built in parallel. One page: it reads the relevant code and design docs, asks each owner decision (anything the user would notice in the product, or that is costly to undo) one at a time with what happens today, the options and a recommendation, shows a plan (decisions, then tickets grouped as seam and contract tickets, slices, fan-in), has a fresh general-purpose subagent attack it, and creates tickets only after a yes. The ticket shape and the rules for cutting work live in `tk.md`, not in the skill. Deps come only from Produces/Consumes links, never from shared files. Decisions the user defers become `decision`-tagged tickets that the tickets needing the answer wait on. It ends by showing `tk lanes <epic>`, which must list no Format lines.
- `/orchestrate <epic-id> | <id> [id ...] [-- guidance]` - Build tickets in parallel with the session as lead: no workflow script and no scripts of its own. It picks the batch from `tk lanes` (asking the owner each `decision`, one at a time, and rewriting a short-form ticket into the full format before running it), gives each ticket a `ticket/<id>` branch in `.worktrees/<id>` and one agent (a Herdr pane per ticket when `HC_TERMINAL_ID` is set, else a background subagent) whose first message is the whole brief, reads each diff against the ticket before merging one ticket at a time with `--no-ff` into a `batch/<name>` branch in a worktree of its own, and starts what each merge unblocks. A ticket that later tickets in the batch build on gets a background `/code-review medium` right after its merge. Once per batch it runs the full suite beside `/code-review high --max-findings all` on the whole change (the level always named, since `/code-review` otherwise reuses the last one typed), then the product, and merges the batch branch into the branch it started on, the only time that branch is touched. It never pushes, and its closing report says what is merged, what nobody checked, and what is the owner's. Model-invocable, since the user asks for it in words ("work through these in parallel, you coordinate").

The ticket format (`tk.md`, "Ticket format") is what makes the parallel part work, and every filer writes it: **Owns** (files a ticket creates or reworks) and **Touches** (shared files it only adds to) decide what can run side by side; **Produces** and **Consumes** decide order; then acceptance criteria, a **Check** (the command to run, what to see in the running product) and **Out of scope**. A finished ticket gets a report note: DONE, SEEN, NOT CHECKED, DIFFERS, SHARED. `bin/tk-lanes` (`tk lanes [epic ...] [--json]`, read-only) sorts open tickets into side by side now, hold (another ready ticket owns a file it owns or touches; two touchers never collide), waiting, needs you, and format, and lists as contended each file where three or more open owners (ready or not) have no dep order between them, with how many could run at once if the file were split, the sign that `/spec` should have cut a seam first. Ready tickets are taken in progress first, then by priority, then by how many open tickets wait on them. A `**Files**:` line, the short form `/review` files, counts as owned.

The `/run-tickets` pipeline (a workflow engine, implementer, verifier and reviewer agents, `/run-status`, `/analyze-runs`, `/wrap-epic`, the `workflow-monitor` mod) was retired on 2027-01-01 and is at the `run-tickets-final` tag. Archived runs stay in `~/.claude/run-history/`; nothing here reads them.

### Other Skills
- `/ticket-triage [-- filter and sort instructions]` - Filter, sort, and review open `tk` tickets through `tk triage` instead of inline Python/jq
- `/load-shared-rule <name>` - Symlink a shared opt-in rule from `~/.claude/optional_rules/` into the project's `.claude/rules/`
- `/herdr` - Drive Herdr: terminals and agents through herdr-core (`hc`), the window through `herdr-app`. The skill holds no command reference: it has Claude read the manual each tool prints (`hc --skill`, `herdr-app --skill`), which follows the installed version. Not the older `herdr` TUI CLI
- `/pdf-read <book> [section or term]` - Read sections of large, complex-layout PDF books as clean Markdown. `bin/pdf-read` copies the book into a cache (`--cache`, `$PDF_READ_CACHE`, else `~/.cache/pdf-read`; the root gets a `.gitignore` of `*`), indexes it once (outline and page labels from the PDFKit helper `skills/pdf-read/pdfkit.swift`, run with `swift`; reading text from pdftotext; search text from PDFKit, which keeps sidebar words whole), and serves `toc`, `search`, `pages`, `render` and a `section` cache of the Markdown Claude writes. Books without PDF labels get printed page numbers read from bare footer numbers. Pages where pdftotext spliced a sidebar mid-word are flagged from a dictionary check, but the skill renders every page of a section, since blocks in the wrong order look like normal text. Book-specific settings (aliases, watermark and header strip patterns) come from a config file (`--config` or `$PDF_READ_CONFIG`) that a wrapper skill in another repo owns; none are built in. A cloud placeholder that isn't downloaded gets a clear error. macOS only (PDFKit)

### Review
- `/review [level] [target] [--max-findings <n>|all]` - Runs Claude Code's built-in `/code-review` (level `high` unless given, always passed explicitly because `/code-review` otherwise reuses the last level typed; `--max-findings all` unless given), then files every finding as a `tk` ticket under a new review epic that `/orchestrate` takes directly. The target is `/code-review`'s: none for the current branch's diff plus uncommitted changes, a PR number, a branch, or paths. Filing merges findings one fix would cover, gives each a priority (0-3, from the failure scenario) and acceptance criteria, notes repeats on existing tickets after a `tk backlog find`, sends pre-existing medium and low findings to the backlog epic, and tags owner choices `decision`. It replaced `/multi-review` (four specialist reviewer agents) after a head-to-head on the same code, where `/code-review` found about three times as many of the most serious bugs for about a quarter of the tokens. User-only; `ultra`, `--fix` and `--comment` go to `/code-review` directly

### Ticket Workflow
- `/epic-tree [--all] [epic-id ...]` - Show a tree of epics with open/closed ticket counts per level; omit IDs to show all root epics; `--all` includes closed sub-epics

### Design
- `/design-sprint [--scan] [--output <path>] [-- <guidance>]` - Three-round GAN-style design sprint: 3 sonnet designers propose independently, opus evaluator scores and issues shared briefs, team lead writes the final spec

### Exploratory Testing
- `/playwright-explore <url> [scenario:<name>] [roles:r1,r2] [time:30m] [-- scenario]` - Wave-based exploratory testing with agent recycling. Ad-hoc mode discovers routes from source code; catalog mode loads predefined scenarios from `docs/test-scenarios.md`. Agents get focused assignments per wave and are recycled between waves to prevent context exhaustion.

### Project Setup
- `/setup-python-project [name]` - Scaffold a new Python project with uv, ruff, pytest, CI
- `/setup-js-project [name]` - Scaffold a new SvelteKit project with Biome, Prettier, Vitest, CI
- `/setup-go-project [name]` - Scaffold a new Go project with Makefile, golangci-lint, CI, and two-layer git hooks (pre-commit fast gate + pre-push full gate)

### Tool Setup
- `/use-railway` - Symlink Railway CLI rules into this project's `.claude/rules/`
- `/use-sqlalchemy` - Symlink SQLAlchemy/Alembic rules into this project's `.claude/rules/`

## Tests

After changing `bin/tk-lanes`, run `python3 tests/tk-lanes.test.py`. It writes throwaway ticket folders and checks the collision rule (owner against owner, owner against toucher, toucher against toucher), the order ready tickets are taken in, deps, gate tags, epic scope, contended files, the format check, and that prose, notes and line numbers in a files line never parse as paths.

After changing `bin/pdf-read` or `skills/pdf-read/pdfkit.swift`, run `python3 tests/pdf-read.test.py`. It writes small PDFs itself (outline, page labels, a watermark, a spliced sidebar, footer numbers) and needs poppler and swift, skipping without them.

`make test` runs both. Keep sample text in them generic: this repo is public (see Important Notes), so no text from other projects.

## Gate Tags

`needs-human` and `decision` (defined in `tk.md`) keep tickets away from agents until a person acts. Every ticket filer (`/review`, `/playwright-explore`, `/spec`, an agent filing a finding mid-task) tags a finding `decision` when its right fix is a choice the owner would notice in the product. `/orchestrate` hands neither tag to an agent, and asks the owner about `decision` tickets, one at a time, before it starts the batch. No skill turns a shared file into a `tk dep` edge: the Owns and Touches lines say it, and `tk lanes` holds such tickets apart.

## Important Notes

- **This repo is public on GitHub.** Keep other projects out of it: no names, paths, ticket IDs, code or data from them in files, test fixtures, or commit messages. Describe what a run or project showed in general terms instead. Private Claude config (the tracked settings pieces) stays in the private dotfiles repo (see Repository Purpose)
- `CLAUDE.dev.md` is symlinked to `~/.claude/rules/dev.md`. It can't be named `CLAUDE.md` here, because then it would be loaded twice when working in this repo. A repo that shouldn't get it sets `"claudeMdExcludes": ["**/.claude/rules/dev.md"]` in its `.claude/settings.json` (checked: that pattern drops the user-level rules file)
- `~/.claude/settings.json`, the global `~/.claude/CLAUDE.md` and the hook scripts are not in this repo (see Repository Purpose); there is no user-level `~/.claude/settings.local.json`. A plugin this toolkit needs enabled goes in the dotfiles repo's `dev` settings piece, not here
- Local settings should be in `settings.local.json` (gitignored)
