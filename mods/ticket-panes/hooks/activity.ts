import type { EngineInterface, On } from 'claude-code'

import { closePane, field, hc, inFolder, readSide, sidePart, splitPane, text, updateSide } from './herdr'
import type { Pane, Side } from './herdr'
import { notify } from './notify'
import type { Role } from './role'
import { unfinishedRunFor } from './runs'

// The run-activity pane below the side agent (D8): while a /run-tickets run is working on the
// ticket (R2), a pane split down from the side pane runs that run's report for the ticket,
// redrawn every 30 seconds (D14). The noun's open calls `syncActivity` once the side pane for
// the ticket is placed, inside its open lock (E10), so nothing else changes the side-pane record
// meanwhile.

// How often the activity pane's report is drawn again, in seconds (D14).
const WATCH_SECONDS = 30

// ---------- Herdr ----------
// Each call goes through herdr.ts's runners, with their default timeout of 10 s. A failure is only
// that here: the toast names the step that failed (D17), not what Herdr said. Which panes are ours
// is herdr.ts's look alone (E9), through readSide, and every pane this file closes goes through
// herdr.ts's closePane.

// The watch's arguments (1.2's `--ticket` and `--watch`), as its process gets them.
function watchArgs(id: string, runId: string): string[] {
  return ['--ticket', id, '--watch', String(WATCH_SECONDS), runId]
}

// A new pane below the side pane running the watch in the session root, focus left where it was.
// The watch is the pane's own program, given as argv, so nothing is quoted for a shell, and the
// pane closes when the watch ends. Throws `pane split` when the window split nothing or named no
// pane and terminal; a pane it named without its terminal is closed.
async function splitBelow($: EngineInterface, sidePaneId: string, id: string, runId: string): Promise<Pane> {
  const argv = inFolder(await $.session.root(), ['run-tickets-status', ...watchArgs(id, runId)])
  try {
    return await splitPane($, sidePaneId, 'down', argv)
  } catch {
    throw new Error('pane split')
  }
}

// ---------- the watch ----------

// Whether `argv` holds `words` one after another.
function holdsInOrder(argv: readonly unknown[], words: readonly string[]): boolean {
  for (let start = 0; start + words.length <= argv.length; start++) {
    if (words.every((word, at) => argv[start + at] === word)) return true
  }
  return false
}

// Whether the terminal's foreground is still this watch, by `hc get`. hc gives the foreground's
// `argv` as the kernel started it: run-tickets-status starts through its shebang, so its argv may
// be the interpreter, the script's path, then the watch's arguments. A look that fails, or a
// foreground without them (it watches another run), is not this watch.
async function isWatching($: EngineInterface, terminalId: string, id: string, runId: string): Promise<boolean> {
  const ran = await hc($, ['get', terminalId])
  if (text(ran.result, 'state') !== 'live') return false
  const argv = field(field(ran.result, 'foreground'), 'argv')
  return Array.isArray(argv) && holdsInOrder(argv, watchArgs(id, runId))
}

// Opens ticket `id`'s activity pane for run `runId` below the side pane, and records it. A pane
// that cannot be recorded is closed again, and the failure goes on to the toast.
async function openBelow($: EngineInterface, side: Side, id: string, runId: string): Promise<void> {
  const pane = await splitBelow($, side.paneId, id, runId)
  try {
    const activity = { activityPaneId: pane.paneId, activityTerminalId: pane.terminalId, activityTicketId: id }
    await updateSide($, () => ({ ...sidePart(side), ...activity }))
  } catch (error) {
    await closePane($, pane.paneId)
    throw error
  }
}

// Whether the record's activity pane stays as it is: it shows ticket `id` and its foreground is
// still the watch of run `runId`. Another ticket's pane is not looked at.
async function isKept($: EngineInterface, side: Side, id: string, runId: string): Promise<boolean> {
  if (side.activityTerminalId === undefined || side.activityTicketId !== id) return false
  return isWatching($, side.activityTerminalId, id, runId)
}

// The steps of `syncActivity`; what fails throws, its message naming what failed.
async function sync($: EngineInterface, id: string): Promise<void> {
  // The lookup comes first, before Herdr is asked anything: the noun's tests watch it to see this
  // run, and hold it open to test their lock.
  const run = await unfinishedRunFor($, id)
  if ('error' in run) throw new Error(run.error)
  // readSide gives the activity part only whole, and only while that pane is ours (E9): one whose
  // terminal no longer matches is dropped from the record there and never closed. A look Herdr
  // does not answer throws (`herdr-app ls: <reason>`, `hc get: <reason>`) with the record kept,
  // and goes on to the toast.
  const side = await readSide($)
  if (side === undefined) return
  if ('runId' in run && (await isKept($, side, id, run.runId))) return
  if (side.activityPaneId !== undefined) {
    await closePane($, side.activityPaneId)
    await updateSide($, () => sidePart(side))
  }
  if ('runId' in run) await openBelow($, side, id, run.runId)
}

// What a failure says, on one line: the first line of its message.
function whatFailed(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().split('\n')[0] ?? ''
}

// Opens, keeps or closes the activity pane for ticket `id`, once its side pane is placed (D8):
// - In a running run (R2): an activity pane of ours for `id` is kept while `hc get` shows its
//   terminal still running the watch of the run the lookup names now. Otherwise (another ticket,
//   another run after a resume, a watch that was stopped, a look that failed) any activity pane of
//   ours closes, the side pane is split down with a new pane running
//   `run-tickets-status --ticket <id> --watch 30 <run id>`, and the record takes its pane,
//   terminal and ticket.
// - In none: any activity pane of ours closes and the record's activity fields are cleared.
// - When the lookup fails, nothing else is asked or changed. When the new pane can't be split, no
//   activity pane is recorded. Either way `no run activity for <id>: <what failed>` is toasted
//   (D17): the lookup's error or `pane split`.
// - With no side pane on record, or one no longer ours, there is nothing to open one below.
// It never throws, since the noun's open takes a throw as its side pane failing (D13): anything
// else that fails is toasted the same way, by its first line. The side pane is left as it is.
export async function syncActivity($: EngineInterface, id: string): Promise<void> {
  try {
    await sync($, id)
  } catch (error) {
    notify($, `no run activity for ${id}: ${whatFailed(error)}`)
  }
}

// This module's hooks, registered by register.tsx. None: the noun's open calls syncActivity.
export function registerActivity(on: On): void {}

// This module's ready step: register.tsx's `runReady` calls it once per load, when the role is
// first known. It has nothing to start.
export async function activityReady($: EngineInterface, known: Role): Promise<void> {}
