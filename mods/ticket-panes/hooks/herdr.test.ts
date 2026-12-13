import type { EngineInterface, FsStat, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { SidePaneError, agentName, agentStatus, closeOwnPanes, exitAgent, isIdle, isShown, launch, readSide, updateSide } from './herdr'
import type { Side, SideRecord } from './herdr'
import { HerdrWorld, NEW_ID, PX_PER_COL } from './herdr-world'
import type { Failure, FakeTerminal, WorldInit } from './herdr-world'
import { forgetRole } from './role'
import { recordSession } from './sessions'
import { decideSwitch, forgetSwitch } from './switch'

// herdr.ts is called by no hook of this task, and a test's own `$` has no env, store, fs or clock,
// so its functions run against a stand-in `$` (as core.test.ts does) whose `process.run` is the
// shared fake Herdr (herdr-world.ts): hc's terminals and herdr-app's panes. Module variables carry
// over from test to test, so each stand-in starts the role over and gives TICKETS_DIR.
//
// The main session runs in terminal t1, shown in pane p1, 200 columns wide unless a test says
// otherwise. A split takes the next number above every id in the world, so the first side pane is
// p2 showing t2.

const MAIN = 't1'
const KEY = `side:${MAIN}`
const DIR = '/repo/.tickets'
const WORKTREE = '/repo/.worktrees/w1'
const ENV: Record<string, string> = { HC_TERMINAL_ID: MAIN, TICKETS_DIR: DIR }
const STARTED_OVER = 'x-ab12: earlier conversation not found; started a new one'
const NEEDS_ANSWER = 'x-ab12 needs an answer in the side pane'
const LABEL = 'ticket-panes.agent=tp-x-ab12'

const RECORD: SideRecord = { ticketId: 'x-ab12', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-ab12' }
const WITH_ACTIVITY: SideRecord = { ...RECORD, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' }

const BOOM: Failure = { kind: 'server', message: 'herdr failed (faked)' }

type Fake = {
  env?: Record<string, string>
  root?: string
  folders?: string[]
  files?: string[]
  store?: Record<string, unknown>
  // The Herdr world; the main terminal and its pane alone unless given.
  world?: WorldInit
}

function written(exitCode: number, stdout: string, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

// A world with the main session's terminal and pane, and `more` of each.
function mainWorld(init: WorldInit = {}, mainCols = 200): WorldInit {
  return {
    ...init,
    terminals: { [MAIN]: { cols: mainCols }, ...init.terminals },
    panes: { p1: MAIN, ...init.panes },
  }
}

function fake(given: Fake = {}) {
  forgetRole()
  const world = new HerdrWorld(given.world ?? mainWorld())
  const seen = { toasts: [] as string[], slept: [] as number[], writes: [] as string[] }
  const store = new Map<string, unknown>(Object.entries(given.store ?? {}))
  const $ = {
    env: { get: async (name: string) => (given.env ?? ENV)[name] },
    session: { root: async () => given.root ?? '/repo' },
    fs: {
      stat: async (path: string): Promise<FsStat> => {
        if (given.folders?.includes(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false }
        if (given.files?.includes(path)) return { kind: 'file', size: 0, mtimeMs: 0, isLink: false }
        throw new Error(`ENOENT: no such file or directory, stat '${path}'`)
      },
    },
    clock: {
      now: async () => 0,
      sleep: async (ms: number) => {
        seen.slept.push(ms)
      },
    },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        seen.writes.push(`set ${key}`)
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
      delete: async (key: string) => {
        seen.writes.push(`delete ${key}`)
        store.delete(key)
      },
      keys: async () => [...store.keys()],
    },
    state: {
      get: async () => ({ value: undefined, version: 0 }),
      set: async () => ({ isSet: true, version: 1 }),
    },
    ui: {
      toast: (text: string) => {
        seen.toasts.push(text)
      },
      log: () => {},
    },
    process: {
      run: async (argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> =>
        (await world.run(argv, init)) ?? written(127, '', `${argv[0]}: not faked\n`),
    },
  }
  return { $: $ as unknown as EngineInterface, seen, store, world }
}

type Stand = ReturnType<typeof fake>

// Makes the `n`th call (counted from 1) that `matches` answer `out` (or reject with it, when it is
// an Error) in place of the world, recorded among the world's calls all the same. `out` undefined
// for a count leaves that call to the world.
function override(f: Stand, matches: (argv: readonly string[]) => boolean, out: (n: number) => ProcessRunResult | Error | undefined): void {
  const run = f.$.process.run
  let n = 0
  f.$.process.run = async (argv, init) => {
    if (matches(argv)) {
      const given = out(++n)
      if (given !== undefined) {
        f.world.runs.push([...argv])
        f.world.timeouts.push(init?.timeoutMs)
        if (given instanceof Error) throw given
        return given
      }
    }
    return run(argv, init)
  }
}

const isAppLs = (argv: readonly string[]) => argv[0] === 'herdr-app' && argv[1] === 'ls'
const isSplit = (argv: readonly string[]) => argv[0] === 'herdr-app' && argv[2] === 'pane.split'

// The steps without the narrowing: the column reads and resizes between a label and the wait.
function coarse(f: Stand): string[] {
  let isNarrowing = false
  const kept: string[] = []
  for (const step of f.world.steps()) {
    if (step.startsWith('hc label')) isNarrowing = true
    if (step.startsWith('hc wait')) isNarrowing = false
    if (isNarrowing && (step.startsWith('hc get') || step.startsWith('app pane.resize'))) continue
    kept.push(step)
  }
  return kept
}

// The start of a side pane as `coarse` shows it: split right of the main pane, labeled, waited for
// and looked at.
function started(terminal: string): string[] {
  return ['app ls', 'app pane.split p1 right', `hc label ${terminal} ${LABEL}`, `hc wait ${terminal}`, `hc get ${terminal}`]
}

// What a side pane runs: in `cwd`, `env` with the pane's variables (TICKET_PANES_CWD is also its
// launch folder, by which role.ts tells the pane's own Claude, R4), then claude with `session`.
function sideArgv(cwd: string, session: string[], extraEnv: string[] = []): string[] {
  const env = ['TICKET_PANES_TICKET=x-ab12', `TICKETS_DIR=${DIR}`, `TICKET_PANES_CWD=${cwd}`, 'CLAUDE_SIDE_SESSION=ticket-panes', ...extraEnv]
  return ['/bin/sh', '-c', 'cd -- "$0" && exec "$@"', cwd, 'env', ...env, 'claude', ...session, '-n', 'ticket x-ab12']
}

async function failure(promise: Promise<unknown>): Promise<SidePaneError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(SidePaneError)
  return error as SidePaneError
}

async function resumable(f: Stand, cwd = WORKTREE): Promise<void> {
  await recordSession(f.$, DIR, 'x-ab12', { sessionId: 'S1', cwd })
}

function cols(f: Stand, terminal: string): number {
  return f.world.terminals.get(terminal)?.cols ?? Number.NaN
}

// The width a side pane is narrowed to: 30% of its and the main pane's columns, at least 44.
function narrowed(f: Stand, side: string): number {
  return Math.max(44, Math.round((cols(f, side) + cols(f, MAIN)) * 0.3))
}

// ---------- names and errors ----------

test('E3: an agent name is tp- and the id, lowercased, with other characters made - and cut to 32', () => {
  expect(agentName('x-ab12')).toBe('tp-x-ab12')
  expect(agentName('AbC.d_e-AB12')).toBe('tp-abc-d_e-ab12')
  expect(agentName('x y/z')).toBe('tp-x-y-z')
  expect(agentName(`x-${'a'.repeat(40)}`)).toBe(`tp-x-${'a'.repeat(27)}`)
  for (const id of ['x-ab12', 'AbC.d_e-AB12', 'x y/z', `x-${'a'.repeat(40)}`]) expect(agentName(id)).toMatch(/^[a-z][a-z0-9_-]{0,31}$/)
})

test('a SidePaneError names its step, first in its message', () => {
  const error = new SidePaneError('agent start', 'terminal t2 ended')
  expect(error).toBeInstanceOf(Error)
  expect(error.name).toBe('SidePaneError')
  expect(error.step).toBe('agent start')
  expect(error.message).toBe('agent start: terminal t2 ended')
})

// ---------- launch ----------

test('AC: with no recorded conversation, launch splits right of the main pane, labels, narrows and waits for a new one', async () => {
  const f = fake()
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  // 200 columns split 100 and 100; the side pane is cut to 60, by a 120 px probe that moved 15
  // columns and then the 25 columns left.
  const read = ['hc get t2', 'hc get t1', 'hc get t2', 'hc get t1']
  expect(f.world.steps()).toEqual([
    'uuidgen',
    'app ls',
    'app pane.split p1 right',
    `hc label t2 ${LABEL}`,
    ...read,
    'app pane.resize p2 right 120',
    ...read,
    `app pane.resize p2 right ${25 * PX_PER_COL}`,
    'hc wait t2',
    'hc get t2',
  ])
  expect(f.world.splitArgvs()).toEqual([sideArgv('/repo', ['--session-id', NEW_ID])])
  // The start waits up to 30 s of hc's own, within a 45 s call; every other call has 10 s.
  expect(f.world.runs.find(argv => argv[1] === 'wait')).toEqual(['hc', 'wait', 't2', '--timeout', '30', '--json'])
  expect(f.world.stepTimeouts()).toEqual([...Array(14).fill(10_000), 45_000, 10_000])
  // The record holds the side pane and its terminal; nothing is written to R3.
  expect([...f.store.keys()]).toEqual([KEY])
  expect(f.store.get(KEY)).toStrictEqual(RECORD)
  expect(f.world.terminals.get('t2')?.labels).toStrictEqual({ 'ticket-panes.agent': 'tp-x-ab12' })
  expect(f.seen.toasts).toEqual([])
})

test('AC: with a recorded conversation whose folder is there, the side pane starts in it and resumes it', async () => {
  const f = fake({ folders: [WORKTREE] })
  await resumable(f)
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(coarse(f)).toEqual(started('t2'))
  // The pane's program changes to the folder itself: a split starts in the split pane's folder.
  expect(f.world.splitArgvs()).toEqual([sideArgv(WORKTREE, ['--resume', 'S1'])])
  expect(f.store.get(`session:${DIR}:x-ab12`)).toStrictEqual({ sessionId: 'S1', cwd: WORKTREE })
  expect(f.store.get(KEY)).toStrictEqual(RECORD)
})

test('a recorded conversation whose folder is gone, or is no folder, is resumed from the session root', async () => {
  for (const given of [{}, { files: [WORKTREE] }]) {
    const f = fake(given)
    await resumable(f)
    await launch(f.$, 'x-ab12')
    expect(f.world.splitArgvs(), JSON.stringify(given)).toEqual([sideArgv('/repo', ['--resume', 'S1'])])
  }
})

test('E8: CLAUDE_CODE_PLUGIN_DIRS reaches the side pane when set, and an empty value does not', async () => {
  const set = fake({ env: { ...ENV, CLAUDE_CODE_PLUGIN_DIRS: '/mods/a:/mods/b' } })
  await launch(set.$, 'x-ab12')
  expect(set.world.splitArgvs()).toEqual([sideArgv('/repo', ['--session-id', NEW_ID], ['CLAUDE_CODE_PLUGIN_DIRS=/mods/a:/mods/b'])])
  const empty = fake({ env: { ...ENV, CLAUDE_CODE_PLUGIN_DIRS: '' } })
  await launch(empty.$, 'x-ab12')
  expect(empty.world.splitArgvs()).toEqual([sideArgv('/repo', ['--session-id', NEW_ID])])
})

test('AC: a resume that does not start closes its pane and starts a new conversation in a fresh one (E13)', async () => {
  // Claude ends at once; hc refuses the label (the terminal already ended); the look after the
  // wait fails.
  const cases: [string, WorldInit][] = [
    ['exits', { starts: ['exits'] }],
    ['label refused', { fails: { 'hc label t2': { kind: 'finished', message: 'terminal t2 has finished' } } }],
    ['look fails', { fails: { 'hc get t2': BOOM } }],
    ['look rejects', { fails: { 'hc get t2': 'rejects' } }],
  ]
  for (const [label, init] of cases) {
    const f = fake({ folders: [WORKTREE], world: mainWorld(init, 400) })
    await resumable(f)
    expect(await launch(f.$, 'x-ab12'), label).toStrictEqual({ paneId: 'p3' })
    const first = label === 'label refused' ? ['app ls', 'app pane.split p1 right', `hc label t2 ${LABEL}`] : started('t2')
    expect(coarse(f), label).toEqual([...first, 'app pane.close p2', 'uuidgen', ...started('t3')])
    // The fresh pane starts in the same folder, with a new session.
    expect(f.world.splitArgvs(), label).toEqual([sideArgv(WORKTREE, ['--resume', 'S1']), sideArgv(WORKTREE, ['--session-id', NEW_ID])])
    expect(f.seen.toasts, label).toEqual([STARTED_OVER])
    expect(f.store.get(KEY), label).toStrictEqual({ ...RECORD, paneId: 'p3', paneTerminalId: 't3' })
    expect([...f.world.panes.keys()], label).toEqual(['p1', 'p3'])
  }
})

test('D15: Claude starting on a question keeps the pane, records it and says the side pane needs an answer', async () => {
  for (const isResuming of [true, false]) {
    const f = fake({ folders: [WORKTREE], world: mainWorld({ starts: ['blocked'] }) })
    if (isResuming) await resumable(f)
    expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2', waiting: true })
    expect(coarse(f), String(isResuming)).toEqual([...(isResuming ? [] : ['uuidgen']), ...started('t2')])
    expect(f.store.get(KEY)).toStrictEqual(RECORD)
    expect(f.seen.toasts).toEqual([NEEDS_ANSWER])
  }
})

test('a Claude still starting after the wait is left to come up, as one that started', async () => {
  const f = fake({ world: mainWorld({ starts: ['working'] }) })
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(f.store.get(KEY)).toStrictEqual(RECORD)
  expect(f.seen.toasts).toEqual([])
  // A wait that fails or never answers is passed over: the look after it decides.
  for (const failed of [BOOM, 'rejects'] as const) {
    const late = fake({ world: mainWorld({ fails: { 'hc wait': failed } }) })
    expect(await launch(late.$, 'x-ab12'), JSON.stringify(failed)).toStrictEqual({ paneId: 'p2' })
    expect(coarse(late)).toEqual(['uuidgen', ...started('t2')])
  }
})

test('AC: a new conversation that does not start closes its pane, records nothing and throws a SidePaneError naming agent start', async () => {
  const f = fake({ world: mainWorld({ starts: ['exits'] }) })
  const error = await failure(launch(f.$, 'x-ab12'))
  expect(error.step).toBe('agent start')
  expect(error.message).toBe('agent start: claude exited (status 1)')
  expect(coarse(f)).toEqual(['uuidgen', ...started('t2'), 'app pane.close p2'])
  expect([...f.store.keys()]).toEqual([])
  expect([...f.world.panes.keys()]).toEqual(['p1'])
  expect(f.seen.toasts).toEqual([])
  // A look after the wait that fails counts the same.
  const blind = fake({ world: mainWorld({ fails: { 'hc get t2': 'rejects' } }) })
  expect((await failure(launch(blind.$, 'x-ab12'))).message).toBe('agent start: hc get: process.run: hc get ran past its timeout')
  expect(coarse(blind).at(-1)).toBe('app pane.close p2')
  expect([...blind.world.panes.keys()]).toEqual(['p1'])
})

test('AC: a label hc refuses is a start that failed: the pane closes, nothing is recorded, and nothing waits', async () => {
  const f = fake({ world: mainWorld({ fails: { 'hc label': { kind: 'not_found', message: 'no terminal t2' } } }) })
  const error = await failure(launch(f.$, 'x-ab12'))
  expect(error.step).toBe('agent start')
  expect(error.message).toBe('agent start: hc label: no terminal t2')
  expect(f.world.steps()).toEqual(['uuidgen', 'app ls', 'app pane.split p1 right', `hc label t2 ${LABEL}`, 'app pane.close p2'])
  expect([...f.store.keys()]).toEqual([])
  expect([...f.world.panes.keys()]).toEqual(['p1'])
  expect(f.world.terminals.get('t2')?.state).toBe('finished')
})

test('a new conversation that also fails after a failed resume closes the fresh pane and records nothing', async () => {
  const f = fake({ folders: [WORKTREE], store: { [KEY]: RECORD }, world: mainWorld({ starts: ['exits', 'exits'] }, 400) })
  await resumable(f)
  expect((await failure(launch(f.$, 'x-ab12'))).message).toBe('agent start: claude exited (status 1)')
  expect(coarse(f)).toEqual([...started('t2'), 'app pane.close p2', 'uuidgen', ...started('t3'), 'app pane.close p3'])
  expect(f.store.has(KEY)).toBe(false)
  expect([...f.world.panes.keys()]).toEqual(['p1'])
  expect(f.seen.toasts).toEqual([])
  // A label refused on both counts the same.
  const refused = fake({ folders: [WORKTREE], world: mainWorld({ fails: { 'hc label': { kind: 'finished', message: 'gone' } } }) })
  await resumable(refused)
  expect((await failure(launch(refused.$, 'x-ab12'))).message).toBe('agent start: hc label: gone')
  expect([...refused.world.panes.keys()]).toEqual(['p1'])
})

test('a new conversation that starts on a question after a failed resume says both', async () => {
  const f = fake({ folders: [WORKTREE], world: mainWorld({ starts: ['exits', 'blocked'] }, 400) })
  await resumable(f)
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p3', waiting: true })
  expect(f.seen.toasts).toEqual([STARTED_OVER, NEEDS_ANSWER])
  expect(f.store.get(KEY)).toStrictEqual({ ...RECORD, paneId: 'p3', paneTerminalId: 't3' })
})

test('AC: every side pane is narrowed to 30% of its and the main pane\'s width, at least 44 columns: first open, switch and E13 retry', async () => {
  const first = fake()
  await launch(first.$, 'x-ab12')
  expect(cols(first, 't2')).toBe(60)
  expect(cols(first, 't2')).toBe(narrowed(first, 't2'))
  // A switch from an idle agent ends it and splits a fresh pane for the clicked ticket; 140
  // columns make 70 and 70, cut to the 44 that is the least.
  forgetSwitch()
  const other: Side = { ticketId: 'x-cd34', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-cd34', sideAgentLive: true }
  const idle: FakeTerminal = { status: 'idle', labels: { 'ticket-panes.agent': 'tp-x-cd34' }, cols: 60 }
  const switching = fake({ store: { [KEY]: other }, world: mainWorld({ terminals: { t2: idle }, panes: { p2: 't2' } }, 140) })
  expect(await decideSwitch(switching.$, other, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p3' })
  expect(switching.world.steps().filter(step => step.startsWith('app pane.split'))).toEqual(['app pane.split p1 right'])
  expect(cols(switching, 't3')).toBe(44)
  expect(cols(switching, 't3')).toBe(narrowed(switching, 't3'))
  // The E13 retry narrows the fresh pane the same way.
  const retry = fake({ folders: [WORKTREE], world: mainWorld({ starts: ['exits'] }, 400) })
  await resumable(retry)
  await launch(retry.$, 'x-ab12')
  expect(cols(retry, 't3')).toBe(narrowed(retry, 't3'))
  expect(retry.world.steps().filter(step => step.startsWith('app pane.resize p3'))).toHaveLength(2)
})

test('a split gives the focus back to the pane that had it, since herdr-app focuses the new pane', async () => {
  const f = fake()
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(f.world.focused).toBe('p1')
  const focusCalls = f.world.runs.filter(argv => argv[0] === 'herdr-app' && (argv[1] === 'status' || argv[2] === 'pane.focus'))
  expect(focusCalls).toEqual([
    ['herdr-app', 'status'],
    ['herdr-app', 'do', 'pane.focus', JSON.stringify({ pane: 'p1' })],
  ])
  // A window that cannot say where the focus is leaves it where the split put it.
  const blind = fake({ world: mainWorld({ fails: { 'app status': { message: 'no window' } } }) })
  expect(await launch(blind.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(blind.world.focused).toBe('p2')
})

test('a probe that overshoots a pane only a little wider than its target moves the border back to 44 columns', async () => {
  // 100 columns split 50 and 50; the 120 px probe takes 15, leaving 35, under the 44 that is the
  // least, so the border moves back left by the 9 columns missing.
  const f = fake({ world: mainWorld({}, 100) })
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(f.world.steps().filter(step => step.startsWith('app pane.resize'))).toEqual(['app pane.resize p2 right 120', 'app pane.resize p2 left 72'])
  expect(cols(f, 't2')).toBe(44)
})

test('a side pane already at 44 columns or fewer is not resized', async () => {
  const f = fake({ world: mainWorld({}, 80) })
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(f.world.steps().filter(step => step.startsWith('app pane.resize'))).toEqual([])
  expect(cols(f, 't2')).toBe(40)
})

test('narrowing waits for the widths to read the same twice running before it measures', async () => {
  const f = fake()
  // The first reads of the new pane lag the split: it still shows the main pane's whole width.
  override(
    f,
    argv => argv[0] === 'hc' && argv[1] === 'get' && argv[2] === 't2',
    n => (n === 1 ? written(0, JSON.stringify({ address: 't2', state: 'live', cols: 200, labels: {} })) : undefined),
  )
  await launch(f.$, 'x-ab12')
  expect(cols(f, 't2')).toBe(60)
  // One read that lagged, then two that agree, then the same after the probe.
  expect(f.world.steps().slice(4, 11)).toEqual(['hc get t2', 'hc get t1', 'hc get t2', 'hc get t1', 'hc get t2', 'hc get t1', 'app pane.resize p2 right 120'])
  expect(f.seen.slept.every(ms => ms === 60)).toBe(true)
})

test('narrowing is best effort: a width that cannot be read, or a resize refused, leaves the pane as it is', async () => {
  const blind = fake({ world: mainWorld({ fails: { 'hc get t1': BOOM } }) })
  expect(await launch(blind.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(blind.world.steps().filter(step => step.startsWith('app pane.resize'))).toEqual([])
  expect(cols(blind, 't2')).toBe(100)
  expect(blind.store.get(KEY)).toStrictEqual(RECORD)
  const stuck = fake({ world: mainWorld({ fails: { 'app pane.resize': { message: 'no room' } } }) })
  expect(await launch(stuck.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(stuck.world.steps().filter(step => step.startsWith('app pane.resize'))).toEqual(['app pane.resize p2 right 120'])
  expect(stuck.store.get(KEY)).toStrictEqual(RECORD)
})

test('a split that fails throws a SidePaneError naming pane split, with nothing to close or record', async () => {
  const f = fake({ world: mainWorld({ fails: { 'app pane.split': { message: 'no room to split p1' } } }) })
  expect((await failure(launch(f.$, 'x-ab12'))).message).toBe('pane split: no room to split p1')
  expect(f.world.steps()).toEqual(['uuidgen', 'app ls', 'app pane.split p1 right'])
  expect([...f.store.keys()]).toEqual([])
  const late = fake({ world: mainWorld({ fails: { 'app pane.split': 'rejects' } }) })
  expect((await failure(launch(late.$, 'x-ab12'))).message).toBe('pane split: process.run: herdr-app pane.split ran past its timeout')
  // A split that names no terminal closes the pane it names; one that names neither has none.
  const half = fake({ world: mainWorld({ splitResult: { pane: 'p9' } }) })
  expect((await failure(launch(half.$, 'x-ab12'))).step).toBe('pane split')
  expect(half.world.steps()).toEqual(['uuidgen', 'app ls', 'app pane.split p1 right', 'app pane.close p9'])
  const blank = fake({ world: mainWorld({ splitResult: {} }) })
  expect((await failure(launch(blank.$, 'x-ab12'))).message).toBe('pane split: herdr-app named no pane and terminal')
  expect(blank.world.steps()).toEqual(['uuidgen', 'app ls', 'app pane.split p1 right'])
  // A terminal with no pane is no pane to start in.
  const nameless = fake({ world: mainWorld({ splitResult: { terminal: 't9' } }) })
  expect((await failure(launch(nameless.$, 'x-ab12'))).step).toBe('pane split')
  expect(nameless.world.steps()).toEqual(['uuidgen', 'app ls', 'app pane.split p1 right'])
  expect([...nameless.store.keys()]).toEqual([])
})

test('herdr-app output that is not its JSON reads as the failure it is, by the first line of what it wrote', async () => {
  const f = fake()
  override(f, isSplit, () => written(2, '', '\nusage: herdr-app do <command> <json>\n  more\n'))
  expect((await failure(launch(f.$, 'x-ab12'))).message).toBe('pane split: usage: herdr-app do <command> <json>')
  const silent = fake()
  override(silent, isSplit, () => written(3, ''))
  expect((await failure(launch(silent.$, 'x-ab12'))).message).toBe('pane split: exit status 3')
})

test("E7: the new session id is uuidgen's, lowercased; when uuidgen fails nothing is split", async () => {
  const cases: [Failure, string][] = [
    [{ message: 'uuidgen: cannot read the clock' }, 'uuidgen: uuidgen: cannot read the clock'],
    ['rejects', 'uuidgen: process.run: uuidgen ran past its timeout'],
    // With nothing on stderr it is named by its exit status.
    [{}, 'uuidgen: exit status 1'],
  ]
  for (const [failed, message] of cases) {
    const f = fake({ world: mainWorld({ fails: { uuidgen: failed } }) })
    const error = await failure(launch(f.$, 'x-ab12'))
    expect(error.step).toBe('uuidgen')
    expect(error.message).toBe(message)
    expect(f.world.steps()).toEqual(['uuidgen'])
  }
  // A rejection that is no Error is named as it is.
  const odd = fake()
  const run = odd.$.process.run
  odd.$.process.run = async (argv, init) => {
    if (argv[0] === '/usr/bin/uuidgen') throw 'uuidgen is not installed'
    return run(argv, init)
  }
  expect((await failure(launch(odd.$, 'x-ab12'))).message).toBe('uuidgen: uuidgen is not installed')
})

test("launch needs the main session's hc terminal, a pane showing it, and a tickets dir", async () => {
  const outside = fake({ env: { TICKETS_DIR: DIR } })
  expect((await failure(launch(outside.$, 'x-ab12'))).step).toBe('herdr terminal')
  expect(outside.world.runs).toEqual([])
  const untracked = fake({ env: { HC_TERMINAL_ID: MAIN }, root: '/untracked' })
  expect((await failure(launch(untracked.$, 'x-ab12'))).step).toBe('tickets dir')
  expect(untracked.world.runs).toEqual([])
  // No pane shows the main terminal (only attached with hc attach, say).
  const unshown = fake({ world: { terminals: { [MAIN]: {} } } })
  const error = await failure(launch(unshown.$, 'x-ab12'))
  expect(error.message).toBe('herdr pane: no pane shows this session')
  expect(unshown.world.steps()).toEqual(['uuidgen', 'app ls'])
  // The window cannot be read.
  const closed = fake({ world: mainWorld({ fails: { 'app ls': { message: 'no window' } } }) })
  expect((await failure(launch(closed.$, 'x-ab12'))).message).toBe('herdr-app ls: no window')
  expect(closed.world.steps()).toEqual(['uuidgen', 'app ls'])
  expect([...closed.store.keys()]).toEqual([])
})

test("a launch over another ticket's record records the launched ticket and drops the old activity part", async () => {
  const stale: SideRecord = { ticketId: 'x-cd34', paneId: 'p9', paneTerminalId: 't9', agentName: 'tp-x-cd34', activityPaneId: 'p8', activityTerminalId: 't8', activityTicketId: 'x-cd34' }
  const f = fake({ store: { [KEY]: stale } })
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p2' })
  expect(f.store.get(KEY)).toStrictEqual(RECORD)
})

// A stale record of an earlier side pane, with its activity pane: what the record still says while
// a launch's resume fails.
function staleWorld(activity = 't3', init: WorldInit = {}): WorldInit {
  return mainWorld({ ...init, terminals: { t2: {}, [activity]: {} }, panes: { p2: 't2', p3: activity } }, 400)
}

test('AC: before the E13 retry closes the side pane, the recorded activity pane closes while it is ours, and its fields are cleared', async () => {
  const f = fake({ folders: [WORKTREE], store: { [KEY]: WITH_ACTIVITY }, world: staleWorld('t3', { starts: ['exits'] }) })
  await resumable(f)
  expect(await launch(f.$, 'x-ab12')).toStrictEqual({ paneId: 'p5' })
  expect(coarse(f)).toEqual([...started('t4'), 'app ls', 'app pane.close p3', 'app pane.close p4', 'uuidgen', ...started('t5')])
  expect(f.store.get(KEY)).toStrictEqual({ ...RECORD, paneId: 'p5', paneTerminalId: 't5' })
  expect(f.seen.toasts).toEqual([STARTED_OVER])
  expect(f.world.panes.has('p3')).toBe(false)
  // An activity pane that is no longer ours is left open; its fields are cleared all the same.
  const other = fake({ folders: [WORKTREE], store: { [KEY]: WITH_ACTIVITY }, world: staleWorld('t8', { starts: ['exits'] }) })
  await resumable(other)
  // With t8 in the world, the splits take p9 and p10.
  expect(await launch(other.$, 'x-ab12')).toStrictEqual({ paneId: 'p10' })
  expect(coarse(other).slice(5, 8)).toEqual(['app ls', 'app pane.close p9', 'uuidgen'])
  expect(other.world.panes.has('p3')).toBe(true)
  expect(other.store.get(KEY)).toStrictEqual({ ...RECORD, paneId: 'p10', paneTerminalId: 't10' })
})

test('before the E13 retry, an activity pane look Herdr does not answer leaves that pane open and the retry goes on', async () => {
  for (const out of [new Error('process.run: herdr-app ls ran past its timeout'), written(1, JSON.stringify({ error: 'no window' }))]) {
    const f = fake({ folders: [WORKTREE], store: { [KEY]: WITH_ACTIVITY }, world: staleWorld('t3', { starts: ['exits'] }) })
    await resumable(f)
    // The second look at the window is the activity pane's.
    override(f, isAppLs, n => (n === 2 ? out : undefined))
    expect(await launch(f.$, 'x-ab12'), String(out)).toStrictEqual({ paneId: 'p5' })
    expect(coarse(f).slice(5, 8)).toEqual(['app ls', 'app pane.close p4', 'uuidgen'])
    expect(f.world.panes.has('p3')).toBe(true)
    expect(f.store.get(KEY)).toStrictEqual({ ...RECORD, paneId: 'p5', paneTerminalId: 't5' })
    expect(f.seen.toasts).toEqual([STARTED_OVER])
  }
})

test('when the E13 retry cannot split a fresh pane, the record of the closed one goes too', async () => {
  const f = fake({ folders: [WORKTREE], store: { [KEY]: RECORD }, world: mainWorld({ starts: ['exits'] }, 400) })
  await resumable(f)
  // The first split goes through; the retry's is refused.
  override(f, isSplit, n => (n === 2 ? written(1, JSON.stringify({ error: 'no room' })) : undefined))
  expect((await failure(launch(f.$, 'x-ab12'))).message).toBe('pane split: no room')
  expect(coarse(f)).toEqual([...started('t2'), 'app pane.close p2', 'uuidgen', 'app ls', 'app pane.split p1 right'])
  expect(f.store.has(KEY)).toBe(false)
  expect([...f.world.panes.keys()]).toEqual(['p1'])
  expect(f.seen.toasts).toEqual([])
})

// ---------- readSide and updateSide ----------

// The side pane p2 showing the agent's terminal t2, and the activity pane p3 showing t3.
function sideWorld(side: FakeTerminal = {}, activity = 't3', init: WorldInit = {}): WorldInit {
  return mainWorld({ ...init, terminals: { t2: side, [activity]: {} }, panes: { p2: 't2', p3: activity } })
}

const LIVE_AGENT: FakeTerminal = { status: 'working', labels: { 'ticket-panes.agent': 'tp-x-ab12' } }

test('AC: a recorded side pane whose terminal the window no longer shows there is dropped from the record, never closed', async () => {
  const gone: WorldInit[] = [mainWorld({ terminals: { t9: {} }, panes: { p2: 't9' } }), mainWorld({ terminals: { t2: {} } })]
  for (const world of gone) {
    const f = fake({ store: { [KEY]: RECORD }, world })
    const panes = [...f.world.panes.keys()]
    expect(await readSide(f.$)).toBeUndefined()
    expect(f.world.steps(), JSON.stringify(world.panes)).toEqual(['app ls'])
    expect(f.store.has(KEY)).toBe(false)
    expect([...f.world.panes.keys()]).toEqual(panes)
  }
})

// Answers to a look at the window that are not Herdr's own word on it: a call that rejects,
// herdr-app's error, output that is not JSON, and JSON with no layout. Each gives its reason.
const UNANSWERED_LS: [string, ProcessRunResult | Error, string][] = [
  ['rejects', new Error('process.run: herdr-app ls ran past its timeout'), 'process.run: herdr-app ls ran past its timeout'],
  ['error', written(1, JSON.stringify({ error: 'no window' })), 'no window'],
  ['not JSON', written(0, 'p1 t1\n'), 'herdr-app gave no answer it could read'],
  ['no layout', written(0, JSON.stringify({ windows: [] })), 'herdr-app gave no answer it could read'],
]

test('AC: a side pane look Herdr does not answer throws herdr-app ls, with the record kept and nothing closed', async () => {
  for (const [label, out, reason] of UNANSWERED_LS) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: sideWorld() })
    override(f, isAppLs, () => out)
    const error = await failure(readSide(f.$))
    expect(error.step, label).toBe('herdr-app ls')
    expect(error.message, label).toBe(`herdr-app ls: ${reason}`)
    expect(f.world.steps(), label).toEqual(['app ls'])
    expect(f.store.get(KEY), label).toStrictEqual(WITH_ACTIVITY)
    expect(f.seen.writes, label).toEqual([])
    expect([...f.world.panes.keys()], label).toEqual(['p1', 'p2', 'p3'])
  }
})

test('AC: with the side pane ours, an activity pane look Herdr does not answer throws and keeps the activity fields', async () => {
  for (const [label, out, reason] of UNANSWERED_LS) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: sideWorld() })
    override(f, isAppLs, n => (n === 2 ? out : undefined))
    const error = await failure(readSide(f.$))
    expect(error.message, label).toBe(`herdr-app ls: ${reason}`)
    expect(f.world.steps(), label).toEqual(['app ls', 'app ls'])
    expect(f.store.get(KEY), label).toStrictEqual(WITH_ACTIVITY)
    expect(f.seen.writes, label).toEqual([])
    expect([...f.world.panes.keys()], label).toEqual(['p1', 'p2', 'p3'])
  }
  // With the side pane gone, the activity pane is not closed on a guess, and the record stays.
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: mainWorld({ terminals: { t3: {} }, panes: { p3: 't3' } }) })
  override(f, isAppLs, n => (n === 2 ? new Error('process.run: herdr-app ls ran past its timeout') : undefined))
  expect((await failure(readSide(f.$))).step).toBe('herdr-app ls')
  expect(f.world.steps()).toEqual(['app ls', 'app ls'])
  expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
  expect(f.world.panes.has('p3')).toBe(true)
})

test('AC: with the side pane ours, an agent look hc does not answer throws hc get, with the record unchanged', async () => {
  const cases: [Failure, string][] = [
    ['rejects', 'hc get: process.run: hc get ran past its timeout'],
    [BOOM, 'hc get: herdr failed (faked)'],
  ]
  for (const [failed, message] of cases) {
    // An activity pane no longer ours would be dropped from the record: the agent's look comes
    // first, so a look that throws leaves even that unwritten.
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: sideWorld(LIVE_AGENT, 't8', { fails: { 'hc get t2': failed } }) })
    const error = await failure(readSide(f.$))
    expect(error.step, message).toBe('hc get')
    expect(error.message).toBe(message)
    expect(f.world.steps()).toEqual(['app ls', 'app ls', 'hc get t2'])
    expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
    expect(f.seen.writes).toEqual([])
    expect([...f.world.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
  }
})

test('AC: when the side part is dropped, the recorded activity pane is closed while it is still ours', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: mainWorld({ terminals: { t3: {} }, panes: { p3: 't3' } }) })
  expect(await readSide(f.$)).toBeUndefined()
  expect(f.world.steps()).toEqual(['app ls', 'app ls', 'app pane.close p3'])
  expect(f.store.has(KEY)).toBe(false)
  expect(f.world.terminals.get('t3')?.state).toBe('finished')
  // One the window shows another terminal in is left open.
  const other = fake({ store: { [KEY]: WITH_ACTIVITY }, world: mainWorld({ terminals: { t8: {} }, panes: { p3: 't8' } }) })
  expect(await readSide(other.$)).toBeUndefined()
  expect(other.world.steps()).toEqual(['app ls', 'app ls'])
  expect(other.world.panes.has('p3')).toBe(true)
  expect(other.store.has(KEY)).toBe(false)
})

test('AC: with the side pane ours, sideAgentLive is true only while hc shows its terminal live and labeled with the agent name', async () => {
  const cases: [string, WorldInit, boolean][] = [
    ['live and labeled', mainWorld({ terminals: { t2: LIVE_AGENT }, panes: { p2: 't2' } }), true],
    ['no label', mainWorld({ terminals: { t2: { status: 'idle' } }, panes: { p2: 't2' } }), false],
    ['another agent', mainWorld({ terminals: { t2: { status: 'idle', labels: { 'ticket-panes.agent': 'tp-x-cd34' } } }, panes: { p2: 't2' } }), false],
    ['finished', mainWorld({ terminals: { t2: { ...LIVE_AGENT, state: 'finished' } }, panes: { p2: 't2' } }), false],
    // The window still shows the pane, but hc no longer knows its terminal.
    ['not found', mainWorld({ panes: { p2: 't2' } }), false],
  ]
  for (const [label, world, isLive] of cases) {
    const f = fake({ store: { [KEY]: RECORD }, world })
    expect(await readSide(f.$), label).toStrictEqual({ ...RECORD, sideAgentLive: isLive })
    expect(f.world.steps(), label).toEqual(['app ls', 'hc get t2'])
    expect(f.seen.writes, label).toEqual([])
  }
})

test('with the side pane ours, an activity pane no longer ours is dropped from the record and left open', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: sideWorld({}, 't8') })
  expect(await readSide(f.$)).toStrictEqual({ ...RECORD, sideAgentLive: false })
  expect(f.world.steps()).toEqual(['app ls', 'app ls', 'hc get t2'])
  expect(f.store.get(KEY)).toStrictEqual(RECORD)
  expect(f.world.panes.has('p3')).toBe(true)
  // Both ours: the record stands as it was, unwritten.
  const both = fake({ store: { [KEY]: WITH_ACTIVITY }, world: sideWorld(LIVE_AGENT) })
  expect(await readSide(both.$)).toStrictEqual({ ...WITH_ACTIVITY, sideAgentLive: true })
  expect(both.seen.writes).toEqual([])
})

test('no record, or a stored value whose side part is not whole, reads as none and asks Herdr nothing', async () => {
  expect(await readSide(fake().$)).toBeUndefined()
  for (const key of ['ticketId', 'paneId', 'paneTerminalId', 'agentName']) {
    for (const junk of [{ ...RECORD, [key]: undefined }, { ...RECORD, [key]: 7 }]) {
      const f = fake({ store: { [KEY]: junk }, world: sideWorld() })
      expect(await readSide(f.$), JSON.stringify(junk)).toBeUndefined()
      expect(f.world.runs).toEqual([])
    }
  }
  for (const junk of [null, 'p2', 7]) expect(await readSide(fake({ store: { [KEY]: junk } }).$)).toBeUndefined()
})

test('an activity part is taken only whole', async () => {
  for (const key of ['activityPaneId', 'activityTerminalId', 'activityTicketId']) {
    const f = fake({ store: { [KEY]: { ...WITH_ACTIVITY, [key]: undefined } } })
    let given: SideRecord | undefined
    await updateSide(f.$, old => {
      given = old
      return old
    })
    expect(given, key).toStrictEqual(RECORD)
    expect(f.store.get(KEY)).toStrictEqual(RECORD)
  }
})

test("a record written while the pane's folder was kept (paneCwd) reads and writes back without it", async () => {
  const f = fake({ store: { [KEY]: { ...WITH_ACTIVITY, paneCwd: '/repo' } } })
  let given: SideRecord | undefined
  await updateSide(f.$, old => {
    given = old
    return old
  })
  expect(given).toStrictEqual(WITH_ACTIVITY)
  expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
})

test("updateSide writes only the record's own fields; undefined, or a record without its side part, removes it", async () => {
  const f = fake()
  const side: Side = { ...WITH_ACTIVITY, sideAgentLive: true }
  expect(await updateSide(f.$, () => side)).toStrictEqual(WITH_ACTIVITY)
  expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
  let given: SideRecord | undefined
  await updateSide(f.$, old => {
    given = old
    return old && { ...old, activityTicketId: 'x-cd34' }
  })
  expect(given).toStrictEqual(WITH_ACTIVITY)
  expect(f.store.get(KEY)).toStrictEqual({ ...WITH_ACTIVITY, activityTicketId: 'x-cd34' })
  expect(await updateSide(f.$, () => undefined)).toBeUndefined()
  expect(f.store.has(KEY)).toBe(false)
  await updateSide(f.$, () => RECORD)
  await updateSide(f.$, old => old && ({ ...old, paneTerminalId: undefined } as unknown as SideRecord))
  expect(f.store.has(KEY)).toBe(false)
  expect(f.seen.writes).toEqual([`set ${KEY}`, `set ${KEY}`, `delete ${KEY}`, `set ${KEY}`, `delete ${KEY}`])
})

test("the record is kept under the main session's own hc terminal, and needs one", async () => {
  const f = fake({ env: { ...ENV, HC_TERMINAL_ID: 't42' } })
  await updateSide(f.$, () => RECORD)
  expect([...f.store.keys()]).toEqual(['side:t42'])
  const outside = fake({ env: { TICKETS_DIR: DIR }, store: { [KEY]: RECORD } })
  const error = await failure(readSide(outside.$))
  expect(error.step).toBe('herdr terminal')
  expect(outside.world.runs).toEqual([])
})

// ---------- exitAgent ----------

// The side agent in terminal t2, shown in pane p2, with `status`.
function agentWorld(status: FakeTerminal['status'], init: WorldInit = {}): WorldInit {
  return mainWorld({ ...init, terminals: { t2: { status, labels: { 'ticket-panes.agent': 'tp-x-ab12' } } }, panes: { p2: 't2' } })
}

const EXIT_STEPS = ['hc keys t2 ctrl+c', 'hc keys t2 / e x i t enter', 'hc get t2', 'app pane.close p2']

test('AC: exitAgent on a busy agent sends esc, waits for it, clears with ctrl+c, types /exit as keys, and closes the pane', async () => {
  for (const status of ['working', 'blocked', 'error', undefined] as const) {
    const f = fake({ world: agentWorld(status) })
    await exitAgent(f.$, 't2', 'p2')
    expect(f.world.steps(), String(status)).toEqual(['hc get t2', 'hc keys t2 esc', 'hc wait t2', ...EXIT_STEPS])
    expect(f.world.runs[2]).toEqual(['hc', 'wait', 't2', '--timeout', '10', '--json'])
    expect(f.world.stepTimeouts()).toEqual([10_000, 10_000, 15_000, 10_000, 10_000, 10_000, 10_000])
    expect(f.world.panes.has('p2')).toBe(false)
    expect(f.world.terminals.get('t2')?.state).toBe('finished')
  }
})

test('/exit goes as keys, never through hc send, which would wait on a draft left in the pane', async () => {
  const f = fake({ world: agentWorld('idle') })
  await exitAgent(f.$, 't2', 'p2')
  expect(f.world.runs).toContainEqual(['hc', 'keys', 't2', '/', 'e', 'x', 'i', 't', 'enter', '--json'])
  expect(f.world.runs.filter(argv => argv[1] === 'send')).toEqual([])
})

test('E6: an idle or done agent is not interrupted or waited for', async () => {
  for (const status of ['idle', 'done'] as const) {
    const f = fake({ world: agentWorld(status) })
    await exitAgent(f.$, 't2', 'p2')
    expect(f.world.steps(), status).toEqual(['hc get t2', ...EXIT_STEPS])
  }
})

test('E6: idle and done are idle; working, blocked, error and a status that could not be read are busy', async () => {
  expect([isIdle('idle'), isIdle('done')]).toEqual([true, true])
  expect([isIdle('working'), isIdle('blocked'), isIdle('error'), isIdle(undefined)]).toEqual([false, false, false, false])
  const f = fake({
    world: mainWorld({
      terminals: { t2: { status: 'blocked' }, t3: { status: 'idle', state: 'finished' }, t4: {} },
    }),
  })
  expect(await agentStatus(f.$, 't2')).toBe('blocked')
  // A terminal hc does not find, one that has finished, and one with no status give none.
  expect(await agentStatus(f.$, 't9')).toBeUndefined()
  expect(await agentStatus(f.$, 't3')).toBeUndefined()
  expect(await agentStatus(f.$, 't4')).toBeUndefined()
  const blind = fake({ world: agentWorld('idle', { fails: { 'hc get': BOOM } }) })
  expect(await agentStatus(blind.$, 't2')).toBeUndefined()
})

test('AC: when /exit or the keys fail, exitAgent still closes the pane', async () => {
  const cases: Record<string, Failure>[] = [
    { 'hc keys': BOOM },
    { 'hc keys': 'rejects' },
    { 'hc wait': BOOM },
    { 'hc get': BOOM },
    { 'hc keys': 'rejects', 'hc wait': 'rejects', 'hc get': 'rejects' },
  ]
  for (const fails of cases) {
    // Claude stays up after the keys, so only the close takes the pane away.
    const f = fake({ world: agentWorld('working', { fails, liveChecksAfterExit: Number.POSITIVE_INFINITY }) })
    await exitAgent(f.$, 't2', 'p2')
    expect(f.world.steps().at(-1), JSON.stringify(fails)).toBe('app pane.close p2')
    expect(f.world.panes.has('p2')).toBe(false)
  }
  // A terminal hc no longer finds counts as busy, so it is interrupted too.
  const gone = fake({ world: mainWorld({ panes: { p2: 't2' } }) })
  await exitAgent(gone.$, 't2', 'p2')
  expect(gone.world.steps()).toEqual(['hc get t2', 'hc keys t2 esc', 'hc wait t2', ...EXIT_STEPS])
  expect(gone.world.panes.has('p2')).toBe(false)
})

test('E5: the pane closes once its terminal has ended, checked up to 10 times 500 ms apart', async () => {
  // The first `hc get` reads the status; the rest are the checks.
  const checks = (f: Stand) => f.world.steps().filter(step => step === 'hc get t2').length - 1
  const stays = fake({ world: agentWorld('idle', { liveChecksAfterExit: Number.POSITIVE_INFINITY }) })
  await exitAgent(stays.$, 't2', 'p2')
  expect(checks(stays)).toBe(10)
  // 4.5 s of sleep, within the 5 s E5 allows.
  expect(stays.seen.slept).toEqual(Array(9).fill(500))
  expect(stays.world.steps().at(-1)).toBe('app pane.close p2')
  expect(stays.world.panes.has('p2')).toBe(false)
  const leaves = fake({ world: agentWorld('idle', { liveChecksAfterExit: 2 }) })
  await exitAgent(leaves.$, 't2', 'p2')
  expect(checks(leaves)).toBe(3)
  expect(leaves.seen.slept).toEqual([500, 500])
  // A check that fails ends the wait.
  const blind = fake({ world: agentWorld('idle', { liveChecksAfterExit: Number.POSITIVE_INFINITY }) })
  override(
    blind,
    argv => argv[0] === 'hc' && argv[1] === 'get',
    n => (n === 2 ? written(1, '', JSON.stringify({ error: { kind: 'server', message: 'down' } })) : undefined),
  )
  await exitAgent(blind.$, 't2', 'p2')
  expect(checks(blind)).toBe(1)
  expect(blind.seen.slept).toEqual([])
  expect(blind.world.steps().at(-1)).toBe('app pane.close p2')
})

// ---------- closeOwnPanes: the side session leaving ----------
// Run as the side session would: its own terminal is t2, and the record is under the main
// session's terminal, which the side session does not know. The side pane is not closed here: it
// closes by itself when its Claude exits.

const OWN_PANES: WorldInit = mainWorld({ terminals: { t2: {}, t3: {} }, panes: { p2: 't2', p3: 't3' } })

test('AC: leaving closes the activity pane below the side pane while it is ours, leaves the side pane, and writes nothing', async () => {
  const f = fake({ store: { 'side:t40': WITH_ACTIVITY, [`session:${DIR}:x-ab12`]: { sessionId: 'S1', cwd: '/repo' } }, world: OWN_PANES })
  await closeOwnPanes(f.$, 't2')
  expect(f.world.steps()).toEqual(['app ls', 'app pane.close p3'])
  // Each call leaves room in session.end's 1.5 s for the ones after it.
  expect(f.world.stepTimeouts()).toEqual([400, 400])
  expect([...f.world.panes.keys()]).toEqual(['p1', 'p2'])
  expect(f.seen.writes).toEqual([])
  expect(f.store.get('side:t40')).toStrictEqual(WITH_ACTIVITY)
  expect(f.seen.toasts).toEqual([])
})

test('leaving with no activity pane on record, or no record of this terminal, asks Herdr nothing', async () => {
  const records: Record<string, unknown>[] = [
    {},
    { [KEY]: RECORD },
    // Another side pane's record: its activity pane is not below this one.
    { [KEY]: { ...WITH_ACTIVITY, paneTerminalId: 't9' } },
    // A record-shaped value under a key that holds no side record.
    { [`session:${DIR}:x-ab12`]: WITH_ACTIVITY },
    // An activity part that is not whole.
    { [KEY]: { ...WITH_ACTIVITY, activityTerminalId: undefined } },
    // A side part that is not whole: no record, as readSide reads it.
    { [KEY]: { ...WITH_ACTIVITY, agentName: undefined } },
  ]
  for (const store of records) {
    const f = fake({ store, world: OWN_PANES })
    await closeOwnPanes(f.$, 't2')
    expect(f.world.steps(), JSON.stringify(store)).toEqual([])
    expect(f.world.panes.has('p3')).toBe(true)
  }
})

test("leaving finds this terminal's record among others, under any main session's terminal", async () => {
  const f = fake({ store: { [KEY]: { ...WITH_ACTIVITY, paneTerminalId: 't9' }, 'side:t40': WITH_ACTIVITY }, world: OWN_PANES })
  await closeOwnPanes(f.$, 't2')
  expect(f.world.steps()).toEqual(['app ls', 'app pane.close p3'])
})

test('a stale record naming this terminal ahead of the live one leaves its pane open and still lets the live activity pane close', async () => {
  // Left by a main session that ended unclicked: its activity pane id now shows another terminal.
  const stale = { ...WITH_ACTIVITY, activityPaneId: 'p7', activityTerminalId: 't70' }
  const world = mainWorld({ terminals: { t2: {}, t3: {}, t77: {} }, panes: { p2: 't2', p3: 't3', p7: 't77' } })
  const f = fake({ store: { 'side:t0': stale, 'side:t40': WITH_ACTIVITY }, world })
  await closeOwnPanes(f.$, 't2')
  // One look at the window serves every record.
  expect(f.world.steps()).toEqual(['app ls', 'app pane.close p3'])
  expect([...f.world.panes.keys()]).toEqual(['p1', 'p2', 'p7'])
})

test('AC: an activity pane no longer ours is left open', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: mainWorld({ terminals: { t2: {}, t8: {} }, panes: { p2: 't2', p3: 't8' } }) })
  await closeOwnPanes(f.$, 't2')
  expect(f.world.steps()).toEqual(['app ls'])
  expect(f.world.panes.has('p3')).toBe(true)
})

test('AC: panes already gone (a switch closed them first) are passed over: nothing thrown, nothing toasted', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY } })
  await closeOwnPanes(f.$, 't2')
  expect(f.world.steps()).toEqual(['app ls'])
  expect(f.seen.toasts).toEqual([])
})

test('a look or close Herdr does not answer, or a store that cannot be read, is passed over without throwing', async () => {
  for (const failed of ['rejects', { message: 'no window' }] as const) {
    const look = fake({ store: { [KEY]: WITH_ACTIVITY }, world: { ...OWN_PANES, fails: { 'app ls': failed } } })
    await closeOwnPanes(look.$, 't2')
    expect(look.world.steps(), JSON.stringify(failed)).toEqual(['app ls'])
    expect(look.world.panes.has('p3')).toBe(true)
    const close = fake({ store: { [KEY]: WITH_ACTIVITY }, world: { ...OWN_PANES, fails: { 'app pane.close': failed } } })
    await closeOwnPanes(close.$, 't2')
    expect(close.world.steps(), JSON.stringify(failed)).toEqual(['app ls', 'app pane.close p3'])
    expect(close.seen.toasts).toEqual([])
  }
  for (const noun of ['keys', 'get'] as const) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, world: OWN_PANES })
    f.$.store[noun] = async () => {
      throw new Error('the store is locked (faked)')
    }
    await closeOwnPanes(f.$, 't2')
    expect(f.world.steps(), noun).toEqual([])
    expect(f.world.panes.has('p3')).toBe(true)
  }
})

// ---------- isShown ----------

test('isShown: a terminal is shown only while herdr-app ls lists it in a pane', async () => {
  const f = fake({ world: mainWorld({ terminals: { t5: {} } }) })
  expect(await isShown(f.$, MAIN)).toBe(true)
  // A terminal hc runs that no pane shows (attached with hc attach, say).
  expect(await isShown(f.$, 't5')).toBe(false)
  expect(f.world.steps()).toEqual(['app ls', 'app ls'])
  // A window that cannot be read shows nothing: closed, never answering, or answering no layout.
  for (const [label, out] of UNANSWERED_LS) {
    const blind = fake()
    override(blind, isAppLs, () => out)
    expect(await isShown(blind.$, MAIN), label).toBe(false)
  }
})
