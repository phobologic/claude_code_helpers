---
name: spec
description: >
  Turns a rough idea into a tk epic of tickets cut to be built in parallel.
  Reads the code and design docs first, puts every product decision to the
  user with a recommendation, then writes tickets in the shared ticket format
  with dependencies only where one ticket builds on another.
argument-hint: "[idea description]"
disable-model-invocation: true
model: opus
---

# Spec

Turn the idea in `$ARGUMENTS` (ask for it if empty) into tickets that
several agents can build at once. The user owns every decision they would
notice in the product. You own the engineering, and say what you chose.

Read `~/.claude/tk.md` first: its "Ticket format" section is the shape of
every ticket you write, and "Cutting work so it can run in parallel" is how
to divide the work. This file only adds the order of work around them.

## 1. Read before asking

Read the code the idea touches, the project's CLAUDE.md and its design
docs, and the open tickets on the same area (`tk backlog find <path> <word>`).
Note what they already decide, non-goals included. Then sketch the design:
the pieces, the files each would own, and every point where you had to
pick between options. Those points are your questions.

## 2. Decisions, one at a time

Sort each fork:

- **The owner's**: behavior or wording a user would notice, content, a
  tuning number, scope, a departure from a design doc. Also what is costly
  to undo: a data format, a public interface, a migration, a new dependency.
- **Yours**: file layout, module boundaries, data structures, naming, how it
  is tested within the project's conventions. Decide, and list them.

Say how many owner decisions there are, then ask them **one at a time**,
most consequential first. The user may not know the code, so each one
stands alone:

- the question in a line,
- what the product does today, as a user sees it,
- two to four options and what each changes for the user,
- your recommendation and the reason.

Wait for the answer before the next. An answer that opens a new fork gets
its own question. If the user says to take your recommendations, do, and
mark those decisions "assumed" in the plan. A decision the user wants to
leave open becomes a `decision` ticket in step 4. Never settle one yourself
because the plan needs an answer.

## 3. The plan

Show the plan before creating anything:

- **Goal** and **non-goals**, a line each.
- **Decisions**: the user's answers, then your engineering calls with a
  reason each, then any left open.
- **Tickets**, in the ticket format, grouped by when they can start:
  1. the seam and contract tickets that everything else builds on,
  2. the slices, which own separate files and can all run at once,
  3. the fan-in ticket, if the work needs one.
- **The shape in one line**, such as `A -> {B, C, D, E} -> F`, and how many
  agents the widest step keeps busy.

Before writing the tickets down, list the files each would own, test files
included, and look for any file on more than two lists. That plan is
missing a seam: add the ticket that splits the file or gives it an
extension point, before the slices, so each slice owns a file of its own
and only touches the shared one. If the file cannot be split sensibly,
make those tickets one ticket. If the work is truly serial, say so and do
not force it apart.

Before showing it, hand the plan to a fresh subagent with no other context
and ask it to find: a ticket it could not start from the ticket text alone,
two tickets that own the same file, a consumer whose contract no ticket
produces, a criterion no test or look at the product could show false, and
a product decision the tickets make that the user was not asked. Fix what
it finds, and ask the user any decision it turns up. One round is enough
unless it found a missing ticket.

Then ask: "Create these tickets?" Create nothing before a yes.

## 4. Create the tickets

One epic, every ticket a direct child of it. Run `tk` from the repo root.

```bash
EPIC=$(tk create "<name>" -t epic -p 2 -d "<goal, non-goals, and the decisions made>")
# Each description: Write it to .tmp/spec-<n>-<6 hex>.md, then
T1=$(tk create "<imperative title>" -t task -p 2 --parent $EPIC -d "$(cat .tmp/spec-1-a3f9c1.md)") && rm -f .tmp/spec-1-a3f9c1.md
```

- `tk dep B A` only where B's Consumes names what A Produces.
- Each open decision: `tk create "Decide: <question>" --tags decision --parent $EPIC`,
  with the context, options and recommendation from step 2, and a `tk dep`
  from every ticket that needs the answer. Those tickets say which answer
  their criteria assume.

Finish with `tk lanes $EPIC` and show its output. It must list no "Format"
or "Contended" lines, and "Side by side now" should match the first step of the plan's
shape. A "Hold" line means two tickets own one file: fix the tickets, not
the order.

Then tell the user: `/orchestrate $EPIC` builds it.
