import type { EngineInterface, FsStat, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { AGENT_LABEL, SidePaneError } from './herdr'
import type { Side, SideRecord } from './herdr'
import { HerdrWorld } from './herdr-world'
import type { Failure, FakeTerminal, Status, WorldInit } from './herdr-world'
import { beginNotices, flushNotices } from './notify'
import { forgetRole } from './role'
import { decideSwitch, forgetSwitch } from './switch'

// switch.ts is called by the side-pane route, and a test's own `$` has no env, store, fs or
// clock, so decideSwitch runs against a stand-in `$` whose `process.run` is herdr-world.ts's fake
// Herdr (hc's terminals and agent statuses, herdr-app's panes), and whose clock is set by the
// test. The main session runs in terminal t1, shown in pane p1; the side agent of x-ab12 runs in
// t2, shown in p2. Module variables carry over from test to test, so each stand-in starts the role
// and the remembered click over.

const MAIN = 't1'
const KEY = `side:${MAIN}`
const DIR = '/repo/.tickets'
const ENV: Record<string, string> = { HC_TERMINAL_ID: MAIN, TICKETS_DIR: DIR }
const STILL_WORKING = 'x-ab12 is still working; click again to switch anyway'
const EXIT_KEYS = ['/', 'e', 'x', 'i', 't', 'enter']

const RECORD: SideRecord = { ticketId: 'x-ab12', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-ab12' }
const SIDE: Side = { ...RECORD, sideAgentLive: true }
const WITH_ACTIVITY: Side = { ...SIDE, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' }

const BOOM: Failure = { kind: 'server', message: 'hc failed (faked)' }

// What a faked call does instead of going to the world: answers this, or rejects with it.
type Instead = ProcessRunResult | { rejects: unknown }
type Fake = {
  // The side agent's status; `none` for a live Claude that reports none, `missing` for no
  // terminal t2 at all.
  status?: Status | 'none' | 'missing'
  // An activity pane p3 showing t3 (`ours`), or p3 showing another terminal (`other`).
  activity?: 'ours' | 'other'
  world?: Omit<WorldInit, 'terminals' | 'panes'>
  // Calls answered otherwise, by the start of their argv joined with spaces (`herdr-app ls`).
  instead?: Record<string, Instead>
}

function written(exitCode: number, stdout: string, stderr: string): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

// A live Claude labeled as the side agent `name` (E3), with `status`.
function agent(name: string, status?: Status): FakeTerminal {
  return { labels: { [AGENT_LABEL]: name }, status, argv: ['claude'] }
}

function fake(given: Fake = {}) {
  forgetRole()
  forgetSwitch()
  const status = given.status ?? 'idle'
  const terminals: Record<string, FakeTerminal> = { [MAIN]: { argv: ['claude'] } }
  const panes: Record<string, string> = { p1: MAIN, p2: 't2' }
  if (status !== 'missing') terminals.t2 = agent('tp-x-ab12', status === 'none' ? undefined : status)
  if (given.activity === 'ours') {
    terminals.t3 = { argv: ['run-tickets-status'] }
    panes.p3 = 't3'
  }
  if (given.activity === 'other') {
    terminals.t8 = { argv: ['run-tickets-status'] }
    panes.p3 = 't8'
  }
  const world = new HerdrWorld({ ...given.world, terminals, panes })
  const seen = { toasts: [] as string[], writes: [] as string[], sleeps: [] as number[] }
  const clock = { now: 0 }
  const store = new Map<string, unknown>()

  const run = async (argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> => {
    if (init?.timeoutMs === undefined) throw new Error(`${argv.join(' ')}: no timeout given`)
    const key = Object.keys(given.instead ?? {}).find(start => argv.join(' ').startsWith(start))
    if (key !== undefined) {
      world.runs.push([...argv])
      world.timeouts.push(init.timeoutMs)
      const instead = given.instead?.[key] as Instead
      if ('rejects' in instead) throw instead.rejects
      return instead
    }
    return (await world.run(argv, init)) ?? written(127, '', `${argv[0]}: not faked`)
  }

  const $ = {
    env: { get: async (name: string) => ENV[name] },
    session: { root: async () => '/repo', surfaces: async () => ['terminal'] },
    fs: {
      stat: async (path: string): Promise<FsStat> => {
        throw new Error(`ENOENT: no such file or directory, stat '${path}'`)
      },
    },
    clock: {
      now: async () => clock.now,
      sleep: async (ms: number) => {
        seen.sleeps.push(ms)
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
    process: { run },
  }
  // The stored record decideSwitch's caller read: the side pane of x-ab12.
  store.set(KEY, RECORD)
  return { $: $ as unknown as EngineInterface, world, seen, clock, store }
}

function steps(f: ReturnType<typeof fake>): string[] {
  return f.world.steps()
}

// Puts a busy side agent of x-ab12 in pane p5, terminal t5, as a later side pane.
function laterSide(f: ReturnType<typeof fake>, ticketId = 'x-ab12'): Side {
  f.world.terminals.set('t5', { state: 'live', cols: 100, labels: { [AGENT_LABEL]: `tp-${ticketId}` }, status: 'working', argv: ['claude'] })
  f.world.panes.set('p5', 't5')
  return { ...SIDE, ticketId, agentName: `tp-${ticketId}`, paneId: 'p5', paneTerminalId: 't5' }
}

// exitAgent's steps on the side agent of x-ab12 in t2, idle and busy (E5): its status read, the
// interrupt and wait for a busy one, ctrl+c, `/exit` typed as keys, one look that finds the
// terminal ended, and the close of its pane.
const IDLE_EXIT = ['hc get t2', 'hc keys t2 ctrl+c', 'hc keys t2 / e x i t enter', 'hc get t2', 'app pane.close p2']
const BUSY_EXIT = ['hc get t2', 'hc keys t2 esc', 'hc wait t2', 'hc keys t2 ctrl+c', 'hc keys t2 / e x i t enter', 'hc get t2', 'app pane.close p2']

// launch's steps for x-cd34 in pane p<n>, terminal t<n>, with no conversation recorded for it,
// split from a main session 200 columns wide and narrowed to 30% of the width.
function launchSteps(n: number): string[] {
  const [pane, terminal] = [`p${n}`, `t${n}`]
  const settle = [`hc get ${terminal}`, `hc get ${MAIN}`, `hc get ${terminal}`, `hc get ${MAIN}`]
  return [
    'uuidgen',
    'app ls',
    'app pane.split p1 right',
    `hc label ${terminal} ${AGENT_LABEL}=tp-x-cd34`,
    ...settle,
    `app pane.resize ${pane} right 120`,
    ...settle,
    `app pane.resize ${pane} right 200`,
    `hc wait ${terminal}`,
    `hc get ${terminal}`,
  ]
}

// The record launch writes for x-cd34 in pane p<n>.
function cd34Record(n: number): SideRecord {
  return { ticketId: 'x-cd34', paneId: `p${n}`, paneTerminalId: `t${n}`, agentName: 'tp-x-cd34' }
}

async function failure(promise: Promise<unknown>): Promise<SidePaneError> {
  const thrown = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(thrown).toBeInstanceOf(SidePaneError)
  return thrown as SidePaneError
}

// ---------- an idle side agent ----------

test('AC: D3: with the side agent idle, a click on another ticket exits it, closes its pane, launches that ticket and opens', async () => {
  for (const status of ['idle', 'done'] as Status[]) {
    const f = fake({ status })
    expect(await decideSwitch(f.$, SIDE, 'x-cd34'), status).toStrictEqual({ kind: 'opened', paneId: 'p3' })
    // Its own status read, then exitAgent's (no esc, no wait: E6), then launch's.
    expect(steps(f), status).toEqual(['hc get t2', ...IDLE_EXIT, ...launchSteps(3)])
    expect(f.world.panes.has('p2'), status).toBe(false)
    expect(f.world.terminals.get('t2')?.state, status).toBe('finished')
    // The fresh pane carries the clicked ticket (E4), and the record is now its.
    expect(f.world.splitArgvs()[0], status).toContain('TICKET_PANES_TICKET=x-cd34')
    expect(f.store.get(KEY), status).toStrictEqual(cd34Record(3))
    expect(f.seen.toasts, status).toEqual([])
  }
})

test('/exit goes to the side agent as keys, never as a message hc send would hold behind a draft', async () => {
  const f = fake()
  await decideSwitch(f.$, SIDE, 'x-cd34')
  expect(f.world.runs).toContainEqual(['hc', 'keys', 't2', ...EXIT_KEYS, '--json'])
  expect(f.world.runs.filter(argv => argv[0] === 'hc' && argv[1] === 'send')).toEqual([])
})

test('E5: the pane closes once the side terminal has ended, checked up to 10 times 500 ms apart', async () => {
  // Claude takes three more looks to end.
  const slow = fake({ world: { liveChecksAfterExit: 3 } })
  await decideSwitch(slow.$, SIDE, 'x-cd34')
  const after = steps(slow).slice(steps(slow).indexOf('hc keys t2 / e x i t enter') + 1)
  expect(after.slice(0, 5)).toEqual(['hc get t2', 'hc get t2', 'hc get t2', 'hc get t2', 'app pane.close p2'])
  expect(slow.seen.sleeps.filter(ms => ms === 500)).toEqual([500, 500, 500])
  // One that never ends in time is looked at 10 times, then its pane is closed, which ends it.
  const stuck = fake({ world: { liveChecksAfterExit: 50 } })
  expect((await decideSwitch(stuck.$, SIDE, 'x-cd34')).kind).toBe('opened')
  const tail = steps(stuck).slice(steps(stuck).indexOf('hc keys t2 / e x i t enter') + 1)
  expect(tail.slice(0, 11)).toEqual([...Array(10).fill('hc get t2'), 'app pane.close p2'])
  expect(stuck.seen.sleeps.filter(ms => ms === 500)).toHaveLength(9)
  expect(stuck.world.panes.has('p2')).toBe(false)
})

test('the record of the closed panes goes before the launch, so a launch that fails leaves none and its error comes through', async () => {
  const f = fake({ world: { fails: { 'app pane.split': { message: 'no room to split p1' } } } })
  expect((await failure(decideSwitch(f.$, SIDE, 'x-cd34'))).message).toBe('pane split: no room to split p1')
  expect(steps(f)).toEqual(['hc get t2', ...IDLE_EXIT, 'uuidgen', 'app ls', 'app pane.split p1 right'])
  expect(f.store.has(KEY)).toBe(false)
  expect(f.seen.writes).toEqual([`delete ${KEY}`])
  // A launch that goes through writes its record after that delete.
  const ok = fake()
  await decideSwitch(ok.$, SIDE, 'x-cd34')
  expect(ok.seen.writes).toEqual([`delete ${KEY}`, `set ${KEY}`])
})

test('D15: a launch that starts on a question opens and says it is waiting', async () => {
  const f = fake({ world: { starts: ['blocked'] } })
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p3', waiting: true })
  expect(f.seen.toasts).toEqual(['x-cd34 needs an answer in the side pane'])
  expect(f.store.get(KEY)).toStrictEqual(cd34Record(3))
})

// ---------- a busy side agent ----------

test('AC: with the side agent working, blocked, in error, with no status or not found, a click toasts, closes and opens nothing, and declines', async () => {
  const cases: [string, Fake][] = [
    ['working', { status: 'working' }],
    ['blocked', { status: 'blocked' }],
    ['error', { status: 'error' }],
    ['no status', { status: 'none' }],
    // hc no longer has the terminal: its status cannot be read, which counts as busy.
    ['not found', { status: 'missing' }],
    // hc does not answer: the same.
    ['hc get fails', { status: 'idle', world: { fails: { 'hc get': BOOM } } }],
  ]
  for (const [label, given] of cases) {
    const f = fake(given)
    expect(await decideSwitch(f.$, SIDE, 'x-cd34'), label).toStrictEqual({ kind: 'declined' })
    expect(steps(f), label).toEqual(['hc get t2'])
    expect(f.seen.toasts, label).toEqual([STILL_WORKING])
    expect(f.seen.writes, label).toEqual([])
    expect([...f.world.panes.keys()], label).toEqual(['p1', 'p2'])
  }
})

test('the toast names the side pane\'s ticket and goes through the open\'s notices', async () => {
  const f = fake({ status: 'working' })
  beginNotices()
  await decideSwitch(f.$, SIDE, 'x-cd34')
  expect(f.seen.toasts).toEqual([])
  flushNotices(f.$)
  expect(f.seen.toasts).toEqual([STILL_WORKING])
  const other = fake({ status: 'working' })
  await decideSwitch(other.$, laterSide(other, 'x-ef56'), 'x-cd34')
  expect(other.seen.toasts).toEqual(['x-ef56 is still working; click again to switch anyway'])
})

test('AC: a second click on that ticket within 15 seconds interrupts the agent, exits it, closes its pane and launches the ticket', async () => {
  const f = fake({ status: 'working' })
  f.clock.now = 1_000_000
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  f.clock.now += 10_000
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p3' })
  expect(steps(f)).toEqual(['hc get t2', 'hc get t2', ...BUSY_EXIT, ...launchSteps(3)])
  expect(f.world.panes.has('p2')).toBe(false)
  expect(f.store.get(KEY)).toStrictEqual(cd34Record(3))
  // Only the first click toasted.
  expect(f.seen.toasts).toEqual([STILL_WORKING])
})

test('AC: on the second click the pane closes and the ticket launches even when /exit, the keys or the wait fail', async () => {
  const cases: Record<string, Failure>[] = [{ 'hc keys': BOOM }, { 'hc keys t2': 'rejects' }, { 'hc wait': 'rejects' }, { 'hc keys': BOOM, 'hc wait': BOOM }]
  for (const fails of cases) {
    const label = JSON.stringify(fails)
    const f = fake({ status: 'working', world: { fails } })
    await decideSwitch(f.$, SIDE, 'x-cd34')
    f.clock.now = 5_000
    expect(await decideSwitch(f.$, SIDE, 'x-cd34'), label).toStrictEqual({ kind: 'opened', paneId: 'p3' })
    const closed = steps(f).indexOf('app pane.close p2')
    expect(steps(f).slice(closed), label).toEqual(['app pane.close p2', ...launchSteps(3)])
    expect(f.world.panes.has('p2'), label).toBe(false)
    expect(f.store.get(KEY), label).toStrictEqual(cd34Record(3))
  }
})

test('AC: a click on that ticket 15 seconds or more after the toast toasts again, and that toast starts a new 15 seconds', async () => {
  const late = fake({ status: 'working' })
  await decideSwitch(late.$, SIDE, 'x-cd34')
  late.clock.now = 15_000
  expect(await decideSwitch(late.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(late.seen.toasts).toEqual([STILL_WORKING, STILL_WORKING])
  expect(steps(late)).toEqual(['hc get t2', 'hc get t2'])
  late.clock.now = 15_000 + 14_999
  expect((await decideSwitch(late.$, SIDE, 'x-cd34')).kind).toBe('opened')
  // The last moment within the window switches.
  const edge = fake({ status: 'working' })
  await decideSwitch(edge.$, SIDE, 'x-cd34')
  edge.clock.now = 14_999
  expect((await decideSwitch(edge.$, SIDE, 'x-cd34')).kind).toBe('opened')
  expect(edge.seen.toasts).toEqual([STILL_WORKING])
})

test('a click on another ticket after a toast toasts for it, and the earlier ticket needs its own two clicks again', async () => {
  const f = fake({ status: 'working' })
  await decideSwitch(f.$, SIDE, 'x-cd34')
  f.clock.now = 1_000
  expect(await decideSwitch(f.$, SIDE, 'x-ef56')).toStrictEqual({ kind: 'declined' })
  f.clock.now = 2_000
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(f.seen.toasts).toEqual([STILL_WORKING, STILL_WORKING, STILL_WORKING])
  expect(f.world.panes.get('p2')).toBe('t2')
})

test('a click timed before the toast, the clock having gone back, toasts again', async () => {
  const f = fake({ status: 'working' })
  f.clock.now = 100_000
  await decideSwitch(f.$, SIDE, 'x-cd34')
  f.clock.now = 99_999
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(f.seen.toasts).toEqual([STILL_WORKING, STILL_WORKING])
  // The same moment as the toast is within the window.
  f.clock.now = 99_999
  expect((await decideSwitch(f.$, SIDE, 'x-cd34')).kind).toBe('opened')
})

test('a switch spends the remembered click: a later busy agent toasts again for that ticket', async () => {
  // Declined, then switched to it at once because the agent went idle meanwhile; or switched by the
  // second click.
  for (const isConfirmed of [false, true]) {
    const f = fake({ status: 'working' })
    await decideSwitch(f.$, SIDE, 'x-cd34')
    const t2 = f.world.terminals.get('t2')
    if (!isConfirmed && t2 !== undefined) t2.status = 'idle'
    f.clock.now = 1_000
    expect((await decideSwitch(f.$, SIDE, 'x-cd34')).kind, String(isConfirmed)).toBe('opened')
    // x-ab12's busy agent holds the side pane again, in a fresh pane, and x-cd34 is clicked within
    // the window: the same side ticket and the same click as the decline, so only the switch's
    // spending of it stops a switch here.
    const later = laterSide(f)
    f.clock.now = 2_000
    expect(await decideSwitch(f.$, later, 'x-cd34'), String(isConfirmed)).toStrictEqual({ kind: 'declined' })
    expect(f.seen.toasts.at(-1)).toBe(STILL_WORKING)
  }
})

test('a switch whose launch fails still spends the remembered click', async () => {
  const f = fake({ status: 'working', world: { fails: { 'app pane.split': { message: 'no room' } } } })
  await decideSwitch(f.$, SIDE, 'x-cd34')
  f.clock.now = 1_000
  await failure(decideSwitch(f.$, SIDE, 'x-cd34'))
  // x-ab12's busy agent holds the side pane again, and x-cd34 is clicked within the window.
  const later = laterSide(f)
  f.clock.now = 2_000
  expect(await decideSwitch(f.$, later, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(f.seen.toasts).toEqual([STILL_WORKING, STILL_WORKING])
})

test('a confirmation counts only for the side agent its toast named', async () => {
  const f = fake({ status: 'working' })
  expect(await decideSwitch(f.$, SIDE, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  // The side pane changed without a switch: the route closed x-ab12's pane and launched x-ef56,
  // whose agent is busy too. The next click on x-cd34 is within the window.
  f.world.panes.delete('p2')
  const later = laterSide(f, 'x-ef56')
  f.clock.now = 5_000
  expect(await decideSwitch(f.$, later, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(f.seen.toasts.at(-1)).toBe('x-ef56 is still working; click again to switch anyway')
  expect(f.world.panes.get('p5')).toBe('t5')
  // That toast is about x-ef56, so the click after it does switch.
  f.clock.now = 6_000
  expect((await decideSwitch(f.$, later, 'x-cd34')).kind).toBe('opened')
  expect(f.world.panes.has('p5')).toBe(false)
})

// ---------- the activity pane ----------

test('AC: E4: an activity pane that is ours closes before the side agent is exited, and only then the ticket launches', async () => {
  const f = fake({ activity: 'ours' })
  expect(await decideSwitch(f.$, WITH_ACTIVITY, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p4' })
  expect(steps(f)).toEqual(['hc get t2', 'app ls', 'app pane.close p3', ...IDLE_EXIT, ...launchSteps(4)])
  // The look and the close each get Herdr's 10 s.
  expect(f.world.timeouts.slice(1, 3)).toEqual([10_000, 10_000])
  expect([...f.world.panes.keys()]).toEqual(['p1', 'p4'])
  expect(f.world.terminals.get('t3')?.state).toBe('finished')
  // The fresh side pane's record has no activity part.
  expect(f.store.get(KEY)).toStrictEqual(cd34Record(4))
  // On a second click past a busy agent too.
  const busy = fake({ status: 'working', activity: 'ours' })
  await decideSwitch(busy.$, WITH_ACTIVITY, 'x-cd34')
  expect(busy.world.panes.get('p3')).toBe('t3')
  await decideSwitch(busy.$, WITH_ACTIVITY, 'x-cd34')
  expect(steps(busy).slice(0, 5)).toEqual(['hc get t2', 'hc get t2', 'app ls', 'app pane.close p3', 'hc get t2'])
})

test('an activity pane that is not ours is left open and the switch goes on', async () => {
  const cases: [string, Fake][] = [
    ['another terminal', { activity: 'other' }],
    // The window shows no pane p3.
    ['gone', {}],
  ]
  for (const [label, given] of cases) {
    const f = fake(given)
    expect((await decideSwitch(f.$, WITH_ACTIVITY, 'x-cd34')).kind, label).toBe('opened')
    expect(steps(f).slice(0, 3), label).toEqual(['hc get t2', 'app ls', 'hc get t2'])
    expect(steps(f), label).not.toContain('app pane.close p3')
    expect(f.world.panes.has('p2'), label).toBe(false)
  }
  const other = fake({ activity: 'other' })
  await decideSwitch(other.$, WITH_ACTIVITY, 'x-cd34')
  expect(other.world.panes.get('p3')).toBe('t8')
})

test('AC: an activity pane look the window does not answer stops the switch: nothing is closed and the record stays', async () => {
  const cases: [string, Fake, string][] = [
    ['refused', { activity: 'ours', world: { fails: { 'app ls': { message: 'no window (faked)' } } } }, 'no window (faked)'],
    ['rejected', { activity: 'ours', world: { fails: { 'app ls': 'rejects' } } }, 'process.run: herdr-app ls ran past its timeout'],
    // A failed exit status with nothing said is no answer.
    ['exit 1', { activity: 'ours', instead: { 'herdr-app ls': written(1, '', '') } }, 'exit status 1'],
    ['not JSON', { activity: 'ours', instead: { 'herdr-app ls': written(0, 'pane p3\n', '') } }, 'herdr-app gave no answer it could read'],
    ['no spaces', { activity: 'ours', instead: { 'herdr-app ls': written(0, JSON.stringify({ spaces: 'sp1' }), '') } }, 'herdr-app gave no answer it could read'],
  ]
  const record: SideRecord = { ...RECORD, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' }
  for (const [label, given, reason] of cases) {
    const f = fake(given)
    f.store.set(KEY, record)
    const error = await failure(decideSwitch(f.$, WITH_ACTIVITY, 'x-cd34'))
    expect(error.step, label).toBe('herdr-app ls')
    expect(error.message, label).toBe(`herdr-app ls: ${reason}`)
    // The look is the last step: the side agent is not exited, and no pane closes or opens.
    expect(steps(f), label).toEqual(['hc get t2', 'app ls'])
    expect([...f.world.panes.keys()], label).toEqual(['p1', 'p2', 'p3'])
    expect(f.store.get(KEY), label).toStrictEqual(record)
    expect(f.seen.writes, label).toEqual([])
  }
})

test('with no whole activity part nothing is looked up, and a close that fails does not stop the switch', async () => {
  for (const side of [SIDE, { ...WITH_ACTIVITY, activityTerminalId: undefined }, { ...WITH_ACTIVITY, activityPaneId: undefined }]) {
    const f = fake({ activity: 'ours' })
    await decideSwitch(f.$, side, 'x-cd34')
    expect(steps(f), JSON.stringify(side)).toEqual(['hc get t2', ...IDLE_EXIT, ...launchSteps(4)])
  }
  for (const failed of [{ message: 'close failed (faked)' }, 'rejects'] as Failure[]) {
    const f = fake({ activity: 'ours', world: { fails: { 'app pane.close p3': failed } } })
    expect(await decideSwitch(f.$, WITH_ACTIVITY, 'x-cd34'), JSON.stringify(failed)).toStrictEqual({ kind: 'opened', paneId: 'p4' })
    expect(steps(f), JSON.stringify(failed)).toEqual(['hc get t2', 'app ls', 'app pane.close p3', ...IDLE_EXIT, ...launchSteps(4)])
  }
})
