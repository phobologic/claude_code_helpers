---
name: herdr
description: Run, read, message and wait on terminals and coding agents in Herdr (herdr-core, CLI `hc`), and arrange the Herdr app window (`herdr-app`). Use when the user mentions Herdr or hc, asks to send something to the agent in another terminal or repo, or asks to start, watch or talk to an agent or program in a terminal that stays alive.
---

# Herdr

Herdr is two programs. **herdr-core** (`hc`) runs terminals and the agents in
them, and keeps them alive when the window closes. **herdr-app** is the desktop
window that shows them in spaces, tabs and panes. The older `herdr` CLI (the
TUI, with `HERDR_ENV` and `herdr agent ...`) is a different program; don't use
its commands here.

Each tool prints its own current manual. Read it before acting, every time:
the manual follows the installed version, so anything summarized here could
be out of date.

1. Check that you're in a Herdr terminal: `echo "$HC_TERMINAL_ID"` prints your
   address (like `t2x`). If it's empty and `command -v hc` finds nothing, say
   Herdr isn't available here and stop.
2. Run `hc --skill` and follow it for anything about terminals and agents:
   listing them (`hc ls --table`), starting one, sending text, reading output,
   waiting.
3. Run `herdr-app --skill` too, but only to change what the person sees in
   the window (spaces, tabs, layout, focus).

To find the agent working in a repo, `hc ls --table` shows each terminal's
space and tab, and `hc get <t>` shows its foreground program's `cwd`.

Never end a terminal you didn't start (`hc kill`, `hc rm`) unless the user
asks you to, and never stop the server (`hc server stop`).
