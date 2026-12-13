import type { EngineInterface, FsStat, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { AGENT_LABEL, SidePaneError } from './herdr'
import type { SideRecord } from './herdr'
import { HerdrWorld, NEW_ID } from './herdr-world'
import type { FakeTerminal, Status, WorldInit } from './herdr-world'
import { forgetRole } from './role'
import { openSidePane } from './route'
import { decideSwitch } from './switch'

// openSidePane is called by the noun's open, and a test's own `$` has no env, store or clock, so
// it runs against a stand-in `$` whose `process.run` is herdr-world.ts's fake Herdr: hc's
// terminals and agent statuses, and herdr-app's panes. The main session runs in terminal t1, shown
// in pane p1. Module variables carry over from test to test, so each stand-in starts the role over.
// switch.ts remembers the click it declined in a module variable too; each stand-in's clock starts
// an hour after the last one's, so no click lands within another test's 15 seconds (D14).

const MAIN = 't1'
const KEY = `side:${MAIN}`
const DIR = '/repo/.tickets'
const ENV: Record<string, string> = { HC_TERMINAL_ID: MAIN, TICKETS_DIR: DIR }

const AB12: SideRecord = { ticketId: 'x-ab12', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-ab12' }
const AB12_ACTIVITY: SideRecord = { ...AB12, activityPaneId: 'p3', activityTerminalId: 't3', activityTicketId: 'x-ab12' }
const CD34: SideRecord = { ticketId: 'x-cd34', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-cd34' }
// x-ab12's recorded conversation (R3), which a click resumes.
const AB12_SESSION = { [`session:${DIR}:x-ab12`]: { sessionId: 'S1', cwd: '/repo' } }

// A live Claude labeled as the side agent `name` (E3), with `status`.
function agent(name: string, status: Status): FakeTerminal {
  return { labels: { [AGENT_LABEL]: name }, status, argv: ['claude'] }
}

// A terminal whose program has ended, still shown in its pane (a close that failed, say).
const ENDED: FakeTerminal = { state: 'finished', exitCode: 1, argv: ['claude'] }
// A run-activity pane's watch.
const WATCH: FakeTerminal = { argv: ['run-tickets-status'] }

// Another main session's side agent for x-ab12, in its own pane.
const THEIRS = { terminals: { t35: agent('tp-x-ab12', 'idle') }, panes: { p35: 't35' } }

// What a faked call does instead of going to the world: answers this, or rejects with it.
type Instead = ProcessRunResult | { rejects: unknown }
type Fake = {
  env?: Record<string, string>
  store?: Record<string, unknown>
  // The world beyond the main session's terminal and pane, which every world has.
  world?: WorldInit
  // Calls answered otherwise, by the start of their argv joined with spaces (`hc ls`).
  instead?: Record<string, Instead>
}

function written(exitCode: number, stdout: string, stderr: string): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

let clockBase = 0

function fake(given: Fake = {}) {
  forgetRole()
  clockBase += 3_600_000
  const now = clockBase
  const base = given.world ?? {}
  const world = new HerdrWorld({
    ...base,
    terminals: { [MAIN]: { argv: ['claude'] }, ...base.terminals },
    panes: { p1: MAIN, ...base.panes },
  })
  const seen = { toasts: [] as string[], others: [] as string[][] }
  const store = new Map<string, unknown>(Object.entries(given.store ?? {}))

  const run = async (argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> => {
    const key = Object.keys(given.instead ?? {}).find(start => argv.join(' ').startsWith(start))
    if (key !== undefined) {
      world.runs.push([...argv])
      world.timeouts.push(init?.timeoutMs)
      const instead = given.instead?.[key] as Instead
      if ('rejects' in instead) throw instead.rejects
      return instead
    }
    const answered = await world.run(argv, init)
    if (answered !== undefined) return answered
    seen.others.push([...argv])
    return written(127, '', `${argv[0]}: not faked`)
  }

  const $ = {
    env: { get: async (name: string) => (given.env ?? ENV)[name] },
    session: { root: async () => '/repo', surfaces: async () => ['terminal'] },
    fs: {
      stat: async (path: string): Promise<FsStat> => {
        throw new Error(`ENOENT: no such file or directory, stat '${path}'`)
      },
    },
    clock: { now: async () => now, sleep: async () => {} },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
      delete: async (key: string) => {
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
  return { $: $ as unknown as EngineInterface, world, seen, store }
}

function steps(f: ReturnType<typeof fake>): string[] {
  return f.world.steps()
}

// The calls that change something in Herdr: everything but the looks (`hc get`, `hc ls`,
// `app ls`) and `hc wait`.
const CHANGING = /^(uuidgen|app pane\.split|app pane\.close|app pane\.resize|app agent\.focus|hc label|hc keys|hc send)\b/

function changes(f: ReturnType<typeof fake>): string[] {
  return steps(f).filter(step => CHANGING.test(step))
}

// The lookup of the live agent named `name` (E3).
function listed(name: string): string {
  return `hc ls --label ${AGENT_LABEL}=${name}`
}

// launch's steps for side agent `name` in pane p<n> showing terminal t<n>, split from a main
// session 200 columns wide: a new session id when `isFresh`, the main pane looked up, the split,
// the label, the narrowing (both widths read until settled, a 120 px probe, widths read again, the
// rest of the way: 200 px to 30% of the width), the wait for Claude and the look at how it started.
function launchSteps(n: number, name: string, isFresh: boolean): string[] {
  const [pane, terminal] = [`p${n}`, `t${n}`]
  const settle = [`hc get ${terminal}`, `hc get ${MAIN}`, `hc get ${terminal}`, `hc get ${MAIN}`]
  return [
    ...(isFresh ? ['uuidgen'] : []),
    'app ls',
    'app pane.split p1 right',
    `hc label ${terminal} ${AGENT_LABEL}=${name}`,
    ...settle,
    `app pane.resize ${pane} right 120`,
    ...settle,
    `app pane.resize ${pane} right 200`,
    `hc wait ${terminal}`,
    `hc get ${terminal}`,
  ]
}

// The changing part of launchSteps.
function launchChanges(n: number, name: string, isFresh: boolean): string[] {
  return launchSteps(n, name, isFresh).filter(step => CHANGING.test(step))
}

function recordOf(ticketId: string, n: number): SideRecord {
  return { ticketId, paneId: `p${n}`, paneTerminalId: `t${n}`, agentName: `tp-${ticketId}` }
}

async function failure(promise: Promise<unknown>): Promise<SidePaneError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(SidePaneError)
  return error as SidePaneError
}

// ---------- step 5: no record ----------

test('AC: with no record, a click launches the ticket in a new side pane and returns opened', async () => {
  const f = fake()
  expect(await openSidePane(f.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p2' })
  expect(steps(f)).toEqual([listed('tp-x-ab12'), ...launchSteps(2, 'tp-x-ab12', true)])
  expect(f.store.get(KEY)).toStrictEqual(AB12)
  // The side pane is narrowed to 30% of the width, at least 44 columns.
  expect(f.world.terminals.get('t2')?.cols).toBe(60)
  expect(f.world.splitArgvs()[0]).toEqual([
    '/bin/sh',
    '-c',
    'cd -- "$0" && exec "$@"',
    '/repo',
    'env',
    'TICKET_PANES_TICKET=x-ab12',
    `TICKETS_DIR=${DIR}`,
    'TICKET_PANES_CWD=/repo',
    'CLAUDE_SIDE_SESSION=ticket-panes',
    'claude',
    '--session-id',
    NEW_ID,
    '-n',
    'ticket x-ab12',
  ])
  // A record whose side pane is no longer ours counts as none: readSide drops it, and the pane is
  // left alone.
  const stranger = fake({ store: { [KEY]: AB12 }, world: { terminals: { t9: WATCH }, panes: { p2: 't9' } } })
  expect(await openSidePane(stranger.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p10' })
  expect(steps(stranger)).toEqual(['app ls', listed('tp-x-ab12'), ...launchSteps(10, 'tp-x-ab12', true)])
  expect(stranger.world.panes.get('p2')).toBe('t9')
  expect(stranger.store.get(KEY)).toStrictEqual(recordOf('x-ab12', 10))
})

test('an unlabeled agent, or one labeled for another ticket, is not the clicked ticket\'s', async () => {
  const f = fake({
    world: { terminals: { t5: { status: 'idle', argv: ['claude'] }, t6: agent('tp-x-cd34', 'idle') }, panes: { p5: 't5', p6: 't6' } },
  })
  expect(await openSidePane(f.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p7' })
  expect(changes(f)).toEqual(launchChanges(7, 'tp-x-ab12', true))
})

test('a labeled terminal that has finished is no agent for the ticket', async () => {
  const f = fake({ world: { terminals: { t5: { ...ENDED, labels: { [AGENT_LABEL]: 'tp-x-ab12' } } } } })
  expect(await openSidePane(f.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p6' })
})

test('an hc ls entry without a live address shows no agent', async () => {
  const entries = [[{ state: 'live' }], [{ address: 7, state: 'live' }], [{ address: 't5', state: 'finished' }], []]
  for (const terminals of entries) {
    const f = fake({ instead: { 'hc ls': written(0, JSON.stringify({ terminals }), '') } })
    expect(await openSidePane(f.$, 'x-ab12'), JSON.stringify(terminals)).toStrictEqual({ kind: 'opened', paneId: 'p2' })
  }
})

test('a launch that fails rejects with its SidePaneError, for the noun to report (D13)', async () => {
  const f = fake({ world: { fails: { 'app pane.split': { message: 'no room to split p1' } } } })
  expect((await failure(openSidePane(f.$, 'x-ab12'))).message).toBe('pane split: no room to split p1')
  expect(f.store.has(KEY)).toBe(false)
})

test('a label hc refuses counts as a failed start: the pane closes and nothing is recorded', async () => {
  const f = fake({ world: { fails: { 'hc label': { kind: 'finished', message: 'terminal t2 has finished' } } } })
  const error = await failure(openSidePane(f.$, 'x-ab12'))
  expect(error.step).toBe('agent start')
  expect(error.message).toBe('agent start: hc label: terminal t2 has finished')
  expect(changes(f)).toEqual(['uuidgen', 'app pane.split p1 right', `hc label t2 ${AGENT_LABEL}=tp-x-ab12`, 'app pane.close p2'])
  expect(f.world.panes.has('p2')).toBe(false)
  expect(f.store.has(KEY)).toBe(false)
})

// ---------- steps 2 and 3: the record shows the ticket ----------

test('AC: with the record showing the ticket and its agent live, a click focuses that agent and returns focused-own', async () => {
  for (const status of ['idle', 'working', 'blocked'] as Status[]) {
    const f = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: agent('tp-x-ab12', status) }, panes: { p2: 't2' } } })
    expect(await openSidePane(f.$, 'x-ab12'), status).toStrictEqual({ kind: 'focused-own', paneId: 'p2' })
    expect(steps(f), status).toEqual(['app ls', 'hc get t2', listed('tp-x-ab12'), 'app agent.focus t2'])
    expect(f.world.stepTimeouts()).toEqual([10_000, 10_000, 10_000, 10_000])
    expect(f.store.get(KEY)).toStrictEqual(AB12)
  }
})

test('AC: after the side Claude exited and its panes closed, a click on its ticket splits a fresh pane that resumes the recorded conversation', async () => {
  // The side pane closed as its Claude ended, and the activity pane below it as the side session
  // left; hc still keeps both terminals as finished. The record still names both panes.
  const f = fake({ store: { [KEY]: AB12_ACTIVITY, ...AB12_SESSION }, world: { terminals: { t2: ENDED, t3: { ...WATCH, state: 'finished' } } } })
  expect(await openSidePane(f.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p4' })
  expect(steps(f)).toEqual(['app ls', 'app ls', listed('tp-x-ab12'), ...launchSteps(4, 'tp-x-ab12', false)])
  expect(f.world.splitArgvs()[0]?.slice(-4)).toEqual(['--resume', 'S1', '-n', 'ticket x-ab12'])
  expect(f.store.get(KEY)).toStrictEqual(recordOf('x-ab12', 4))
})

test('AC: with the record\'s pane still open and its agent exited, a click closes its panes and splits a fresh one that resumes the conversation', async () => {
  // A Claude that crashed or was killed while its pane stayed, or a close that failed as it exited.
  const f = fake({
    store: { [KEY]: AB12_ACTIVITY, ...AB12_SESSION },
    world: { terminals: { t2: ENDED, t3: WATCH }, panes: { p2: 't2', p3: 't3' } },
  })
  expect(await openSidePane(f.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p4' })
  expect(steps(f)).toEqual([
    'app ls',
    'app ls',
    'hc get t2',
    listed('tp-x-ab12'),
    listed('tp-x-ab12'),
    'app pane.close p3',
    'app pane.close p2',
    ...launchSteps(4, 'tp-x-ab12', false),
  ])
  expect([...f.world.panes.keys()]).toEqual(['p1', 'p4'])
  expect(f.store.get(KEY)).toStrictEqual(recordOf('x-ab12', 4))
  // A live terminal in the pane that no longer carries the agent's label counts as exited too.
  const relabeled = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: { status: 'idle', argv: ['claude'] } }, panes: { p2: 't2' } } })
  expect(await openSidePane(relabeled.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p3' })
  expect(changes(relabeled)).toEqual(['app pane.close p2', ...launchChanges(3, 'tp-x-ab12', true)])
  // Claude starting there on a question is still opened, and says it waits (D15).
  const asks = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: ENDED }, panes: { p2: 't2' }, starts: ['blocked'] } })
  expect(await openSidePane(asks.$, 'x-ab12')).toStrictEqual({ kind: 'opened', paneId: 'p3', waiting: true })
  expect(changes(asks)).toEqual(['app pane.close p2', ...launchChanges(3, 'tp-x-ab12', true)])
  expect(asks.seen.toasts).toEqual(['x-ab12 needs an answer in the side pane'])
  expect(asks.store.get(KEY)).toStrictEqual(recordOf('x-ab12', 3))
})

test('a focus the window refuses rejects with a SidePaneError naming agent focus', async () => {
  const own = fake({
    store: { [KEY]: AB12 },
    world: { terminals: { t2: agent('tp-x-ab12', 'idle') }, panes: { p2: 't2' }, fails: { 'app agent.focus': { message: 'focus failed (faked)' } } },
  })
  const error = await failure(openSidePane(own.$, 'x-ab12'))
  expect(error.step).toBe('agent focus')
  expect(error.message).toBe('agent focus: focus failed (faked)')
  // The same for an agent outside the record; nothing is launched in its place.
  const foreign = fake({ world: { ...THEIRS, fails: { 'app agent.focus': 'rejects' } } })
  expect((await failure(openSidePane(foreign.$, 'x-ab12'))).message).toBe('agent focus: process.run: herdr-app agent.focus ran past its timeout')
  expect(changes(foreign)).toEqual(['app agent.focus t35'])
})

// ---------- steps 2 and 4: the record shows another ticket ----------

test('AC: with the record showing another ticket whose agent exited, a click closes its panes and launches the clicked one', async () => {
  const f = fake({ store: { [KEY]: AB12_ACTIVITY }, world: { terminals: { t2: ENDED, t3: WATCH }, panes: { p2: 't2', p3: 't3' } } })
  expect(await openSidePane(f.$, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p4' })
  expect(steps(f)).toEqual([
    'app ls',
    'app ls',
    'hc get t2',
    listed('tp-x-cd34'),
    listed('tp-x-ab12'),
    'app pane.close p3',
    'app pane.close p2',
    ...launchSteps(4, 'tp-x-cd34', true),
  ])
  // Each call has a time of its own: 10 s, and 45 s for launch's wait for Claude.
  const waitAt = steps(f).indexOf('hc wait t4')
  expect(f.world.stepTimeouts()).toEqual(steps(f).map((_, at) => (at === waitAt ? 45_000 : 10_000)))
  expect([...f.world.panes.keys()]).toEqual(['p1', 'p4'])
  expect(f.store.get(KEY)).toStrictEqual(recordOf('x-cd34', 4))
  // With no activity pane, only the side pane closes.
  const plain = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: ENDED }, panes: { p2: 't2' } } })
  expect(await openSidePane(plain.$, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p3' })
  expect(changes(plain)).toEqual(['app pane.close p2', ...launchChanges(3, 'tp-x-cd34', true)])
})

test('closing a side pane whose agent exited sends nothing to an agent that took its name since', async () => {
  // Another main session's side agent for x-ab12, started after ours exited, carries the label.
  const f = fake({
    store: { [KEY]: AB12 },
    world: { terminals: { t2: ENDED, t51: agent('tp-x-ab12', 'working') }, panes: { p2: 't2', p51: 't51' } },
  })
  expect(await openSidePane(f.$, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p52' })
  expect(steps(f).filter(step => step.includes('t51') || step.includes('p51'))).toEqual([])
  expect(f.world.panes.get('p51')).toBe('t51')
  expect(f.world.terminals.get('t51')?.status).toBe('working')
})

test('a side pane that will not close still gives way to the clicked ticket, as herdr.ts closes', async () => {
  const f = fake({
    store: { [KEY]: AB12 },
    world: { terminals: { t2: ENDED }, panes: { p2: 't2' }, fails: { 'app pane.close': { message: 'close failed (faked)' } } },
  })
  expect(await openSidePane(f.$, 'x-cd34')).toStrictEqual({ kind: 'opened', paneId: 'p3' })
  expect(changes(f)).toEqual(['app pane.close p2', ...launchChanges(3, 'tp-x-cd34', true)])
})

test('AC: with the record showing another ticket whose agent is working, a click returns declined and changes nothing', async () => {
  const f = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: agent('tp-x-ab12', 'working') }, panes: { p2: 't2' } } })
  expect(await openSidePane(f.$, 'x-cd34')).toStrictEqual({ kind: 'declined' })
  expect(changes(f)).toEqual([])
  expect(f.seen.toasts).toEqual(['x-ab12 is still working; click again to switch anyway'])
  expect(f.world.panes.get('p2')).toBe('t2')
  expect(f.world.terminals.get('t2')?.state).toBe('live')
  expect(f.store.get(KEY)).toStrictEqual(AB12)
})

test('D3: a click on another ticket while the side agent is live answers what decideSwitch answers for it', async () => {
  for (const status of ['idle', 'working'] as Status[]) {
    const given = (): Fake => ({ store: { [KEY]: AB12 }, world: { terminals: { t2: agent('tp-x-ab12', status) }, panes: { p2: 't2' } } })
    const direct = fake(given())
    const decided = await decideSwitch(direct.$, { ...AB12, sideAgentLive: true }, 'x-cd34')
    const routed = fake(given())
    expect(await openSidePane(routed.$, 'x-cd34'), status).toStrictEqual(decided)
    expect([...routed.world.panes], status).toEqual([...direct.world.panes])
    expect(routed.store.get(KEY), status).toStrictEqual(direct.store.get(KEY))
  }
})

// ---------- step 1: an agent for the ticket outside the record ----------

test('AC: E11: a live agent labeled for the ticket outside the record is focused, nothing is launched, and the click returns focused-foreign', async () => {
  const cases: [string, Fake, string][] = [
    ['no record', { world: THEIRS }, 'p35'],
    // Our pane showed x-ab12, but its agent exited; the label is carried in another pane.
    ['our agent exited', { store: { [KEY]: AB12 }, world: { terminals: { t2: ENDED, ...THEIRS.terminals }, panes: { p2: 't2', ...THEIRS.panes } } }, 'p35'],
    // Our pane shows x-cd34, live: no switch is asked for.
    [
      'another ticket live',
      { store: { [KEY]: CD34 }, world: { terminals: { t2: agent('tp-x-cd34', 'working'), ...THEIRS.terminals }, panes: { p2: 't2', ...THEIRS.panes } } },
      'p35',
    ],
    // An agent labeled for the ticket in our side pane, while the record names another agent there.
    ['another name recorded', { store: { [KEY]: CD34 }, world: { terminals: { t2: agent('tp-x-ab12', 'idle') }, panes: { p2: 't2' } } }, 'p2'],
    // Our pane shows x-cd34, live, but hc get missed it: focusing the clicked ticket's agent
    // touches nothing of ours, so step 1 still comes first.
    [
      'hc get missed our live agent',
      {
        store: { [KEY]: CD34 },
        world: {
          terminals: { t2: agent('tp-x-cd34', 'working'), ...THEIRS.terminals },
          panes: { p2: 't2', ...THEIRS.panes },
          fails: { 'hc get t2': { kind: 'not_found', message: 'no terminal t2' } },
        },
      },
      'p35',
    ],
  ]
  for (const [label, given, paneId] of cases) {
    const f = fake(given)
    expect(await openSidePane(f.$, 'x-ab12'), label).toStrictEqual({ kind: 'focused-foreign', paneId })
    expect(changes(f), label).toEqual([`app agent.focus t${paneId.slice(1)}`])
    expect(f.store.get(KEY), label).toStrictEqual(given.store?.[KEY])
  }
  // Without a record: the lookup, the focus, then the window look for the pane it is in.
  const plain = fake({ world: THEIRS })
  await openSidePane(plain.$, 'x-ab12')
  expect(steps(plain)).toEqual([listed('tp-x-ab12'), 'app agent.focus t35', 'app ls'])
})

test('an agent list hc does not give stops the click before anything changes', async () => {
  const cases: [Fake['instead'] | undefined, WorldInit['fails'] | undefined, string][] = [
    [undefined, { 'hc ls': 'rejects' }, 'agent list: process.run: hc ls ran past its timeout'],
    [undefined, { 'hc ls': { kind: 'server', message: 'hc failed (faked)' } }, 'agent list: hc failed (faked)'],
    [{ 'hc ls': { rejects: 'hc is not installed' } }, undefined, 'agent list: hc is not installed'],
    [{ 'hc ls': written(2, '', '\nusage: hc ls\n  more\n') }, undefined, 'agent list: usage: hc ls'],
    [{ 'hc ls': written(3, '', '') }, undefined, 'agent list: exit status 3'],
    // An answer with no list of terminals is no list.
    [{ 'hc ls': written(0, JSON.stringify({ machines: [] }), '') }, undefined, 'agent list: hc gave no answer it could read'],
    [{ 'hc ls': written(0, JSON.stringify({ terminals: 't5' }), '') }, undefined, 'agent list: hc gave no answer it could read'],
    [{ 'hc ls': written(0, 'not json', '') }, undefined, 'agent list: hc gave no answer it could read'],
  ]
  for (const [instead, fails, message] of cases) {
    // Without the list, this click would close our pane and launch the ticket in a fresh one.
    const f = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: ENDED }, panes: { p2: 't2' }, fails }, instead })
    const error = await failure(openSidePane(f.$, 'x-ab12'))
    expect(error.step, message).toBe('agent list')
    expect(error.message).toBe(message)
    expect(changes(f), message).toEqual([])
    expect(f.store.get(KEY)).toStrictEqual(AB12)
  }
})

test('D13: a side agent hc lists live in its terminal but hc get did not show live stops the click before anything changes', async () => {
  const cases: [string, SideRecord, Record<string, unknown>][] = [
    // Without the stop, the click would close the working agent's pane and resume its conversation
    // in a second Claude.
    ['same ticket, with a recorded conversation', AB12, { [`session:${DIR}:x-ab12`]: { sessionId: 'old-session', cwd: '/repo' } }],
    // Without the stop, the click would close the working agent's pane (D3).
    ['another ticket', CD34, {}],
  ]
  for (const [label, record, sessions] of cases) {
    // hc's get says not found, but its list shows the agent there.
    const f = fake({
      store: { [KEY]: record, ...sessions },
      world: { terminals: { t2: agent(record.agentName, 'working') }, panes: { p2: 't2' }, fails: { 'hc get t2': { kind: 'not_found', message: 'no terminal t2' } } },
    })
    const error = await failure(openSidePane(f.$, 'x-ab12'))
    expect(error.step, label).toBe('agent get')
    expect(error.message, label).toBe(`agent get: hc lists ${record.agentName} as t2 but did not show it live`)
    expect(changes(f), label).toEqual([])
    expect(f.world.panes.get('p2'), label).toBe('t2')
    expect(f.world.terminals.get('t2')?.state, label).toBe('live')
    expect(f.store.get(KEY), label).toStrictEqual(record)
    // An hc get that does not answer at all stops the click in readSide, before the list.
    const blind = fake({
      store: { [KEY]: record, ...sessions },
      world: { terminals: { t2: agent(record.agentName, 'working') }, panes: { p2: 't2' }, fails: { 'hc get t2': 'rejects' } },
    })
    const unanswered = await failure(openSidePane(blind.$, 'x-ab12'))
    expect(unanswered.message, label).toBe('hc get: process.run: hc get ran past its timeout')
    expect(steps(blind), label).toEqual(['app ls', 'hc get t2'])
    expect(changes(blind), label).toEqual([])
    expect(blind.store.get(KEY), label).toStrictEqual(record)
  }
})

test('a window look that fails stops the click before anything changes', async () => {
  const f = fake({ store: { [KEY]: AB12 }, world: { terminals: { t2: ENDED }, panes: { p2: 't2' }, fails: { 'app ls': { message: 'no window (faked)' } } } })
  const error = await failure(openSidePane(f.$, 'x-ab12'))
  expect(error.message).toBe('herdr-app ls: no window (faked)')
  expect(steps(f)).toEqual(['app ls'])
  expect(f.store.get(KEY)).toStrictEqual(AB12)
})

// ---------- R4 ----------

test('D12: a side session, or a session not in a Herdr terminal, opens no side pane and runs no Herdr command', async () => {
  const side = fake({ env: { ...ENV, TICKET_PANES_TICKET: 'x-cd34' } })
  const error = await failure(openSidePane(side.$, 'x-ab12'))
  expect(error.step).toBe('side session')
  expect(error.message).toBe('side session: opens no side pane of its own')
  expect(side.world.runs).toEqual([])
  expect(side.store.size).toBe(0)
  const outside = fake({ env: { TICKETS_DIR: DIR } })
  expect((await failure(openSidePane(outside.$, 'x-ab12'))).step).toBe('herdr terminal')
  expect(outside.world.runs).toEqual([])
})
