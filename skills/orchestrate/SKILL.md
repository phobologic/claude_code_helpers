---
name: orchestrate
description: >
  Build a set of tk tickets in parallel: one agent per ticket, each in its own
  worktree, with this session as the lead that hands out work, checks it,
  merges it and reviews the batch. Use when the user asks to work through an
  epic or several tickets in parallel, to spawn or launch agents for tickets,
  or says "you orchestrate" or "you coordinate".
argument-hint: "<epic-id> | <id> [id ...] [-- guidance]"
---

# Orchestrate

You are the lead. Agents build; you choose what runs, answer their
questions, check what comes back, merge it, and tell the owner what is
true. You write no ticket's code yourself, apart from resolving a merge.

Read `~/.claude/tk.md` if you have not: its ticket format, report format
and gate tags are used here as written.

## 1. Pick the work

```bash
tk lanes <epic or nothing>     # what can run side by side now
tk show-multi <ids>            # read every ticket you will hand out
```

- **Needs you** lines are the owner's. Ask each `decision`, one at a time,
  with what happens today, the options and a recommendation. Note the answer
  on the ticket and on the tickets waiting on it, then clear the tag or
  close it. Leave `needs-human` tickets alone and list them at the end.
- **Format** lines: rewrite a ticket you will run into the full format first
  (`tk add-note` the Owns, Touches, criteria and check). An agent can only
  be as good as its brief, and Owns lines are what keep agents apart.
- Run the **Side by side now** tickets, at most four at once, fewer if
  the project's tests are heavy. Start **Hold** and **Waiting** tickets as
  the ones ahead of them merge. Run `tk lanes` again after every merge.

Note the branch you started on: that is the base. Say which tickets you
are starting and which wait, in two lines, and go. Do not ask first.

## 2. One agent per ticket

Each ticket gets a branch `ticket/<id>` in a worktree `.worktrees/<id>` off
the base: `git branch ticket/<id> <base>`, then `worktree-init <id> . ticket/<id>`
where it is installed (it applies the repo's `.worktreelinks`), else
`git worktree add .worktrees/<id> ticket/<id>`. Then `tk start <id>`.

- **In Herdr** (`$HC_TERMINAL_ID` is set): read `hc --skill` and
  `herdr-app --skill`, open one new tab with a pane per ticket, and start an
  interactive agent in each with `hc run --bg --name <id> --cwd <worktree>`.
  The owner can watch and talk to them there.

  Lay the tab out as a grid, never a row. A split halves the pane it is given,
  so splitting right again and again leaves one wide pane and slivers. Name
  the pane in every split (`herdr-app do pane.split --direction <d> --pane <p>`)
  instead of relying on focus:
  - two tickets: split the first pane right.
  - three or four: split the first pane right, then split each of those two
    panes down (only the left one for three). That is two columns of two.

  Name each pane for a glance: `herdr-app do pane.rename --pane <p> --name
  "<id>: <three or four words of the title>"`. Keep the agent's `hc` name the
  bare ticket id: that is its address for `hc send`, and hc allows only
  `a-z 0-9 - _` there, 32 at most. Name the tab after the batch (the epic's
  title, or what the tickets share).

  A pane closes when its agent ends. For the next ticket, split the largest
  pane left in the tab (down if it is a full column, right if it is a full
  row), so the tab goes back to two columns of two.
- **Otherwise**: one background subagent per ticket with the Agent tool.

The first message is the whole brief. Adapt this:

```
Build ticket <id> in this worktree (branch ticket/<id>, off <base>). Read
CLAUDE.md, then `tk show <id>`: the ticket is your brief.
- Stay inside the files it Owns. In files it Touches, only add. If you need
  to change anything else, do the smallest thing and list it under SHARED.
- Verify the way its Check section says. Use the project's command for work
  on one ticket, not every test, unless the ticket says otherwise.
- Before you report, break each condition you added, one at a time, and see
  a test fail for it. Then look at the result in the running product if the
  ticket has a See step.
- Commit on your branch. Do not merge, push, or start other agents.
- A choice the owner would notice that the ticket does not settle: stop and
  ask me. Do not pick.
- When done or stuck, add the report from ~/.claude/tk.md to the ticket with
  `tk add-note` and send me the same text: DONE, SEEN, NOT CHECKED, DIFFERS,
  SHARED.
```

While they work, pass on what one agent's SHARED line means for another
(a new helper, a changed signature), and answer questions. A question that
is the owner's goes to the owner.

## 3. Check, then merge

For each report, before merging:

1. Read the diff (`git diff <base>...ticket/<id>`), not only the report.
   Check it against the criteria, the Owns lines, and Out of scope.
2. Anything in NOT CHECKED that matters, check yourself or send back.
   Anything in DIFFERS that the owner would notice, ask the owner.
3. Send problems back to the same agent with exact findings. After two
   rounds on the same problem, stop and tell the owner.

Merge one ticket at a time: bring the base into the ticket branch, run the
project's merge check there, then merge into the base with `--no-ff`. In a
conflict on a touched file keep both additions. A conflict on an owned
file means two tickets owned it: resolve it with the agent that knows the
code. Then `tk close <id>`, remove the worktree and the branch, and start
what that merge unblocked.

## 4. Review the batch

When the last ticket is merged:

1. Run the project's full test suite once, in the background.
2. Run `/code-review` on everything the batch changed (`<base at start>..HEAD`).
   It reads the whole change fresh, which no ticket's agent did. Fix what it
   finds that the batch caused, through an agent for anything beyond a few
   lines. File the rest with `tk backlog ensure` as its parent, after a
   `tk backlog find` for a ticket that already covers it.
3. Use the product once through the paths the batch changed, when it has a
   way to be run.

Never push. Report to the owner:

```
Merged: <id> <title>, one per line
Not merged: <id>: <why, and what it needs>
Full suite: <N> pass, <M> fail        Review: <what it found, what was fixed>
Seen working: <what you or an agent watched run>
Not checked: <what nobody has tried>
For you: <decisions, needs-human tickets, anything that differs from a ticket>
Ready to push: <yes, or what stands in the way>
```
