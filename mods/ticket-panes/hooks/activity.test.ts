import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { syncActivity } from './activity'
import { AGENT_LABEL, inFolder } from './herdr'
import type { SideRecord } from './herdr'
import { HerdrWorld } from './herdr-world'
import type { Failure, FakeTerminal, WorldInit } from './herdr-world'
import { beginNotices, flushNotices, notify } from './notify'
import { forgetRole } from './role'

// syncActivity is called by no hook of this task (the noun's open calls it), and a test's own `$`
// has no env, store or clock, so it runs against a stand-in `$`, as herdr.test.ts does. Its
// `process.run` hands hc and herdr-app to the shared HerdrWorld, and fakes R2's lookup itself
// (`run-tickets-status --find-ticket <id>`: exit 0 with the run's JSON, 1 for none) when the world
// does not answer. No real Herdr or run-tickets-status runs (K3). Module variables carry over from
// test to test, so each stand-in starts the role over.

const MAIN = 't1'
const KEY = `side:${MAIN}`
const ENV: Record<string, string> = { HC_TERMINAL_ID: MAIN }
const ROOT = '/repo/.worktrees/w1'

const SIDE: SideRecord = { ticketId: 'x-ab12', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-ab12' }
const WITH_ACTIVITY: SideRecord = { ...SIDE, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' }
const SPLIT_FAILED = 'no run activity for x-ab12: pane split'

const BOOM = { kind: 'server', message: 'herdr failed (faked)' }

// The watch's arguments, and the argv the mod splits a pane with to run them in the session root.
function watchArgs(id: string, runId: string): string[] {
  return ['--ticket', id, '--watch', '30', runId]
}
function watchArgv(id: string, runId: string): string[] {
  return inFolder(ROOT, ['run-tickets-status', ...watchArgs(id, runId)])
}

// What `hc get` shows as the watch's foreground argv: run-tickets-status starts through its
// `#!/usr/bin/env python3` line, so its argv is the interpreter's path, the script's path, then the
// watch's arguments. Paths here are stand-ins for the real ones.
const PYTHON = '/opt/python/Frameworks/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python'
const SCRIPT = '/home/me/.local/bin/run-tickets-status'

function watching(args: string[]): string[] {
  return [PYTHON, SCRIPT, ...args]
}

// The main session in p1, the side agent for x-ab12 in p2, and (in BOTH) the activity pane below it
// running x-ab12's watch of wf_1.
const SIDE_TERMINALS: Record<string, FakeTerminal> = {
  t1: { status: 'idle' },
  t2: { status: 'idle', labels: { [AGENT_LABEL]: 'tp-x-ab12' } },
}
const SIDE_PANES: Record<string, string> = { p1: 't1', p2: 't2' }
const ACTIVITY: FakeTerminal = { argv: watchArgv('x-ab12', 'wf_1'), foreground: watching(watchArgs('x-ab12', 'wf_1')) }
const BOTH_TERMINALS: Record<string, FakeTerminal> = { ...SIDE_TERMINALS, t3: ACTIVITY }
const BOTH_PANES: Record<string, string> = { ...SIDE_PANES, p3: 't3' }

type World = WorldInit & {
  env?: Record<string, string>
  store?: Record<string, unknown>
  // The run each ticket is in: the lookup finds it there; a ticket not here is in none.
  runs?: Record<string, string>
  // How the lookup exits, in place of what `runs` gives.
  lookup?: { code: number; stdout?: string; stderr?: string }
  // What `$.store.set` rejects with, when it does.
  storeRejection?: unknown
}

function exit(code: number, stdout = '', stderr = ''): ProcessRunResult {
  return { exitCode: code, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

function fake(world: World = {}) {
  forgetRole()
  const herdr = new HerdrWorld({
    terminals: world.terminals ?? SIDE_TERMINALS,
    panes: world.panes ?? SIDE_PANES,
    fails: world.fails,
    ...('splitResult' in world ? { splitResult: world.splitResult } : {}),
  })
  // Each call in short: `find-ticket x-ab12` for the lookup, the world's own short form for Herdr.
  const seen = { steps: [] as string[], inits: [] as (ProcessRunInit | undefined)[], toasts: [] as string[], writes: [] as string[] }
  const store = new Map<string, unknown>(Object.entries(world.store ?? {}))

  const lookup = (id: string): ProcessRunResult => {
    if (world.lookup !== undefined) return exit(world.lookup.code, world.lookup.stdout, world.lookup.stderr)
    const runId = world.runs?.[id]
    return runId === undefined ? exit(1) : exit(0, `${JSON.stringify({ run_id: runId, state: 'running' })}\n`)
  }

  const run = async (argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> => {
    // The focus bookkeeping around a split is left out here, as `steps()` leaves it out.
    const isFocusKeeping = argv[0] === 'herdr-app' && (argv[1] === 'status' || argv[2] === 'pane.focus')
    if (!isFocusKeeping) seen.inits.push(init)
    const before = herdr.runs.length
    try {
      const answered = await herdr.run(argv, init)
      if (answered !== undefined) return answered
    } finally {
      const step = herdr.runs.length > before ? herdr.lastStep() : undefined
      if (step !== undefined) seen.steps.push(step)
    }
    if (argv[0] === 'run-tickets-status' && argv[1] === '--find-ticket') {
      seen.steps.push(`find-ticket ${argv[2]}`)
      return lookup(argv[2] ?? '')
    }
    throw new Error(`ENOENT: Executable not found in $PATH: "${argv[0]}"`)
  }

  const $ = {
    env: { get: async (name: string) => (world.env ?? ENV)[name] },
    session: { root: async () => ROOT },
    clock: { now: async () => 0 },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        if (world.storeRejection !== undefined) throw world.storeRejection
        seen.writes.push(`set ${key}`)
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
      delete: async (key: string) => {
        seen.writes.push(`delete ${key}`)
        store.delete(key)
      },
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
    process: { run },
  }
  return { $: $ as unknown as EngineInterface, seen, store, herdr }
}

// What a click sees before it keeps or replaces the activity pane: the lookup, readSide's looks
// (the window for the side pane, the window for the activity pane, hc for the side agent), then
// the activity terminal's foreground.
const LOOKED = ['find-ticket x-ab12', 'app ls', 'app ls', 'hc get t2', 'hc get t3']
const REPLACED = [...LOOKED, 'app pane.close p3', 'app pane.split p2 down']

// ---------- in a running run ----------

test('AC: a ticket in a running run gets a pane split down from the side pane, running its watch as argv, and the record takes it', async () => {
  const f = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(f.$, 'x-ab12')
  expect(f.seen.steps).toEqual(['find-ticket x-ab12', 'app ls', 'hc get t2', 'app pane.split p2 down'])
  // The watch is the pane's own program, started in the session root by a `cd` wrapper (a split
  // starts in the split pane's folder), its words as argv with nothing quoted for a shell.
  expect(f.herdr.splitArgvs()).toEqual([
    ['/bin/sh', '-c', 'cd -- "$0" && exec "$@"', ROOT, 'run-tickets-status', '--ticket', 'x-ab12', '--watch', '30', 'wf_1'],
  ])
  // The lookup comes first, in the session root with its own 20 s; each Herdr call has 10 s.
  expect(f.seen.inits).toEqual([{ cwd: ROOT, timeoutMs: 20_000 }, ...Array(3).fill({ timeoutMs: 10_000 })])
  expect(f.store.get(KEY)).toStrictEqual({ ...SIDE, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' })
  // Below the side pane, and the main pane keeps its place (a split does not move focus).
  expect([...f.herdr.panes]).toEqual([
    ['p1', 't1'],
    ['p2', 't2'],
    ['p3', 't3'],
  ])
  expect(f.seen.toasts).toEqual([])
})

test('AC: an activity pane of ours still running the watch of the run the lookup names is kept', async () => {
  // As hc shows a shebang script: the interpreter and the script's path come first.
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: BOTH_PANES, runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(f.$, 'x-ab12')
  expect(f.seen.steps).toEqual(LOOKED)
  expect(f.seen.inits.at(-1)).toEqual({ timeoutMs: 10_000 })
  expect(f.seen.writes).toEqual([])
  expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
  expect([...f.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
  expect(f.seen.toasts).toEqual([])
  // Kept the same way whatever comes before the watch's words: the script's path alone, another
  // interpreter, or the launch argv itself (the `cd` wrapper not yet replaced), so the words are
  // not looked for only at one place.
  const foregrounds = [
    [SCRIPT, ...watchArgs('x-ab12', 'wf_1')],
    ['/usr/bin/python3', 'run-tickets-status', ...watchArgs('x-ab12', 'wf_1')],
    watchArgv('x-ab12', 'wf_1'),
  ]
  for (const foreground of foregrounds) {
    const other = fake({
      store: { [KEY]: WITH_ACTIVITY },
      terminals: { ...SIDE_TERMINALS, t3: { foreground } },
      panes: BOTH_PANES,
      runs: { 'x-ab12': 'wf_1' },
    })
    await syncActivity(other.$, 'x-ab12')
    expect(other.seen.steps, foreground.join(' ')).toEqual(LOOKED)
    expect(other.seen.writes, foreground.join(' ')).toEqual([])
  }
})

// A replaced activity pane: the old one closed, a new one below the side pane running the watch of
// `runId`, and the record naming it.
function expectReplaced(f: ReturnType<typeof fake>, runId: string, label: string): void {
  expect(f.seen.steps, label).toEqual(REPLACED)
  expect(f.herdr.panes.has('p3'), label).toBe(false)
  expect(f.herdr.splitArgvs(), label).toEqual([watchArgv('x-ab12', runId)])
  expect(f.herdr.panes.get('p4'), label).toBe('t4')
  expect(f.store.get(KEY), label).toStrictEqual({ ...SIDE, activityPaneId: 'p4', activityTerminalId: 't4', activityTicketId: 'x-ab12' })
  expect(f.seen.toasts, label).toEqual([])
}

test('AC: an activity pane of ours watching another run (the run was resumed under a new id) is replaced with a watch of this one', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: BOTH_PANES, runs: { 'x-ab12': 'wf_2' } })
  await syncActivity(f.$, 'x-ab12')
  expectReplaced(f, 'wf_2', 'wf_2')
})

test('AC: an activity pane of ours whose watch was stopped, or whose foreground hc cannot show, is replaced', async () => {
  const stopped: [string, FakeTerminal][] = [
    // The watch ended but the window still shows its pane: hc shows the terminal finished, with no
    // foreground.
    ['finished', { ...ACTIVITY, state: 'finished' }],
    // A watch of another ticket, or with its words out of order or cut short.
    ['another ticket', { foreground: watching(watchArgs('x-cd34', 'wf_1')) }],
    ['out of order', { foreground: watching(['--watch', '30', '--ticket', 'x-ab12', 'wf_1']) }],
    ['cut short', { foreground: watching(['--ticket', 'x-ab12', '--watch', '30']) }],
    // Something other than the watch in the foreground.
    ['another program', { foreground: ['/bin/zsh', '-l'] }],
    ['empty argv', { foreground: [] }],
    // An argv hc gives as one string, not a list, counts for nothing.
    ['argv not a list', { foreground: `${SCRIPT} --ticket x-ab12 --watch 30 wf_1` as unknown as string[] }],
  ]
  for (const [label, t3] of stopped) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: { ...SIDE_TERMINALS, t3 }, panes: BOTH_PANES, runs: { 'x-ab12': 'wf_1' } })
    await syncActivity(f.$, 'x-ab12')
    expectReplaced(f, 'wf_1', label)
  }
  // A look that fails, by hc's error or by running past its time.
  for (const failed of [BOOM, 'rejects'] as Failure[]) {
    const f = fake({
      store: { [KEY]: WITH_ACTIVITY },
      terminals: BOTH_TERMINALS,
      panes: BOTH_PANES,
      runs: { 'x-ab12': 'wf_1' },
      fails: { 'hc get t3': failed },
    })
    await syncActivity(f.$, 'x-ab12')
    expectReplaced(f, 'wf_1', JSON.stringify(failed))
  }
})

test('AC: a watch that stopped and took its pane with it is not closed again; a new one opens below', async () => {
  // A pane runs its program directly, so the window closed the pane when the watch ended.
  const f = fake({
    store: { [KEY]: WITH_ACTIVITY },
    terminals: { ...SIDE_TERMINALS, t3: { ...ACTIVITY, state: 'finished' } },
    runs: { 'x-ab12': 'wf_1' },
  })
  await syncActivity(f.$, 'x-ab12')
  expect(f.seen.steps).toEqual(['find-ticket x-ab12', 'app ls', 'app ls', 'hc get t2', 'app pane.split p2 down'])
  expect(f.store.get(KEY)).toStrictEqual({ ...SIDE, activityPaneId: 'p4', activityTerminalId: 't4', activityTicketId: 'x-ab12' })
  expect(f.seen.toasts).toEqual([])
})

test("AC: for another ticket in the same run, the activity pane of ours is replaced with that ticket's", async () => {
  // The side pane shows x-cd34 now; the activity pane below it still shows x-ab12.
  const side: SideRecord = { ...WITH_ACTIVITY, ticketId: 'x-cd34', agentName: 'tp-x-cd34' }
  const terminals = { t1: { status: 'idle' as const }, t2: { status: 'idle' as const, labels: { [AGENT_LABEL]: 'tp-x-cd34' } }, t3: ACTIVITY }
  const f = fake({ store: { [KEY]: side }, terminals, panes: BOTH_PANES, runs: { 'x-ab12': 'wf_1', 'x-cd34': 'wf_1' } })
  await syncActivity(f.$, 'x-cd34')
  // Another ticket's pane is closed without a look at its foreground.
  expect(f.seen.steps).toEqual(['find-ticket x-cd34', 'app ls', 'app ls', 'hc get t2', 'app pane.close p3', 'app pane.split p2 down'])
  expect(f.herdr.splitArgvs()).toEqual([watchArgv('x-cd34', 'wf_1')])
  expect(f.herdr.panes.has('p3')).toBe(false)
  expect(f.store.get(KEY)).toStrictEqual({ ...side, activityPaneId: 'p4', activityTerminalId: 't4', activityTicketId: 'x-cd34' })
  expect(f.seen.toasts).toEqual([])
})

test('AC: an activity pane whose terminal no longer matches is never closed; in a run a new one opens below', async () => {
  // The window shows another terminal in p3 now.
  const terminals = { ...SIDE_TERMINALS, t8: { foreground: ['/bin/zsh', '-l'] } }
  const panes = { ...SIDE_PANES, p3: 't8' }
  // In no run: dropped from the record and left open.
  const none = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals, panes })
  await syncActivity(none.$, 'x-ab12')
  expect(none.seen.steps).toEqual(['find-ticket x-ab12', 'app ls', 'app ls', 'hc get t2'])
  expect(none.herdr.panes.get('p3')).toBe('t8')
  expect(none.store.get(KEY)).toStrictEqual(SIDE)
  // In a run, for its own ticket or another: it is not ours to keep or close. The split takes the
  // next id never used (p9).
  for (const id of ['x-ab12', 'x-cd34']) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals, panes, runs: { [id]: 'wf_1' } })
    await syncActivity(f.$, id)
    expect(f.seen.steps, id).toEqual([`find-ticket ${id}`, 'app ls', 'app ls', 'hc get t2', 'app pane.split p2 down'])
    expect(f.herdr.panes.get('p3'), id).toBe('t8')
    expect(f.store.get(KEY), id).toStrictEqual({ ...SIDE, activityPaneId: 'p9', activityTerminalId: 't9', activityTicketId: id })
  }
})

// ---------- in no running run ----------

test('AC: for a ticket in no running run, the activity pane of ours is closed and its fields cleared', async () => {
  for (const id of ['x-ab12', 'x-cd34']) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: BOTH_PANES })
    await syncActivity(f.$, id)
    expect(f.seen.steps, id).toEqual([`find-ticket ${id}`, 'app ls', 'app ls', 'hc get t2', 'app pane.close p3'])
    expect(f.herdr.panes.has('p3'), id).toBe(false)
    expect(f.herdr.terminals.get('t3')?.state, id).toBe('finished')
    expect(f.store.get(KEY), id).toStrictEqual(SIDE)
    expect(f.seen.toasts, id).toEqual([])
  }
})

test('in no running run and with no activity pane, nothing is closed, written or toasted', async () => {
  const f = fake({ store: { [KEY]: SIDE } })
  await syncActivity(f.$, 'x-ab12')
  expect(f.seen.steps).toEqual(['find-ticket x-ab12', 'app ls', 'hc get t2'])
  expect(f.seen.writes).toEqual([])
  expect(f.seen.toasts).toEqual([])
})

test('with no side pane on record, or one no longer ours, no activity pane opens and nothing is toasted', async () => {
  const none = fake({ runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(none.$, 'x-ab12')
  expect(none.seen.steps).toEqual(['find-ticket x-ab12'])
  expect(none.seen.toasts).toEqual([])
  // The window no longer shows the side pane.
  const gone = fake({ store: { [KEY]: SIDE }, panes: { p1: 't1' }, runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(gone.$, 'x-ab12')
  expect(gone.seen.steps).toEqual(['find-ticket x-ab12', 'app ls'])
  expect(gone.store.has(KEY)).toBe(false)
  expect(gone.seen.toasts).toEqual([])
  // With the side pane gone, an activity pane still ours is closed with it (readSide's rule), and
  // none opens.
  const orphan = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: { p1: 't1', p3: 't3' }, runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(orphan.$, 'x-ab12')
  expect(orphan.seen.steps).toEqual(['find-ticket x-ab12', 'app ls', 'app ls', 'app pane.close p3'])
  expect(orphan.store.has(KEY)).toBe(false)
  expect(orphan.seen.toasts).toEqual([])
})

// ---------- what fails (D17) ----------

test('AC: a split that fails leaves the side pane, records no activity pane and toasts pane split', async () => {
  for (const failed of [{ message: 'no room to split p2' }, 'rejects'] as Failure[]) {
    const f = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, fails: { 'app pane.split': failed } })
    await syncActivity(f.$, 'x-ab12')
    expect(f.seen.toasts, JSON.stringify(failed)).toEqual([SPLIT_FAILED])
    expect(f.seen.steps, JSON.stringify(failed)).toEqual(['find-ticket x-ab12', 'app ls', 'hc get t2', 'app pane.split p2 down'])
    expect(f.store.get(KEY)).toStrictEqual(SIDE)
    expect([...f.herdr.panes.keys()]).toEqual(['p1', 'p2'])
  }
  // Replacing another ticket's: that one is closed first, so its fields go too.
  const replacing = fake({
    store: { [KEY]: WITH_ACTIVITY },
    terminals: BOTH_TERMINALS,
    panes: BOTH_PANES,
    runs: { 'x-cd34': 'wf_1' },
    fails: { 'app pane.split': BOOM },
  })
  await syncActivity(replacing.$, 'x-cd34')
  expect(replacing.seen.toasts).toEqual(['no run activity for x-cd34: pane split'])
  expect(replacing.seen.steps.slice(-2)).toEqual(['app pane.close p3', 'app pane.split p2 down'])
  expect(replacing.store.get(KEY)).toStrictEqual(SIDE)
  expect(replacing.herdr.panes.get('p2')).toBe('t2')
})

test('a split that names no terminal closes the pane it names; one that names no pane closes nothing; both toast pane split', async () => {
  for (const named of [{ pane: 'p9' }, { pane: 'p9', terminal: 9 }]) {
    const half = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, splitResult: named })
    await syncActivity(half.$, 'x-ab12')
    expect(half.seen.steps.slice(-2), JSON.stringify(named)).toEqual(['app pane.split p2 down', 'app pane.close p9'])
    expect(half.seen.toasts, JSON.stringify(named)).toEqual([SPLIT_FAILED])
    expect(half.store.get(KEY), JSON.stringify(named)).toStrictEqual(SIDE)
  }
  // A null answer is left out: the shared fake reads `splitResult: null` as no override.
  const unnamed: unknown[] = [{}, { terminal: 't9' }, { pane: 9, terminal: 't9' }, [], 'split p9']
  for (const odd of unnamed) {
    const f = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, splitResult: odd })
    await syncActivity(f.$, 'x-ab12')
    expect(f.seen.steps.at(-1), JSON.stringify(odd)).toBe('app pane.split p2 down')
    expect(f.seen.toasts, JSON.stringify(odd)).toEqual([SPLIT_FAILED])
    expect(f.store.get(KEY), JSON.stringify(odd)).toStrictEqual(SIDE)
  }
})

test('AC: a lookup that fails opens no activity pane, asks Herdr nothing and toasts its error', async () => {
  const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: BOTH_PANES, lookup: { code: 2, stderr: 'not a git repository\n' } })
  await syncActivity(f.$, 'x-ab12')
  expect(f.seen.toasts).toEqual(['no run activity for x-ab12: not a git repository'])
  expect(f.seen.steps).toEqual(['find-ticket x-ab12'])
  expect(f.seen.writes).toEqual([])
  expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
  expect([...f.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
  // Any error the lookup gives is named as it gives it.
  const odd = fake({ store: { [KEY]: SIDE }, lookup: { code: 0, stdout: 'running wf_1' } })
  await syncActivity(odd.$, 'x-ab12')
  expect(odd.seen.toasts).toEqual(['no run activity for x-ab12: run-tickets-status --find-ticket: unexpected output'])
})

test('AC: a window look Herdr does not answer keeps the record, opens and closes nothing, and toasts herdr-app ls', async () => {
  for (const failed of ['rejects', { message: 'no window (faked)' }] as Failure[]) {
    const f = fake({ store: { [KEY]: WITH_ACTIVITY }, terminals: BOTH_TERMINALS, panes: BOTH_PANES, runs: { 'x-ab12': 'wf_1' }, fails: { 'app ls': failed } })
    await syncActivity(f.$, 'x-ab12')
    const reason = failed === 'rejects' ? 'process.run: herdr-app ls ran past its timeout' : 'no window (faked)'
    expect(f.seen.toasts, JSON.stringify(failed)).toEqual([`no run activity for x-ab12: herdr-app ls: ${reason}`])
    expect(f.seen.steps, JSON.stringify(failed)).toEqual(['find-ticket x-ab12', 'app ls'])
    expect(f.store.get(KEY)).toStrictEqual(WITH_ACTIVITY)
    expect(f.seen.writes).toEqual([])
    expect([...f.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
  }
  // The side agent's look the same way, in no run too.
  for (const failed of ['rejects', BOOM] as Failure[]) {
    const f = fake({ store: { [KEY]: SIDE }, fails: { 'hc get t2': failed } })
    await syncActivity(f.$, 'x-ab12')
    const reason = failed === 'rejects' ? 'process.run: hc get ran past its timeout' : 'herdr failed (faked)'
    expect(f.seen.toasts, JSON.stringify(failed)).toEqual([`no run activity for x-ab12: hc get: ${reason}`])
    expect(f.store.get(KEY)).toStrictEqual(SIDE)
    expect(f.seen.writes).toEqual([])
  }
})

test('it never rejects: what else fails closes a pane it split and is toasted by its first line', async () => {
  // A record that can't be written: the new pane goes again.
  const unwritable = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, storeRejection: new Error('\nstore.set: refused (faked)\n    at set (engine)') })
  await syncActivity(unwritable.$, 'x-ab12')
  expect(unwritable.seen.steps.slice(-2)).toEqual(['app pane.split p2 down', 'app pane.close p3'])
  expect(unwritable.herdr.panes.has('p3')).toBe(false)
  expect(unwritable.seen.toasts).toEqual(['no run activity for x-ab12: store.set: refused (faked)'])
  // A rejection that is no Error is named by its text.
  const odd = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, storeRejection: 'the store is read-only' })
  await syncActivity(odd.$, 'x-ab12')
  expect(odd.seen.toasts).toEqual(['no run activity for x-ab12: the store is read-only'])
  // A session not in a Herdr terminal after all: the record can't even be read.
  const outside = fake({ env: {}, store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' } })
  await syncActivity(outside.$, 'x-ab12')
  expect(outside.seen.steps).toEqual(['find-ticket x-ab12'])
  expect(outside.seen.toasts).toEqual(['no run activity for x-ab12: herdr terminal: this session is not in a Herdr terminal'])
})

test("inside an open, the toast joins that open's other messages", async () => {
  const f = fake({ store: { [KEY]: SIDE }, runs: { 'x-ab12': 'wf_1' }, fails: { 'app pane.split': BOOM } })
  beginNotices()
  try {
    notify(f.$, 'x-ab12 needs an answer in the side pane')
    await syncActivity(f.$, 'x-ab12')
    expect(f.seen.toasts).toEqual([])
  } finally {
    flushNotices(f.$)
  }
  expect(f.seen.toasts).toEqual([`x-ab12 needs an answer in the side pane; ${SPLIT_FAILED}`])
})

// ---------- the watch's argv ----------

test('a ticket id the shell would not read as itself goes into the watch as one argv word, unquoted', async () => {
  for (const id of ['a.b_C-12', "x'ab", 'x ab;rm -rf ~', '$(id)', 'x-ab12/..']) {
    const f = fake({ store: { [KEY]: { ...SIDE, ticketId: id } }, runs: { [id]: 'wf_1' } })
    await syncActivity(f.$, id)
    expect(f.herdr.splitArgvs(), id).toEqual([watchArgv(id, 'wf_1')])
    expect(f.herdr.splitArgvs()[0]?.slice(4), id).toEqual(['run-tickets-status', '--ticket', id, '--watch', '30', 'wf_1'])
    expect(f.seen.toasts, id).toEqual([])
  }
})
