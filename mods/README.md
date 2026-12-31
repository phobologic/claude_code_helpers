# Mods

Claude Code mods: plugins whose hooks module changes Claude Code's own interface or
behaviour (panes, status lines, hooks on tool calls). This folder is a plugin
marketplace, `claude-mods`, like `languages/`.

| Mod | What it does |
|---|---|
| `workflow-monitor` | A live band above the prompt, full width, under the transcript. It shows a `/run-tickets` run of the session's repo (from `run-tickets-status --json`): the newest one the session launched, so a run another session starts later in the same repo does not take its place, or else the repo's newest. It shows its progress and each ticket not merged yet, with when its current step started. Below that, a count of the agents workflow scripts started in the session, and each one still running with its start time and how long it has run. Shows on the first workflow agent of a session. `/workflow-monitor` shows or hides it, and once hidden it stays hidden for the session until shown again. When it is taller than its room (at most half the terminal) it scrolls; its `[-]` mark collapses it. While `ticket-panes` is loaded, each of those tickets' ids is a button that opens the ticket, as a reply's ticket button does. It draws only its own row of the band; Claude Code stacks each mod's row, so another mod's band (such as `ticket-panes`' ticket band in a side pane) shows beside it. |
| `worktree-snapshots` | Before each Bash command, saves the session's git checkout (tracked files as they are on disk, and untracked files that are not ignored) as a snapshot, so work a command destroys can be restored. Snapshots are kept for 3 days, then git cleans them up. It never asks anything and never stops a command. The `snapshots` skill (`/worktree-snapshots:snapshots`) lists, inspects and restores them. |
| `ticket-panes` | Makes tk tickets clickable. A reply that mentions tickets gets a dim `tickets:` row under it, a button per ticket. In a session running in Herdr's desktop app (herdr-app with herdr-core), a button opens a Claude agent for that ticket in a side pane to the right, with the ticket drawn in a band above its prompt and, while a `/run-tickets` run is working on the ticket, the run's live status for it in a pane below. Outside Herdr, and inside a side pane, a button opens a read-only ticket pane in Claude Code instead. |
| `project-nudge` | A band above the prompt that says what to do next in this repo, from the repo's own `.claude/nudge/run` script: a title, a few lines, and a Load button that fills the prompt with the next command. The first time, it asks before running the script, and it asks again whenever the script or a file it relies on changes. The `nudge-setup` skill (`/project-nudge:nudge-setup`) writes the script for a repo. |
| `clockwork-owl` | A sarcastic brass owl floating above the prompt's right edge. Its mood follows the session (working, waiting on you, a failed test run, asleep), and now and then it says something in a bubble: canned lines, or a Haiku remark about what you've been doing. A repo can tune its voice and what it reacts to in `.claude/owl.json`. `/owl` hushes or hides it. |

## Install

`make install` at the repo root does this: `worktree-snapshots` and `project-nudge`
with either toolkit, and `workflow-monitor` and `ticket-panes` with `dev` (a switch to
`base` uninstalls those two). By hand, once per machine, then once per mod. The user
scope loads it in every session:

```
claude plugin marketplace add ~/git/claude_code/mods
claude plugin install workflow-monitor@claude-mods --scope user
claude plugin install ticket-panes@claude-mods --scope user
claude plugin install worktree-snapshots@claude-mods --scope user
claude plugin install project-nudge@claude-mods --scope user
claude plugin install clockwork-owl@claude-mods --scope user   # not in a toolkit yet
```

`--scope project` instead installs it for one repo only. `/plugin` lists, disables and
uninstalls it like any other plugin.

The marketplace is a folder and each entry a relative path, so an installed mod is
read from this repo, not from a copy: edit it here and run `/reload-plugins`.

## Developing

```
claude plugin validate mods/<mod>   # what the engine would refuse, and what the module hooks and calls
claude plugin test mods/<mod>       # the mod's *.test.ts(x) files, run against the engine
```

The mod API's types are written next to a mod (`.claude-plugin/types/`) the first time
a session loads it from a folder you own.

`workflow-monitor` notes:
- It sees only agents started in its own session, after it loaded. A resumed run's
  replayed agents are not shown.
- The run section needs `run-tickets-status` on the session's `PATH`, and reads the run
  of the repo the session was started in. It refreshes every 30 seconds while something
  runs and every 5 minutes otherwise, and only while the band is being drawn.
- It gives way to a survey, which uses the same band. Other mods' bands are their own
  rows, which Claude Code stacks with this one, so both show.
- Hooks modules have no `Date`, so local times come from the UTC offset `date +%z`
  gives at session start. When that never ran or failed (a `/clear` raises no session
  start), the next poll reads it, and times show in UTC until then.
- The session's runs are the run ids its workflow agents carry. One of them is shown
  only when `run-tickets-status --list` names it, so another workflow's agents never
  pick the run. Once the session has launched a run, the band stays on it after it
  finishes, even when another session starts a newer one.
- With `ticket-panes` loaded, each unmerged ticket's id in the run section is a button
  that opens the ticket through `$.ticketPanes.open`, the way a reply's ticket button
  does (see the `ticket-panes` notes). It declares no dependency on that mod: it asks
  whether `ticket-panes` is there at session start, and on its first draw after a
  reload, and draws the rows as plain text when it is not. A `ticket-panes` enabled
  later turns the ids into buttons after `/reload-plugins`. Clicks need the
  fullscreen layout, as for `ticket-panes`' own buttons.

`worktree-snapshots` notes:
- Each snapshot is a commit whose parent is `HEAD`, on `refs/snapshots/bash` for the
  main worktree or `refs/snapshots/bash-<name>` for a linked one. Each one is a reflog
  entry whose message is the command it ran before. To find and restore, ask Claude
  (the mod's `snapshots` skill, `/worktree-snapshots:snapshots`) or run `bin/snapctl.py`
  from the checkout that lost the work:
  ```
  python3 -I <mod>/bin/snapctl.py list                # recent entries: id, age, command, what differs from now
  python3 -I <mod>/bin/snapctl.py show <entry>        # the files gone, changed or new since that entry
  python3 -I <mod>/bin/snapctl.py diff <entry> [path] # snapshot against the disk now
  python3 -I <mod>/bin/snapctl.py cat <entry> <path>  # one file as that entry held it
  python3 -I <mod>/bin/snapctl.py grep [-n N] [-i] [-F] <pattern> [path ...]
  python3 -I <mod>/bin/snapctl.py restore <entry> <path ...>
  ```
  An entry is the files just before the command beside it. `<entry>` is a position
  (0 is the newest) or the id `list` prints; use the id once anything else has run,
  because every Bash command can save a new entry and move the positions. `grep`
  searches the newest 15 entries' content (regex; `-F` plain text, `-i` any case) and
  lists a match that is identical across entries once, with their positions. `restore`
  writes back only the named files that are gone or differ, never deletes anything,
  refuses `.` or no paths, and saves the current state as a snapshot first, so an
  overwritten edit comes back by restoring from entry 0. Plain git does the same:
  ```
  git reflog refs/snapshots/bash                      # newest first: "before: <command>"
  git show --stat 'refs/snapshots/bash@{2}'           # what differed from HEAD then
  git restore --source='refs/snapshots/bash@{2}' -- path/to/file
  ```
- To skip the approval prompt for the read-only subcommands, add allow rules to your own
  settings with the exact path to the mod, such as
  `Bash(python3 -I /path/to/mods/worktree-snapshots/bin/snapctl.py list *)` (and `show`,
  `diff`, `cat`, `grep`). Claude Code rejects a `*` before the command, so the path cannot be a wildcard.
  Leave `restore` out so it always asks. The skill has no `allowed-tools` of its own: any
  `allowed-tools` line made a plugin skill load with no instructions in a headless
  (`claude -p`) run.
- What it saves: tracked files as they are on disk, deletions included, and untracked
  files that are not ignored and are at most 1 MB (bigger ones are mostly generated,
  and one that changes on every command would add a copy per snapshot). Ignored files (`.env`, local
  databases, `node_modules`, build output) are not saved. Staged-but-different index
  contents are not saved either: a snapshot is built in a temporary index, so it never
  changes what you have staged.
- Nothing is written when the files match `HEAD` or the newest snapshot, so read-only
  commands cost a few git calls and no storage. Commits that a command like
  `git reset --hard HEAD~3` drops are in `HEAD`'s own reflog already.
- Storage stays bounded: snapshots are not chained to each other, and each new snapshot
  expires reflog entries older than 3 days (a loss found after a weekend), so older snapshots become unreachable and git's
  `gc` removes their objects (after `gc.pruneExpire`, two weeks by default). One
  expired snapshot outlives the rest: the oldest kept entry still names it as the
  ref's previous value, and gc keeps both. The refs are never pushed, since `git push`
  sends only branches and tags.
- It snapshots the checkout the session is in (`$.session.cwd()`), not a folder a
  command `cd`s into. A `/run-tickets` agent working in its own worktree is not covered.
- A snapshot that fails or times out (30 seconds) never stops the command; the first
  failure in a session shows as a toast. Needs `python3` and `git` (2.26 or later) on
  the session's `PATH`. Its own checks: `python3 mods/worktree-snapshots/bin/snapshot.test.py` and `snapctl.test.py`.

`ticket-panes` notes:
- Clicks need Claude Code's fullscreen layout: the buttons are pressed with a click,
  and clicks reach a mod only there. On the main screen (`CLAUDE_CODE_NO_FLICKER=0`)
  the rows still draw, but a click on them does nothing.
- The button row. Each block of a reply on the terminal that mentions tk tickets gets
  one row under it: a dim `tickets:`, a button per ticket in order of first mention,
  each once, at most 8, then a dim `+N more`. A word shaped like a tk id (a prefix,
  `-` and four lowercase letters or digits, not inside a path) counts as a ticket when
  `<tickets dir>/<word>.md` exists, the tickets dir being `TICKETS_DIR` when set, else
  the first `.tickets/` folder up from the session's root, as tk finds it. Ids only
  inside fenced code blocks don't count (those are mostly commands and logs); ids in
  inline code and plain text do. The reply's own text is drawn as before, its ids
  plain. A ticket file found is remembered until a reload; one not found is looked for
  again after 60 seconds.
- One open at a time: a click while another ticket is opening toasts
  `still opening <id>` and does nothing else. What one click has to say comes as one
  toast when it is done.
- A click in Herdr (the desktop app: a session in a herdr-core terminal, so with
  `HC_TERMINAL_ID` set, that the herdr-app window shows in a pane, and not itself a
  side pane) opens the ticket's side pane: one per session, split to the right of the
  session's pane (`herdr-app do pane.split`) and narrowed to 30% of the width, at least
  44 columns (a switch, and a retry after a conversation that could not be resumed,
  split the same way), without taking focus. The pane runs `claude` itself, on the
  default model, with the session name `ticket <id>`; hc labels its terminal
  `ticket-panes.agent=tp-<id>`, which is how a click finds it. A session in a Herdr
  terminal that no open window shows (the window is closed, or the terminal is only
  attached with `hc attach`) counts as outside Herdr. The older herdr TUI is not
  supported: there a click opens the read-only pane.
  - The same ticket again focuses its agent.
  - Leaving the side Claude (`/exit`, ctrl+c or ctrl+d in the pane) ends the pane's
    program, so herdr-app closes the side pane, and the side session closes the
    run-activity pane below it; `/clear` and `/resume` there keep them. The next click
    on the ticket opens a fresh side pane that resumes its conversation. A side pane
    whose terminal still shows but whose agent hc no longer shows live is closed with
    the pane below it on the next click, which opens the ticket in a fresh pane the
    same way.
  - Another ticket, while the side agent is idle: the agent is ended and its pane
    closed, and the clicked ticket opens in a fresh pane. Ending it sends ctrl+c, which
    clears anything typed in the side pane and not sent, then types `/exit` with
    `hc keys`.
  - Another ticket, while the side agent is working or blocked: nothing changes, and
    the toast names the side pane's ticket:
    `<id> is still working; click again to switch anyway`. A second click on the same
    ticket within 15 seconds switches, interrupting the turn with Esc first.
  - hc shows an agent as working only a moment after a prompt is sent, so a click
    right after you send one in the side pane can switch away from an agent that has
    just started its turn.
  - A live agent for the ticket in another pane (another session's side pane, say) is
    focused instead of starting a second Claude on the same conversation.
  - When hc or herdr-app fails, the toast says `no side pane for <id>: <step>: <reason>`
    and the read-only pane opens instead.
- Each ticket of a repo keeps one conversation: a click resumes it, in the folder it
  ran in while that is still there, or starts a new one. A side session records
  itself on the first prompt you type in it (not a slash command), so a side pane left
  before you typed anything leaves the next click to start afresh. `/clear` in the
  side pane starts a new conversation, and once you type a prompt in it, the next
  click resumes that one; the older ones stay in `/resume`. When the recorded
  conversation can't be resumed, the click starts a new one and toasts
  `<id>: earlier conversation not found; started a new one`.
- A startup question: when the side Claude starts on a question (folder trust, say),
  the pane stays open on it and the click toasts
  `<id> needs an answer in the side pane`. Answer it there.
- The side session shows its ticket in a band above the prompt, drawn from the
  ticket's file, never by the model, and drawn again within 5 seconds of a change to
  the file. It opens compact (id, status, type, priority, title, parent, description,
  acceptance criteria and how many notes) and collapses to one row,
  `[+] <id> · <status> · <title>`, on the first message you send (after start or
  `/clear`); pressing anywhere on the row brings compact back. `Show all` adds the notes and
  `Show less` takes them away. The engine's `[-]` mark hides the whole band, as for
  any band.
- The side agent's system prompt carries its rules and the ticket's file as the
  conversation started. A change to the ticket after that reaches it as a note on your
  next message.
- Where an organization manages Claude Code, `prompt.compose` and `session.compact`
  hooks don't run in a plugin a person installs, as
  `claude plugin validate mods/ticket-panes` says. There the side agent's system
  prompt has neither its rules nor the ticket's text, so tell it which ticket it is
  for or have it run `tk show <id>`. The tool guard and the band work as elsewhere.
- In a side pane, every ticket button, its own ticket's included, opens the read-only
  pane: a side pane never opens another side pane.
- The side agent's limits are a guard against mistakes, not a sandbox. In a side
  session it refuses, with a reason that says what is allowed:
  - Edit, Write and NotebookEdit on a path outside the session root's `.tmp/`, both
    resolved through links. A relative path, or one with `..` in it, is refused too.
    Bash commands that write files (`>`, `sed -i`, `cp`) are not checked.
  - `git commit`, `push`, `merge`, `revert`, `cherry-pick`, `am`, `rebase` and `pull`,
    always. git is found by its basename and past its global options (`-C <dir>`,
    `-c <k=v>`, `--git-dir=...`, `--no-pager`).
  - While the ticket is in a running `/run-tickets` run, any tk command but reading
    tickets (`show`, `ls`, `list`, `query`, `ready`, `blocked`, `closed`, `help`,
    `show-multi`, `epic-status`, `epic-tree`, `triage`, `backlog`, `dep tree`,
    `dep cycle`), `add-note`, and `create` with `--parent` the backlog epic (the id
    `tk backlog` prints). The ticket is in a run when a run of the repo whose state is
    `running` (one whose workflow died without finishing included) holds it unmerged,
    as `run-tickets-status --find-ticket` says. A run whose merges halted starts no
    more tickets, but the ones already in flight run on until they reach their merge
    step. Until the run ends, its unmerged tickets (the halted one included) still
    count as in it. Once it ends, tk is unlimited again. Outside a run tk is unlimited, and so it is when the
    lookup fails.
  - Any call the guard itself fails on (`ticket side agent guard failed`).
- How the guard reads Bash: it splits the text on newlines, `;`, `&&`, `||`, `|`, a
  lone `&` and a group's parentheses, reads the commands inside every `$(...)` and
  backtick group, strips a leading `(`, `{` or `!`, and reads past `env`, `K=V`
  assignments and the reserved words `if`, `then`, `elif`, `else`, `do`, `while`,
  `until` and `time`, so `for t in ...; do tk close "$t"; done` is judged. tk is found
  by its basename (`/path/tk`), and `tk super <sub>` as `<sub>`. A heredoc's lines
  are read as commands too, which errs on the safe side. It does not see `time -p ...`,
  `function f { ...; }`, `coproc ...`, `xargs ... tk close`, the `command`, `exec` and
  `nohup` wrappers, `sh -c` bodies or git aliases, and text it can't split (a quote
  left open, such as an apostrophe in a heredoc body) runs.
- The activity pane: while a `/run-tickets` run is working on the ticket, a click
  that opens or focuses its side pane also opens a pane below it running
  `run-tickets-status --ticket <id> --watch 30 <run-id>`, the run's opening lines and
  the ticket's block, drawn again every 30 seconds. It is checked on each click only,
  so a click after the run is done closes it, and a switch to another ticket closes it
  with the side pane. The watch is the pane's own program, so Ctrl-C in it, or the
  watch ending, closes the pane. A click keeps it only while `hc get` shows its
  terminal still running that watch for the run that holds the ticket now: after a
  `--resume` under a new run id, or when hc can't say, the click replaces it with a
  fresh watch. When the lookup fails, or the new pane can't be split, the side pane
  stays and the toast says `no run activity for <id>: <what failed>`.
- Outside Herdr the button opens the read-only pane: the ticket from its file with
  everything shown, notes included, and no agent. Esc closes it. Another ticket
  replaces it, with a toast `Showing <new> (replaced <old>)`.
- Needs on the session's `PATH`: `hc` and `herdr-app` for side panes,
  `run-tickets-status` for the activity pane and the guard's run lookup, and `tk` for
  the guard's backlog lookup; and `/usr/bin/uuidgen` for new conversations. The side
  and activity panes start with the herdr-core's environment, not the session's, so
  `claude` and `run-tickets-status` must be on the core's login `PATH` too. A side pane
  starts (through `env`) with `TICKET_PANES_TICKET`, `TICKETS_DIR` and
  `TICKET_PANES_CWD` (the folder it starts in) set, `CLAUDE_SIDE_SESSION=ticket-panes`
  (the shared side-session marker, which keeps `project-nudge` quiet there), and
  `CLAUDE_CODE_PLUGIN_DIRS` passed on when the session has it.
- Only the side pane's own Claude is a side session: one with `TICKET_PANES_TICKET`
  set that draws somewhere (a REPL, not a `claude -p` or SDK run) and whose root is the
  folder `TICKET_PANES_CWD` names (or that has none). Processes it starts inherit both
  variables, so any `claude` a hook or tool starts from the pane (one that labels the
  pane from the temp folder, say) loads the mod with them; drawing nowhere, or with a
  root elsewhere, they get no band, rules or guard, and never record themselves as
  the ticket's conversation. A side agent moved to another root (`/cd`, a worktree)
  stays a side session, across a reload of the mod too.
- For other plugins: `$.ticketPanes.open({ id })` opens a ticket the same way, and
  `$.ticketPanes.available({})` answers true while the mod is loaded. Call both in a
  try/catch with no `dependencies` entry, which would stop the caller loading without
  this mod; workflow-monitor's `hooks/ticket-panes.d.ts` declares their types.

`project-nudge` notes:
- A repo opts in by committing `.claude/nudge/run` (an executable that prints one JSON
  object, `{"version": 1, "nudge": null}` or a nudge with a title, lines and an
  optional command) and `.claude/nudge/trust` (the repo files `run` relies on, one
  per line). The bundled skill, `/project-nudge:nudge-setup`, surveys a repo and
  writes both; it holds the full contract.
- Nothing runs until you answer the band for that checkout. Allow pins the git blob
  hash of `run`, `trust` and each file it lists, as shown on the band, in
  `~/.claude/project-nudge.json`; when the files changed after the band appeared,
  Allow saves nothing and the band asks again. Any later change to a pinned file
  stops the script and brings back a "nudge changed" band. Answers are per checkout
  path.
- A linked git worktree gets nothing: no question, band or `context`, whatever the
  main checkout's answer. It is made for one piece of work, not the repo's next
  step. A submodule counts as its own checkout and still asks.
- Pinned files must be regular files inside the repo: a symbolic link is refused,
  because git hashes a link's target path rather than what it points at.
- The pin covers only what `trust` lists. To narrow what an unlisted file can do,
  the script runs with `PYTHONSAFEPATH=1` (Python does not import from the script's
  own folder), `PYTHONDONTWRITEBYTECODE=1` and `GIT_OPTIONAL_LOCKS=0`. A script that
  calls a package runner (`uv run`, `npx`) still reads files nobody pinned; the skill
  tells authors not to.
- It runs the script once at launch (session start and the classic SessionStart
  share one run), after each main-loop turn (not a subagent's), and again on
  `/clear`, resume and compaction, where the script's `context` goes to Claude.
  After a turn it runs in the background: the turn ends and queued messages go on
  without waiting, and turns that end while it runs share one more run. Only the
  classic SessionStart waits for it (at most the 5 s timeout), since it hands the
  `context` on.
- Subagents get neither the band nor the `context`. Each Claude Code window is its own
  session with its own band; windows in the same checkout share one answer.
- A side session gets nothing either: one with `CLAUDE_SIDE_SESSION` set (to any
  non-empty value). That variable is the convention for any session a tool opens
  beside the main one, set to the opener's name; `ticket-panes` sets it to
  `ticket-panes` in its side panes. Processes started from such a session inherit it.
- Errors (non-zero exit, a timeout after 5 s, bad output) show in a red band with
  the script's stderr and a toast; a contract error also offers the skill.

`clockwork-owl` notes:
- A brass owl, 12 columns by 6 rows of half-block pixels, floating just above the
  prompt, flush with the right edge (a `BesidePrompt` cell). It can't sit higher: the
  terminal lets a float reach only 8 rows above the prompt (`floatRows`). It needs
  the fullscreen layout, and hides when there is no room to float.
  Terminal only: a session started in the desktop app has no owl, no `/owl` and no
  Haiku calls, and a desktop client attached to a terminal session doesn't draw him.
  It stays off in a side session (`CLAUDE_SIDE_SESSION` set).
- Moods: idle, working (glances around now and then), waiting (a permission prompt
  in the main loop), failed (a test run failed, held 45 s), happy (tests green again,
  held 5 s), sleepy (nothing for 15 minutes). At rest it only blinks.
- Remarks show in a bubble for about 10 s, at most one every 4 minutes. Canned lines
  cover common moments (greeting, test failures, permission prompts, long turns,
  one-word prompts, interrupts, compaction), each with odds, and no line repeats in a
  session while others are left. After a main-loop turn, at most every 12 minutes and
  20 times a session, Haiku gets a digest of recent activity (prompts cut to 120
  characters, commands to 80, files edited and how often, test runs, turn lengths) and
  answers one line or `SKIP`. Each Haiku call counts toward the session's cost.
- It watches tool calls through `classic.PreToolUse`, `classic.PostToolUse` and
  `classic.PostToolUseFailure` (a Bash command's nonzero exit), never a `tool.call` or
  `tool.run` hook that may match every tool: such a hook, even one that only passes the
  call on, turns off moving that tool to the background and its live output in every
  session the mod is installed in. A command sent to the background and an
  interrupted one are no verdict, so the owl doesn't react to them.
- The sprite is drawn in a `Client` (`hooks/owl-client.tsx`), so it hears the mouse.
  A left click folds him: he slides off the right edge upright, then his head slides
  back in tipped on its side (the sprite turned a quarter, 7 columns showing: tufts,
  both eyes stacked, beak tip), peeking round the edge, and he keeps his remarks to
  himself. The slide runs on the `Client`'s own frame clock and is skipped under
  reduced motion. A click on the peek, `/owl toggle`, or an explicit `/owl say`
  slides him back. While the pointer is over him (upright or peeking) his pupils
  follow it; a `Client` only hears the pointer over its own region, so he doesn't
  track it across the screen. If the `Client` fails to load or draw, he falls back
  to the plain drawing, which can't be clicked.
- `/owl` lists the commands: `say` (ask Haiku now), `hush` / `unhush` (remarks off or
  on for the session), `hide` / `show`, `toggle` (fold or unfold, as a click does),
  `config` (re-read `.claude/owl.json` and `owl.local.json`).
- A repo can tune it with `.claude/owl.local.json` (personal, kept out of git) and
  `.claude/owl.json` (committed), read as data and never run. Each holds `voice` (a
  note about the repo, added to the Haiku prompt), `lines` (extra lines per moment),
  `rules` (each watches one tool, Bash by default, with a `match` regular expression
  on its subject: a command, a skill name, a file path, or an MCP tool's arguments;
  an optional `mood` while it runs, `pass` and `fail` lines, and a `label` for the
  digest) and `testCommands: false` to turn off the built-in test-run detection. The
  local file wins: its voice replaces, its lines add, its rules go first.
- The bundled `owl-setup` skill (`/clockwork-owl:owl-setup`) surveys a repo and writes
  the local file (the committed one only when asked, after showing the draft). It
  tests every rule against real sample calls with the mod's `owl_check` tool
  (`mcp__clockwork-owl__owl_check`), which also re-reads both files into the running
  owl. `skills/owl-setup/SKILL.md` holds the full format.
