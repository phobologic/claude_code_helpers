# tk — Issue Tracking

Tickets are stored as markdown files in `.tickets/` (gitignored — local
only, not committed).

**When to use tickets** — Use `tk` for all task/issue tracking instead of
markdown files, TodoWrite, or TaskCreate. Create tickets before starting
work, claim them with `tk start`, and close them when done.

## Essential commands

```
tk ready                                    # Show unblocked work
tk lanes [epic-id ...]                      # What can run side by side now, what collides on a file, what waits
tk epic-status                              # Overview of all open epics and unclaimed tickets
tk show-multi <id> [id2 id3 ...]            # View multiple tickets (PREFER over repeated tk show)
tk show <id>                                # View a single ticket
tk create "..." -t task -p 2                # Create ticket (priority 0-4)
tk start <id>                               # Claim work
tk close <id>                               # Complete work
tk dep <child> <parent>                     # child depends on parent
tk query '<jq-filter>'                      # Filter tickets with jq
tk triage [--priority N] [--type T] [--sort fields] [--limit N]   # Filter/sort for triage
tk set <id> [--priority N] [--type T] [--status S] [--assignee A] [--parent ID] [--tags T]  # Update ticket attributes
```

## Workflow

1. `tk ready` — find available work
2. `tk start <id>` — claim it
3. Do the work
4. `tk add-note <id> "..."`: the report (see "The report" below)
5. `tk close <id>` — mark complete

When viewing tickets, always use `tk show-multi id1 id2 ...` — even for
two tickets. Only use `tk show` when you have exactly one ID and no
others are needed.

**Note:** Always add a note before closing a ticket. Notes serve as
institutional memory — future agents and sessions can read closed
tickets to understand *why* decisions were made, not just *what* was
done.

## Ticket format

A ticket is the whole brief for an agent that has seen nothing else: it
starts from the ticket and the project's CLAUDE.md, in its own worktree,
while other agents work beside it. Write every work ticket (task, feature,
bug, chore) in this shape. Write the description to a file under `.tmp/`
and pass it with `-d "$(cat <file>)"`.

```markdown
<What to build or fix, and why, in two or three sentences. Name the code
it starts from. For a bug: what happens now, and how to see it.>

## Files
- **Owns**: <files this ticket creates or reworks: src/feed/rank.py, tests/test_rank.py>
- **Touches**: <shared files it adds a line or entry to: src/registry.py (one entry), CHANGELOG.md>

## Contracts
- **Produces**: <what other tickets build on, exactly: `rank(items, now) -> list[Item]` in src/feed/rank.py; or "nothing">
- **Consumes**: <what it builds on: `Item` (exists, src/feed/types.py); <ticket id>'s `load_feed()`>

## Acceptance Criteria
- When <trigger>, <the system> shall <behavior>
- If <bad input or state>, <the system> shall <safe handling>

## Check
- **Run**: <the project's command for work on one ticket, and any test this change could break that it leaves out>
- **See**: <what to look at in the running product, and how: a screenshot, a CLI call, a request. "Nothing to see" for pure internals>

## Out of scope
- <what a reasonable agent would be tempted to do here and must not: which ticket or decision has it>
```

What each part is for:

- **Owns and Touches decide what can run side by side.** A file is *owned*
  when the ticket creates it or changes it in a way that is not a plain
  addition. It is *touched* when the ticket only adds to it: a registry
  entry, a script tag, a changelog line, a name in a test list. Two tickets
  that own the same file, or one that owns what another touches, do not run
  at the same time. Any number may touch the same file at once: the merge
  keeps every addition. List real paths first in each entry; a note goes
  after the path in parentheses. `tk lanes` reads these lines.
- **Contracts decide order.** `tk dep B A` exists only when B consumes
  something A produces, or B needs a decision ticket's answer. State a
  produced contract exactly (name, arguments, where it lives), so a consumer
  written later matches without reading A's diff.
- **Acceptance criteria** are the observable results, each one something a
  test or a look at the product can show to be false. Two to six; more
  means two tickets. When the ticket changes a file people already use,
  one criterion names a behavior that works today and must keep working.
- **Check** says how the work is verified the way this project does it. An
  agent that cannot run the **See** step says so in its report instead of
  claiming it.
- **Out of scope** keeps two agents from fixing the same thing twice.

A finding filed by a review or by an agent mid-task may use the short form:
`**Files**: <path>:<line>` (read as owned), what is wrong, the failure
scenario, and `**Acceptance Criteria**:`. Whoever picks it up as planned
work rewrites it in the full shape.

### Cutting work so it can run in parallel

- **Make the seam first.** When several tickets would own the same file,
  the first ticket gives that file an extension point (a registry, a list
  of hooks, one file per thing), and is the only one that owns it. Every
  later ticket then owns a new file of its own and touches the shared one.
  The same goes for a shared test file: each ticket owns a test file of
  its own. Where the file cannot be split sensibly, the tickets were never
  parallel work: make them one ticket, or say they run in a row.
- **Keep producers small.** A ticket others wait on holds the contract and
  the least code that makes it real, so it lands early. What can wait goes
  in a ticket of its own.
- **Cut slices, not layers.** A slice is one thing a user can see, with its
  own files and its own tests. Never one ticket for the code and another
  for its tests: the agent that writes the code proves it.
- **Fan in last.** What needs every slice (an end-to-end check, balance,
  docs that list them all) is one ticket that depends on all of them.
- **One session each.** A ticket is what one agent finishes in one sitting.
  If it needs more than six criteria, or builds a core and the features on
  it, split it.
- **Questions are tickets too.** A choice the owner has not made is a
  `decision` ticket (below), and the work that needs the answer depends on
  it. Never write criteria that quietly pick one.

Run `tk lanes <epic>` after creating a batch: "Hold" lines show tickets that
will queue behind each other on a file, which is the sign a seam is missing.
"Contended" lists each file owned by three or more open tickets that no dep
puts in order, ready or not, and says how many could run at once if the
file were split. As it stands they run one at a time however many agents
there are, so fix the cut before handing them out: a seam ticket, or fewer
tickets. Owners that deps already order are not counted: a seam would not
free them.

### The report

An agent that finishes a ticket adds one note in this shape, and sends the
same text to whoever handed it the ticket. It is what the lead, and later
the owner, decide from.

```
DONE: <branch> at <sha>. <The check command>: <N> pass, <M> fail.
SEEN: <what was looked at in the running product, and how>
NOT CHECKED: <what nobody has tried: be exact, this is what gets checked next>
DIFFERS: <where the result departs from the ticket, and why; or "nothing">
SHARED: <changes to files the ticket did not own, or new things others can use; or "nothing">
```

## Epics and hierarchy

Two distinct relationships — use them correctly and often together:

- **`--parent <epic-id>`** = membership. This ticket *belongs to* this epic.
  Always use when creating tickets for an epic (no `=` sign).
- **`tk dep <blocked> <blocker>`** = ordering. The blocked ticket cannot start
  until the blocker is done. Use for sequencing, not grouping.

Use **both** when a ticket belongs to an epic and also has prerequisites:

```bash
EPIC=$(tk create "Auth system" -t epic -p 1 -d "...")

# Membership: --parent adds the ticket to the epic
T1=$(tk create "Design schema"   -t task -p 1 --parent $EPIC)
T2=$(tk create "Implement login" -t task -p 1 --parent $EPIC)
T3=$(tk create "Write tests"     -t task -p 2 --parent $EPIC)

# Ordering: dep expresses what must finish first
tk dep $T2 $T1    # login blocked until schema done
tk dep $T3 $T2    # tests blocked until login done
```

Types: `bug`, `task`, `feature`, `epic`, `chore`

## Querying tickets

`tk query` dumps all tickets as newline-delimited JSON and optionally
pipes through a jq filter:

```
tk query                                    # Dump all tickets as JSON
tk query '.type == "epic"'                  # List all epics
tk query '.parent == "<epic-id>"'           # Find children of an epic
```

## Gate tags

Two tags keep a ticket away from agents until a person acts. Nobody hands
a tagged ticket, or one that depends on it, to an agent.

- **`needs-human`**: a person must do or approve the work itself (a check
  only a person can make, a credential, an action outside the repo).
- **`decision`**: the work needs the owner's choice first: behavior or
  wording a user would notice, content, a tuning number, scope, or a
  departure from a design doc. The description states the decision needed,
  what happens today, the options and what each changes, and a
  recommendation. Whoever leads the work asks the owner, one decision at a
  time, notes the answer on the ticket, and removes the tag (or, for a
  ticket that is only the question, closes it and notes the answer on the
  tickets waiting on it).

Tag a ticket `decision` whenever you file one whose right outcome is a
choice rather than a fix. Without the tag, the next agent implements your
recommendation as if it had been approved.

## Rules

- Priority uses integers 0-4 (0=critical, 4=backlog), not words
- Never use `tk edit` — it opens `$EDITOR` which blocks agents
- Use `tk add-note <id> "text"` to append context instead of editing
- Always use `--parent` to add tickets to an epic (membership). Use `tk dep` only for execution ordering. Never substitute `tk dep` for `--parent`.
- `tk dep A B` means "A is blocked until B is done" — it does NOT mean "A belongs to B" or "A was found during B". When in doubt, use `--parent`.
- Add `tk dep A B` only when A needs B's output. Never add one because two tickets touch the same file: the Owns and Touches lines already say that, `tk lanes` keeps such tickets apart, and a dep fixes an order permanently and serializes everything chained to it.
- Tickets are gitignored — no need to commit them
- **Never write inline Python or jq pipelines to filter/sort tickets** — use `tk triage` instead. It handles multi-key sorting, confidence extraction from ticket bodies, and both table and JSON output in a single safe command.
- **Never use `sed` or direct file edits to update ticket fields** — use `tk set <id> --priority N --type T ...` instead. Supports priority, type, status, assignee, parent, and tags in one call.
