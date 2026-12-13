import type { EngineInterface, ProcessRunResult } from 'claude-code'

import { notify } from './notify'
import { role } from './role'
import { recordedSession } from './sessions'
import { ticketsDir } from './tickets'

// Herdr's side of a main session in Herdr (R4): the side-pane record, and starting and ending the
// Claude agent in the side pane; and, for the side session itself, closing its activity pane as it
// ends (`closeOwnPanes`). Herdr is two programs: herdr-core (`hc`), which runs terminals and
// reports each one's state, and herdr-app, the window that shows them in panes. This file holds
// the mod's one runner for each, `hc` and `app`, and their answer readers `field` and `text`:
// route.ts, switch.ts and activity.ts call Herdr through them too, so every file reads the same
// answer the same way. Every call goes through `$.process.run` with a timeout of its own.
// - `hc <args> --json` answers JSON on stdout, and on failure exits non-zero (3: not found) with
//   `{ error: { kind, message } }` on stderr.
// - `herdr-app ls` and `herdr-app do <command> <json>` answer JSON on stdout, and on failure exit 1
//   with `{ error: "<message>" }` on stdout.
// A pane runs its program directly (no shell around it), so a pane whose program ends closes by
// itself: the side pane when its Claude exits, the activity pane when its watch stops.

// How long a call may run. `hc wait` for a starting agent waits up to 30 s of its own, and the
// exit's `hc wait` up to 10 s, so each gets more than that.
const CALL_MS = 10_000
const WAIT_MS = 15_000
const START_MS = 45_000
// After `/exit`: how many times the terminal is checked for having ended, and the wait between two
// checks. Nine waits at most, so 4.5 s of the hook's own time (E5, K6).
const EXIT_CHECKS = 10
const EXIT_CHECK_GAP_MS = 500
// `/exit` and Enter, as `hc keys` names them (checked live, hc 0.1.23).
const EXIT_KEYS = ['/', 'e', 'x', 'i', 't', 'enter']
// The side pane's share of the tab's width, and the fewest columns it is cut to. herdr-app's split
// halves the pane and takes no ratio, and its resize moves a border by pixels while hc reports
// columns: so the border moves PROBE_PX, the columns that moved give the pixels per column, and it
// moves the rest of the way (as myhome's task-board mod does).
const SIDE_PANE_SHARE = 0.3
const MIN_COLS = 44
const PROBE_PX = 120
// Columns as the core reports them lag a split or a resize: they are read until both terminals
// show the same widths twice running, at most COL_READS times, COL_GAP_MS apart.
const COL_READS = 20
const COL_GAP_MS = 60
// Each call the side session makes as it ends. The whole `session.end` chain shares one short
// bound (1.5 s by default).
const END_MS = 400
// The label that names a side agent's terminal (E3); `hc ls --label` finds it by this.
export const AGENT_LABEL = 'ticket-panes.agent'

// The side-pane record (E9), kept in `$.store` under `side:<the main session's hc terminal>`: the
// side pane with the terminal it shows, its agent's name and, while there is one, the
// run-activity pane below it with its terminal and the ticket it shows.
export type SideRecord = {
  ticketId: string
  paneId: string
  paneTerminalId: string
  agentName: string
  activityPaneId?: string
  activityTerminalId?: string
  activityTicketId?: string
}

// The record as `readSide` found it in Herdr: the parts no longer ours dropped, and whether the
// side agent is live in its pane.
export type Side = SideRecord & { sideAgentLive: boolean }

// What `launch` placed: the side pane, and `waiting` when Claude started on a question there.
export type Launched = { paneId: string; waiting?: boolean }

// Opening the side pane failed at `step` (`pane split`, `agent start`, ...); the message names the
// step and what Herdr said.
export class SidePaneError extends Error {
  readonly step: string

  constructor(step: string, reason: string) {
    super(`${step}: ${reason}`)
    this.name = 'SidePaneError'
    this.step = step
  }
}

export type Pane = { paneId: string; terminalId: string }
type Activity = Required<Pick<SideRecord, 'activityPaneId' | 'activityTerminalId' | 'activityTicketId'>>
// A call's answer: its result, or the code it gave (when it gave one) and why it failed. A failed
// call has no result, so a reader of one finds nothing there.
export type Ran = { isOk: true; result: unknown } | { isOk: false; result?: undefined; code?: string; reason: string }

const SIDE_FIELDS = ['ticketId', 'paneId', 'paneTerminalId', 'agentName'] as const
const ACTIVITY_FIELDS = ['activityPaneId', 'activityTerminalId', 'activityTicketId'] as const

// ---------- reading answers ----------

// `value[key]` when `value` is an object, else undefined.
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

// `value[key]` when it is a string, else undefined.
export function text(value: unknown, key: string): string | undefined {
  const found = field(value, key)
  return typeof found === 'string' ? found : undefined
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

function firstLine(output: string): string {
  return output.trim().split('\n')[0] ?? ''
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runOf($: EngineInterface, argv: string[], timeoutMs: number): Promise<ProcessRunResult | string> {
  try {
    return await $.process.run(argv, { timeoutMs })
  } catch (error) {
    return messageOf(error) // the program is missing, or ran past its time
  }
}

// Runs `hc <args> --json` with a timeout of `timeoutMs` (10 s unless given), and gives its answer:
// the whole JSON it printed as the result, or its error's kind as the code.
export async function hc($: EngineInterface, args: readonly string[], timeoutMs: number = CALL_MS): Promise<Ran> {
  const out = await runOf($, ['hc', ...args, '--json'], timeoutMs)
  if (typeof out === 'string') return { isOk: false, reason: out }
  if (out.exitCode === 0) return { isOk: true, result: parsed(out.stdout) }
  const error = field(parsed(out.stderr), 'error')
  const reason = text(error, 'message') ?? (firstLine(out.stderr) || `exit status ${out.exitCode}`)
  return { isOk: false, code: text(error, 'kind'), reason }
}

// Runs `herdr-app <args>` with a timeout of `timeoutMs` (10 s unless given), and gives its answer.
export async function app($: EngineInterface, args: readonly string[], timeoutMs: number = CALL_MS): Promise<Ran> {
  const out = await runOf($, ['herdr-app', ...args], timeoutMs)
  if (typeof out === 'string') return { isOk: false, reason: out }
  const answer = parsed(out.stdout)
  const error = text(answer, 'error')
  if (out.exitCode === 0 && error === undefined) return { isOk: true, result: answer }
  return { isOk: false, reason: error ?? (firstLine(out.stderr) || firstLine(out.stdout) || `exit status ${out.exitCode}`) }
}

// Runs one herdr-app command, its arguments as one JSON object.
export async function appDo($: EngineInterface, command: string, args: Record<string, unknown>, timeoutMs?: number): Promise<Ran> {
  return app($, ['do', command, JSON.stringify(args)], timeoutMs)
}

// Closes a pane, which ends its terminal, as best it can: when the close fails (the pane is
// already gone, say) there is nothing more to do.
export async function closePane($: EngineInterface, paneId: string, timeoutMs: number = CALL_MS): Promise<void> {
  await appDo($, 'pane.close', { pane: paneId }, timeoutMs)
}

// ---------- the window ----------

// Which pane shows each terminal in the window, by `herdr-app ls`, or the SidePaneError naming why
// it could not be read (the window is closed, say).
export async function layout($: EngineInterface, timeoutMs: number = CALL_MS): Promise<Map<string, string> | SidePaneError> {
  const ran = await app($, ['ls'], timeoutMs)
  if (!ran.isOk) return new SidePaneError('herdr-app ls', ran.reason)
  const spaces = field(ran.result, 'spaces')
  if (!Array.isArray(spaces)) return new SidePaneError('herdr-app ls', 'herdr-app gave no answer it could read')
  const panes = new Map<string, string>()
  for (const space of spaces) {
    const tabs = field(space, 'tabs')
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      const terminals = field(tab, 'terminals')
      for (const entry of Array.isArray(terminals) ? terminals : []) {
        const terminal = text(entry, 'terminal')
        const pane = text(entry, 'pane')
        if (terminal !== undefined && pane !== undefined) panes.set(terminal, pane)
      }
    }
  }
  return panes
}

// Whether the window shows `terminal` in a pane. A session whose terminal no window shows (the
// window is closed, the terminal is only attached with `hc attach`, or it runs on a machine with
// no herdr-app) is outside Herdr for the side pane (D9): a click opens the read-only pane quietly.
export async function isShown($: EngineInterface, terminal: string): Promise<boolean> {
  const panes = await layout($)
  return !(panes instanceof SidePaneError) && panes.has(terminal)
}

// The pane showing `terminal`, or undefined when no pane does. Throws the layout's SidePaneError.
export async function paneOf($: EngineInterface, terminal: string): Promise<string | undefined> {
  const panes = await layout($)
  if (panes instanceof SidePaneError) throw panes
  return panes.get(terminal)
}

// ---------- looks ----------

// What a look in Herdr found: `yes`, `no`, or, when Herdr gave no answer of its own, the
// SidePaneError that names the look's step and why.
export type Look = 'yes' | 'no' | SidePaneError

// Whether a look found yes. Only Herdr's own answers decide (E9): a look Herdr did not answer
// throws its SidePaneError, so nothing is closed, focused or dropped on a guess.
export function isYes(look: Look): boolean {
  if (look instanceof SidePaneError) throw look
  return look === 'yes'
}

// A recorded pane is ours only while the window shows the terminal it had in it (E9). It is not
// ours when the window shows another terminal there or no such pane.
export async function isOurs($: EngineInterface, paneId: string, terminalId: string, timeoutMs: number = CALL_MS): Promise<Look> {
  const panes = await layout($, timeoutMs)
  if (panes instanceof SidePaneError) return panes
  return panes.get(terminalId) === paneId ? 'yes' : 'no'
}

// One terminal as `hc get` shows it, or undefined when hc says it is not found. Throws a
// SidePaneError (`hc get`) on any other failure.
async function terminalInfo($: EngineInterface, terminal: string, timeoutMs: number = CALL_MS): Promise<unknown> {
  const ran = await hc($, ['get', terminal], timeoutMs)
  if (ran.isOk && text(ran.result, 'state') === undefined) throw new SidePaneError('hc get', 'hc gave no answer it could read')
  if (ran.isOk) return ran.result
  if (ran.code === 'not_found') return undefined
  throw new SidePaneError('hc get', ran.reason)
}

// The agent is live only while its terminal is live and still carries its name (E3).
async function isAgentLive($: EngineInterface, name: string, terminal: string): Promise<Look> {
  try {
    const info = await terminalInfo($, terminal)
    return text(info, 'state') === 'live' && text(field(info, 'labels'), AGENT_LABEL) === name ? 'yes' : 'no'
  } catch (error) {
    return error instanceof SidePaneError ? error : new SidePaneError('hc get', messageOf(error))
  }
}

// ---------- the record ----------

// The main session's own hc terminal (R4): the record is kept under it, and side panes split from
// the pane that shows it.
async function mainTerminal($: EngineInterface): Promise<string> {
  const { hcTerminalId } = await role($)
  if (hcTerminalId === undefined) throw new SidePaneError('herdr terminal', 'this session is not in a Herdr terminal')
  return hcTerminalId
}

async function sideKey($: EngineInterface): Promise<string> {
  return `side:${await mainTerminal($)}`
}

// `fields` of `value` when every one of them is a string, else undefined.
function picked(value: unknown, fields: readonly string[]): Record<string, string> | undefined {
  const found: Record<string, string> = {}
  for (const key of fields) {
    const got = text(value, key)
    if (got === undefined) return undefined
    found[key] = got
  }
  return found
}

function activityOf(value: unknown): Activity | undefined {
  return picked(value, ACTIVITY_FIELDS) as Activity | undefined
}

// The record in `value` with only its own fields, or undefined when its side part is not whole.
// The activity part is kept only whole.
function recordOf(value: unknown): SideRecord | undefined {
  const side = picked(value, SIDE_FIELDS) as SideRecord | undefined
  return side === undefined ? undefined : { ...side, ...activityOf(value) }
}

// The record without its activity part: what stays when its activity pane goes.
export function sidePart(record: SideRecord): SideRecord {
  const { ticketId, paneId, paneTerminalId, agentName } = record
  return { ticketId, paneId, paneTerminalId, agentName }
}

// The side-pane record with each pane checked in the window (E9), or undefined when there is none
// or its side pane is no longer ours. A pane that is not ours is dropped from the record and never
// closed; but when the side pane goes, the activity pane below it is closed while it is still
// ours. `sideAgentLive` is true only when hc also shows the agent's terminal live. A look Herdr
// does not answer throws its SidePaneError before the record is written or any pane closed, so a
// hiccup loses nothing.
export async function readSide($: EngineInterface): Promise<Side | undefined> {
  const key = await sideKey($)
  const record = recordOf(await $.store.get(key))
  if (record === undefined) return undefined
  const isSideOurs = isYes(await isOurs($, record.paneId, record.paneTerminalId))
  const activity = activityOf(record)
  const ourActivity =
    activity !== undefined && isYes(await isOurs($, activity.activityPaneId, activity.activityTerminalId)) ? activity : undefined
  if (!isSideOurs) {
    if (ourActivity !== undefined) await closePane($, ourActivity.activityPaneId)
    await $.store.delete(key)
    return undefined
  }
  const sideAgentLive = isYes(await isAgentLive($, record.agentName, record.paneTerminalId))
  let kept = record
  if (activity !== undefined && ourActivity === undefined) {
    kept = sidePart(record)
    await $.store.set(key, kept)
  }
  return { ...kept, sideAgentLive }
}

// Writes the side-pane record that `change` makes of the stored one (undefined when there is
// none), keeping only the record's own fields; undefined, or a record whose side part is not
// whole, removes it. Resolves what was written.
export async function updateSide(
  $: EngineInterface,
  change: (side: SideRecord | undefined) => SideRecord | undefined,
): Promise<SideRecord | undefined> {
  const key = await sideKey($)
  const next = recordOf(change(recordOf(await $.store.get(key))))
  if (next === undefined) await $.store.delete(key)
  else await $.store.set(key, next)
  return next
}

// ---------- names ----------

// E3: `tp-` and the ticket id, lowercased, anything outside `[a-z0-9_-]` made `-`, cut to 32
// characters. It is the value of the side agent's AGENT_LABEL.
export function agentName(id: string): string {
  return `tp-${id}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .slice(0, 32)
}

// ---------- splitting ----------

// The argv that starts `command` in folder `cwd`: a shell that changes folder and then becomes the
// command, so the pane runs the command itself and closes when it ends.
export function inFolder(cwd: string, command: readonly string[]): string[] {
  return ['/bin/sh', '-c', 'cd -- "$0" && exec "$@"', cwd, ...command]
}

// The pane the window's keyboard focus is in, by `herdr-app status`, or undefined when it can't
// say.
async function focusedPane($: EngineInterface): Promise<string | undefined> {
  return text((await app($, ['status'])).result, 'focused_pane')
}

// A new pane split `direction` of pane `from` running `argv`. herdr-app focuses the new pane
// (checked live), so focus goes back to the pane that had it, best effort. Throws a SidePaneError
// (`pane split`) when the window split nothing or named no pane and terminal; a pane it named
// without its terminal is closed.
export async function splitPane($: EngineInterface, from: string, direction: 'right' | 'down', argv: readonly string[]): Promise<Pane> {
  const focused = await focusedPane($)
  const ran = await appDo($, 'pane.split', { direction, pane: from, argv })
  if (!ran.isOk) throw new SidePaneError('pane split', ran.reason)
  const paneId = text(ran.result, 'pane')
  const terminalId = text(ran.result, 'terminal')
  if (focused !== undefined && focused !== paneId) await appDo($, 'pane.focus', { pane: focused })
  if (paneId !== undefined && terminalId !== undefined) return { paneId, terminalId }
  if (paneId !== undefined) await closePane($, paneId)
  throw new SidePaneError('pane split', 'herdr-app named no pane and terminal')
}

async function cols($: EngineInterface, terminal: string): Promise<number | undefined> {
  const ran = await hc($, ['get', terminal])
  const found = field(ran.result, 'cols')
  return typeof found === 'number' ? found : undefined
}

// Both terminals' widths once they read the same twice running (and, given `movedFrom`, the first
// has moved from it); the last widths read when they never settle.
async function settledCols($: EngineInterface, a: string, b: string, movedFrom?: number): Promise<[number, number] | undefined> {
  let last: [number, number] | undefined
  for (let read = 0; read < COL_READS; read++) {
    const [ca, cb] = [await cols($, a), await cols($, b)]
    const now: [number, number] | undefined = ca !== undefined && cb !== undefined ? [ca, cb] : undefined
    const hasMoved = movedFrom === undefined || now?.[0] !== movedFrom
    if (now !== undefined && hasMoved && last !== undefined && now[0] === last[0] && now[1] === last[1]) return now
    last = now
    await $.clock.sleep(COL_GAP_MS)
  }
  return last
}

// Narrows `side`, just split right of `main`, to SIDE_PANE_SHARE of their width, at least
// MIN_COLS. Best effort: a width that cannot be read, or a border that did not move, leaves the
// pane as it is.
async function narrow($: EngineInterface, side: Pane, mainTerminalId: string): Promise<void> {
  const [s0, m0] = (await settledCols($, side.terminalId, mainTerminalId)) ?? []
  if (s0 === undefined || m0 === undefined) return
  const target = Math.max(MIN_COLS, Math.round((s0 + m0) * SIDE_PANE_SHARE))
  if (s0 <= target) return
  if (!(await appDo($, 'pane.resize', { direction: 'right', pane: side.paneId, px: PROBE_PX })).isOk) return
  const [s1] = (await settledCols($, side.terminalId, mainTerminalId, s0)) ?? []
  if (s1 === undefined || s1 >= s0 || s1 === target) return
  // The probe can overshoot a pane only a little wider than its target: then the border moves back.
  const px = Math.round(Math.abs(s1 - target) * (PROBE_PX / (s0 - s1)))
  await appDo($, 'pane.resize', { direction: s1 > target ? 'right' : 'left', pane: side.paneId, px })
}

// ---------- launching ----------

// E7: a new session id from uuidgen, lowercased as Claude Code writes its own.
async function newSessionId($: EngineInterface): Promise<string> {
  const out = await runOf($, ['/usr/bin/uuidgen'], CALL_MS)
  if (typeof out === 'string') throw new SidePaneError('uuidgen', out)
  if (out.exitCode !== 0) throw new SidePaneError('uuidgen', firstLine(out.stderr) || `exit status ${out.exitCode}`)
  return out.stdout.trim().toLowerCase()
}

async function isFolder($: EngineInterface, path: string): Promise<boolean> {
  try {
    return (await $.fs.stat(path)).kind === 'dir'
  } catch {
    return false
  }
}

// E8: the variables the side pane's Claude starts with, as `env` takes them. TICKET_PANES_CWD is
// the folder the pane starts in: the root of the pane's own Claude. role.ts (R4) uses it, with
// whether a session draws anywhere, to tell that Claude apart from any `claude` a hook or tool
// starts from the pane, which inherits these variables. CLAUDE_SIDE_SESSION is the shared
// convention for any session another tool opens beside the main one: it names the opener, and
// mods with whole-repo prompts (project-nudge) stay quiet where it is set. Herdr starts a pane's
// program with the core's environment, not this session's, so each one goes in here.
async function paneEnv($: EngineInterface, id: string, dir: string, cwd: string): Promise<string[]> {
  const env = [`TICKET_PANES_TICKET=${id}`, `TICKETS_DIR=${dir}`, `TICKET_PANES_CWD=${cwd}`, 'CLAUDE_SIDE_SESSION=ticket-panes']
  const pluginDirs = await $.env.get('CLAUDE_CODE_PLUGIN_DIRS')
  if (pluginDirs) env.push(`CLAUDE_CODE_PLUGIN_DIRS=${pluginDirs}`)
  return env
}

// Where a side pane splits from and what it runs, but for the session arguments.
type Split = { mainTerminalId: string; cwd: string; env: string[]; name: string }

// How a start went: `ok`, `waiting` (Claude started on a question, folder trust say), or the
// reason it failed: the terminal ended, or never said it was ready.
type Start = 'ok' | 'waiting' | { failed: string }

// Splits a pane right of the main session's and starts Claude in it with `session` (its session
// arguments): labels its terminal with the agent's name (E3), narrows the pane, and waits for
// Claude to be ready or to ask a question.
async function startSide($: EngineInterface, split: Split, session: readonly string[], id: string): Promise<{ pane: Pane; start: Start }> {
  const from = await paneOf($, split.mainTerminalId)
  if (from === undefined) throw new SidePaneError('herdr pane', 'no pane shows this session')
  const argv = inFolder(split.cwd, ['env', ...split.env, 'claude', ...session, '-n', `ticket ${id}`])
  const pane = await splitPane($, from, 'right', argv)
  // A label hc refuses (the terminal already ended, as when a resume fails at once) is a start that
  // failed: the caller closes the pane, or retries a resume (E13).
  const labeled = await hc($, ['label', pane.terminalId, `${AGENT_LABEL}=${split.name}`])
  if (!labeled.isOk) return { pane, start: { failed: `hc label: ${labeled.reason}` } }
  await narrow($, pane, split.mainTerminalId)
  await hc($, ['wait', pane.terminalId, '--timeout', '30'], START_MS)
  return { pane, start: await startOf($, pane.terminalId) }
}

// What the terminal says after the wait for its start. Only a terminal that ended is a start that
// failed: a live one not yet ready (the wait ended early, on a message to this session say) is
// left to come up, as one that started.
async function startOf($: EngineInterface, terminal: string): Promise<Start> {
  let info: unknown
  try {
    info = await terminalInfo($, terminal)
  } catch (error) {
    return { failed: messageOf(error) }
  }
  if (info === undefined) return { failed: 'its terminal is gone' }
  if (text(info, 'state') !== 'live') return { failed: `claude exited (status ${String(field(info, 'exit_code') ?? 'unknown')})` }
  return text(field(info, 'status'), 'state') === 'blocked' ? 'waiting' : 'ok'
}

// Records `pane` as ticket `id`'s side pane. A new pane has no activity pane below it yet, so any
// activity part stored before goes.
async function keepRecord($: EngineInterface, id: string, pane: Pane, name: string): Promise<void> {
  await updateSide($, () => ({ ticketId: id, paneId: pane.paneId, paneTerminalId: pane.terminalId, agentName: name }))
}

// The answer for a start that went through: at once, or waiting on the question Claude started on
// (D15).
function placed($: EngineInterface, id: string, pane: Pane, start: Start): Launched {
  if (start === 'ok') return { paneId: pane.paneId }
  notify($, `${id} needs an answer in the side pane`)
  return { paneId: pane.paneId, waiting: true }
}

// Before the E13 retry: the recorded activity pane closes first while it is still ours, and the
// record goes, since neither pane stays. A look Herdr does not answer leaves the activity pane
// open, as one not ours.
async function dropRecord($: EngineInterface): Promise<void> {
  const key = await sideKey($)
  const activity = activityOf(recordOf(await $.store.get(key)))
  if (activity !== undefined && (await isOurs($, activity.activityPaneId, activity.activityTerminalId)) === 'yes') {
    await closePane($, activity.activityPaneId)
  }
  await $.store.delete(key)
}

// E13: the recorded conversation did not start. Its pane closes and a fresh one starts a new
// conversation (D18).
async function startOver($: EngineInterface, id: string, split: Split, failed: Pane): Promise<Launched> {
  await dropRecord($)
  await closePane($, failed.paneId)
  const sessionId = await newSessionId($)
  const { pane, start } = await startSide($, split, ['--session-id', sessionId], id)
  if (typeof start === 'object') {
    await closePane($, pane.paneId)
    throw new SidePaneError('agent start', start.failed)
  }
  notify($, `${id}: earlier conversation not found; started a new one`)
  await keepRecord($, id, pane, split.name)
  return placed($, id, pane, start)
}

// Opens ticket `id`'s side agent (E7, E8, E13) in a new pane split right of the main session's.
// It resumes the conversation R3 recorded for the ticket, in its recorded folder when that is
// still there (else the session root), or starts a new one, and records the pane (E9). It never
// writes R3.
// - Claude started on a question: the pane stays and is recorded, and the person is told it needs
//   an answer (D15); resolves with `waiting`.
// - Any other failure of a resume: E13, a new conversation in a fresh pane.
// - Any other failure: the pane this call split is closed, nothing is recorded, and it throws a
//   SidePaneError naming the step.
export async function launch($: EngineInterface, id: string): Promise<Launched> {
  const mainTerminalId = await mainTerminal($)
  const dir = await ticketsDir($)
  if (dir === undefined) throw new SidePaneError('tickets dir', 'no tickets dir for this session')
  const recorded = await recordedSession($, dir, id)
  const cwd = recorded !== undefined && (await isFolder($, recorded.cwd)) ? recorded.cwd : await $.session.root()
  const split: Split = { mainTerminalId, cwd, env: await paneEnv($, id, dir, cwd), name: agentName(id) }
  // A new session id comes before the split, so a uuidgen failure leaves nothing to close.
  const session = recorded === undefined ? ['--session-id', await newSessionId($)] : ['--resume', recorded.sessionId]
  const { pane, start } = await startSide($, split, session, id)
  if (typeof start !== 'object') {
    await keepRecord($, id, pane, split.name)
    return placed($, id, pane, start)
  }
  if (recorded !== undefined) return startOver($, id, split, pane)
  await closePane($, pane.paneId)
  throw new SidePaneError('agent start', start.failed)
}

// ---------- exiting ----------

// The agent's hc status (`idle`, `done`, `working`, `blocked` or `error`), or undefined when hc
// shows no such live terminal or no status.
export async function agentStatus($: EngineInterface, terminal: string): Promise<string | undefined> {
  const ran = await hc($, ['get', terminal])
  if (text(ran.result, 'state') !== 'live') return undefined
  return text(field(ran.result, 'status'), 'state')
}

// E6: `idle` and `done` are idle; anything else, a status that could not be read included, is
// busy.
export function isIdle(status: string | undefined): boolean {
  return status === 'idle' || status === 'done'
}

async function isLive($: EngineInterface, terminal: string): Promise<boolean> {
  const ran = await hc($, ['get', terminal])
  return text(ran.result, 'state') === 'live'
}

// Waits for the terminal to end: up to 10 checks, 500 ms apart. A check that fails ends the wait.
async function waitForExit($: EngineInterface, terminal: string): Promise<void> {
  for (let check = 1; await isLive($, terminal); check++) {
    if (check === EXIT_CHECKS) return
    await $.clock.sleep(EXIT_CHECK_GAP_MS)
  }
}

// E5: ends the side agent in `terminal` and closes its pane. A busy agent is interrupted and
// waited for first; then `ctrl+c` clears what was typed, `/exit` ends Claude (its pane closes
// with it, a few seconds later), and the pane is closed once the terminal has ended, or after the
// last check. A step that fails is passed over: the pane closes either way.
export async function exitAgent($: EngineInterface, terminal: string, paneId: string): Promise<void> {
  if (!isIdle(await agentStatus($, terminal))) {
    await hc($, ['keys', terminal, 'esc'])
    await hc($, ['wait', terminal, '--timeout', '10'], WAIT_MS)
  }
  await hc($, ['keys', terminal, 'ctrl+c'])
  // Typed as keys: `hc send` would wait up to a minute on a draft the person left in the pane.
  await hc($, ['keys', terminal, ...EXIT_KEYS])
  await waitForExit($, terminal)
  await closePane($, paneId)
}

// The whole activity parts of the records whose side terminal is `terminal`. The side session does
// not know the main session's terminal the record is kept under, so it looks through every `side:`
// record. A record whose main session ended unclicked stays in the store: so every record naming
// this terminal counts, and only the window's look (E9) says which activity pane is ours.
async function activitiesOver($: EngineInterface, terminal: string): Promise<Activity[]> {
  const found: Activity[] = []
  for (const key of await $.store.keys()) {
    if (!key.startsWith('side:')) continue
    const record = recordOf(await $.store.get(key))
    const activity = record?.paneTerminalId === terminal ? activityOf(record) : undefined
    if (activity !== undefined) found.push(activity)
  }
  return found
}

// The side session's activity pane as the person leaves its Claude (`/exit`, ctrl+c, ctrl+d),
// while that is ours (E9; one window look for all the records naming this terminal). The side
// pane itself closes when this process ends. The record is only read: the main session may be
// writing it (a switch), and its next `readSide` drops a record whose side pane is gone. It never
// throws: a store that cannot be read leaves the activity pane to that `readSide`, and a close of a
// pane already gone or a look Herdr does not answer is passed over.
export async function closeOwnPanes($: EngineInterface, terminal: string): Promise<void> {
  // The runners, and so layout and closePane, never throw; only the store can.
  const activities = await activitiesOver($, terminal).catch((): Activity[] => [])
  if (activities.length === 0) return
  const panes = await layout($, END_MS)
  if (panes instanceof SidePaneError) return
  for (const { activityPaneId, activityTerminalId } of activities) {
    if (panes.get(activityTerminalId) === activityPaneId) await closePane($, activityPaneId, END_MS)
  }
}
