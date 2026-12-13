import type { On, PaneOpenArgs, ProcessRunResult } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock, Plugin } from 'claude-code/testing'

import { AGENT_LABEL } from './herdr'
import type { SideRecord } from './herdr'
import { HerdrWorld } from './herdr-world'
import type { WorldInit } from './herdr-world'
import { paneTicketRef } from './role'

// noun.tsx through the engine. The plugin loads fresh for each test, so its lock and caches start
// over. A test's own `$` carries no plugin noun and no `ui.close`, so an inline plugin (`caller`)
// makes the calls a ticket button would: `/open-ticket <json>` calls `$.ticketPanes.open(<json>)`,
// `/tickets-available` calls `$.ticketPanes.available({})`, and `/close-pane <id>` closes a pane
// with `$.ui.close`, which raises `ui.close` as the person's close does (origin `plugin` there). The
// test's hooks stand in for the world beneath: the environment, the clock, the store, the ticket
// files, Herdr (hc and herdr-app, faked by herdr-world.ts) and the run lookup (faked by
// `process.run`), and the surface's panes and toasts. They do not hook `ticketPanes.*`: the engine
// refuses that (`the $ build failed (registered ticketPanes.open, but no loaded plugin provides
// $.ticketPanes)`), and such a hook never runs.

const DIR = '/repo/.tickets'
// The main session runs in terminal t1, which the window shows in pane p1.
const MAIN = 't1'
const KEY = `side:${MAIN}`
const MAIN_ENV = { HC_TERMINAL_ID: MAIN, TICKETS_DIR: DIR }
const SIDE_ENV = { TICKET_PANES_TICKET: 'x-ef56', HC_TERMINAL_ID: 't9', TICKETS_DIR: DIR }
const PANE_ID = 'ticket-panes'
const PANE_PROPS = { title: 'x-ab12', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const
const SURFACES = ['terminal', 'desktop'] as const
const NO_ROOM = 'the terminal is 80 columns, under the 110 a pane needs (faked)'
// Long enough for every wait of a launch (the narrowing's width reads), short of a held lookup.
const LAUNCH_MS = 1000

const AB12: SideRecord = { ticketId: 'x-ab12', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-ab12' }
const CD34: SideRecord = { ticketId: 'x-cd34', paneId: 'p2', paneTerminalId: 't2', agentName: 'tp-x-cd34' }

// The window with only the main session in it.
const MAIN_ONLY: WorldInit = { terminals: { t1: {} }, panes: { p1: 't1' } }

// The window with the main session and, in pane p2, a side agent named `name` with `status`.
function withSide(name: string, status: 'idle' | 'working'): WorldInit {
  return {
    terminals: { t1: {}, t2: { status, labels: { [AGENT_LABEL]: name } } },
    panes: { p1: 't1', p2: 't2' },
  }
}

function ticketText(id: string, title: string): string {
  return [
    '---',
    `id: ${id}`,
    'status: open',
    'type: task',
    'priority: 2',
    '---',
    `# ${title}`,
    '',
    `What ${id} is for.`,
    '',
    '## Notes',
    '',
    '**2030-03-01T11:00:00Z**',
    '',
    `A note on ${id}.`,
    '',
  ].join('\n')
}

const FILES: Record<string, string> = {
  [`${DIR}/x-ab12.md`]: ticketText('x-ab12', 'Widen the widget'),
  [`${DIR}/x-cd34.md`]: ticketText('x-cd34', 'Narrow the widget'),
  [`${DIR}/x-ef56.md`]: ticketText('x-ef56', 'Paint the widget'),
  // A ticket file whose name a number would also read as.
  [`${DIR}/42.md`]: ticketText('42', 'Count the widgets'),
}

type World = {
  time: MockClock
  herdr: HerdrWorld
  // While set, the run lookup answers only once the clock has moved this far.
  lookupHoldMs: number
  // How `$.ui.open` answers: placed, not placed, or refused.
  openAnswer: 'placed' | 'unplaced' | 'refused'
  // Whether a close of the pane is refused beneath the plugin.
  isCloseRefused: boolean
  // The ids of the panes the engine lists as open (`$.ui.panes()`): added by an open that is not
  // refused, dropped by a close that is not.
  openPanes: Set<string>
  // Every command run, each in short (herdr-world's steps, `lookup <id>` for the run lookup, and
  // the argv joined for anything else), every path stat'd, each `$.ui.open` argument, each toast,
  // each pane close that reached the surface (refused or not), and each `paneTicket` written.
  runs: string[]
  stats: string[]
  opens: PaneOpenArgs[]
  toasts: string[]
  closes: string[]
  paneTickets: unknown[]
  // What the plugins' store holds, as their writes leave it (the test's own `$` has no store).
  stored: Map<string, unknown>
}

function written(exitCode: number, stdout: string, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

// The world beneath the plugin, in an environment of `env`, with `store` in `$.store` and Herdr as
// `herdr` sets it up (the main session's window alone unless given).
function world(on: On, env: Record<string, string>, store: Record<string, unknown> = {}, herdr: WorldInit = MAIN_ONLY): World {
  const w = {
    herdr: new HerdrWorld(herdr),
    lookupHoldMs: 0,
    openAnswer: 'placed',
    isCloseRefused: false,
    openPanes: new Set<string>(),
    runs: [],
    stats: [],
    opens: [],
    toasts: [],
    closes: [],
    paneTickets: [],
    stored: new Map(Object.entries(store)),
  } as Omit<World, 'time'> as World
  // Ahead of the mocked store, which answers the bare events, so these have a matcher.
  on('store.set', {}, ($, e, next) => {
    w.stored.set(e.key, e.value)
    return next(e)
  })
  on('store.delete', {}, ($, e, next) => {
    w.stored.delete(e.key)
    return next(e)
  })
  w.time = mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  mock.store(on, store)
  on('session.root', () => ({ value: '/repo' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('fs.stat', ($, e) => {
    w.stats.push(e.path)
    const text = FILES[e.path]
    if (text === undefined) return { deny: `ENOENT: no such file or directory, stat '${e.path}'` }
    return { value: { kind: 'file', size: text.length, mtimeMs: 100, isLink: false } }
  })
  on('fs.read', ($, e) => {
    const text = FILES[e.path]
    return text === undefined ? { deny: `ENOENT: no such file or directory, open '${e.path}'` } : { value: text }
  })
  on('fs.exists', ($, e) => ({ value: FILES[e.path] !== undefined }))
  on('process.run', async ($, e) => {
    const herdrAnswer = w.herdr.run(e.argv, e.init)
    // The step is noted before the answer, so a call that rejects is seen too.
    const [command, ...args] = e.argv
    const isHerdr = command === 'hc' || command === 'herdr-app' || command === '/usr/bin/uuidgen'
    // The focus bookkeeping around a split is left out, as `steps()` leaves it out.
    const step = isHerdr ? w.herdr.lastStep() : undefined
    if (step !== undefined) w.runs.push(step)
    const answered = await herdrAnswer
    if (answered !== undefined) return { value: answered }
    if (command === 'run-tickets-status' && args[0] === '--find-ticket') {
      w.runs.push(`lookup ${args[1]}`)
      if (w.lookupHoldMs > 0) await w.time.sleep(w.lookupHoldMs)
      return { value: written(1, '') } // in no running run
    }
    w.runs.push(e.argv.join(' '))
    return { value: written(127, '', `${command}: command not found`) }
  })
  on('state.set', paneTicketRef, ($, e, next) => {
    w.paneTickets.push(e.value)
    return next(e)
  })
  on('ui.open', ($, e) => {
    w.opens.push({ ...e })
    if (w.openAnswer === 'refused') return { deny: 'no pane can open here (faked)' }
    w.openPanes.add(e.id)
    return { value: w.openAnswer === 'placed' ? { isPlaced: true } : { isPlaced: false, reason: NO_ROOM } }
  })
  on('ui.close', ($, e) => {
    w.closes.push(e.id)
    if (w.isCloseRefused) return { deny: 'the pane stays (faked)' }
    w.openPanes.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: [...w.openPanes].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })) }))
  on('ui.toast', ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  return w
}

// Stands in for a ticket button: its command makes the call a press would. A call that rejects
// fails the command's hook, so `$.command.run` then rejects too.
const CALLER: Plugin = {
  name: 'caller',
  register(on) {
    on('command.run', { command: 'open-ticket' }, async ($, e) => {
      await $.ticketPanes.open(JSON.parse(e.args))
      return { text: 'opened' }
    })
    on('command.run', { command: 'tickets-available' }, async $ => ({ text: JSON.stringify(await $.ticketPanes.available({})) }))
    on('command.run', { command: 'close-pane' }, async ($, e) => {
      await $.ui.close({ id: e.args })
      return { text: 'closed' }
    })
  },
}
const WITH_CALLER = { plugins: [CALLER] }

function command(name: string, args: string) {
  return { command: name, args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const
}

// A press on a button for ticket `id` (any value, for the calls another plugin could make).
async function open($: Engine, id: unknown): Promise<void> {
  await $.command.run(command('open-ticket', JSON.stringify({ id })))
}

// A press in a main session in Herdr: a launch waits on the clock while it narrows the side pane,
// so the clock moves on until the open is through.
async function openInHerdr($: Engine, w: World, id: unknown): Promise<void> {
  const opened = open($, id)
  await w.time.advance(LAUNCH_MS)
  await opened
}

// Closes the pane `id`; a close refused beneath rejects.
async function close($: Engine, id: string = PANE_ID): Promise<void> {
  await $.command.run(command('close-pane', id))
}

function mountPane($: Engine, surface: (typeof SURFACES)[number] = 'terminal') {
  return $.ui.mount({ plugin: 'ticket-panes', surface, component: 'Pane', requestId: PANE_ID, props: PANE_PROPS })
}

type Pane = Awaited<ReturnType<typeof mountPane>>

async function texts(ui: Pane): Promise<string[]> {
  return (await ui.findAll({ type: 'Text' })).map(t => t.text)
}

function lookups(w: World): string[] {
  return w.runs.filter(step => step.startsWith('lookup '))
}

const PANE_OPEN = (id: string) => ({ id: PANE_ID, title: id, focus: true, closeOnEscape: true })
const LIST_AB12 = `hc ls --label ${AGENT_LABEL}=tp-x-ab12`

// ---------- available ----------

// The noun's stub rejects, so an answer is the plugin's hook.
test('AC: available({}) resolves true', WITH_CALLER, async ($, on) => {
  world(on, MAIN_ENV)
  expect(await $.command.run(command('tickets-available', ''))).toMatchObject({ text: 'true' })
})

// ---------- a main session in Herdr ----------

test('AC: with no side pane, a main session in Herdr launches the ticket, then looks up its run activity', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV)
  await openInHerdr($, w, 'x-ab12')
  // The window shows this session's terminal, so it is in Herdr; no agent is named for the ticket.
  expect(w.runs.slice(0, 6)).toEqual(['app ls', LIST_AB12, 'uuidgen', 'app ls', 'app pane.split p1 right', `hc label t2 ${AGENT_LABEL}=tp-x-ab12`])
  // The lookup comes once the side pane is placed (its start read), then readSide's looks.
  const at = w.runs.indexOf('lookup x-ab12')
  expect(w.runs.slice(at - 2)).toEqual(['hc wait t2', 'hc get t2', 'lookup x-ab12', 'app ls', 'hc get t2'])
  expect(lookups(w)).toEqual(['lookup x-ab12'])
  expect(w.stored.get(KEY)).toEqual({ ...AB12 })
  expect(w.opens).toEqual([])
  expect(w.toasts).toEqual([])
})

test('AC: a click that focuses the side agent already on the ticket looks up its run activity', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, { [KEY]: AB12 }, withSide('tp-x-ab12', 'working'))
  await openInHerdr($, w, 'x-ab12')
  expect(w.runs).toContain('app agent.focus t2')
  expect(w.runs.indexOf('lookup x-ab12')).toBeGreaterThan(w.runs.indexOf('app agent.focus t2'))
  expect(w.runs.filter(step => step.startsWith('app pane.split'))).toEqual([])
  expect(w.opens).toEqual([])
  expect(w.toasts).toEqual([])
})

test('D15: a side agent that started on a question still gets its run activity looked up, and says it waits', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, { ...MAIN_ONLY, starts: ['blocked'] })
  await openInHerdr($, w, 'x-ab12')
  expect(lookups(w)).toEqual(['lookup x-ab12'])
  expect(w.toasts).toEqual(['x-ab12 needs an answer in the side pane'])
  expect(w.opens).toEqual([])
})

test('AC: a click that focuses an agent for the ticket outside our record looks up no run activity (E11)', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, {
    terminals: { t1: {}, t7: { status: 'idle', labels: { [AGENT_LABEL]: 'tp-x-ab12' } } },
    panes: { p1: 't1', p7: 't7' },
  })
  await openInHerdr($, w, 'x-ab12')
  // The last `app ls` finds the pane the focused agent is in.
  expect(w.runs).toEqual(['app ls', LIST_AB12, 'app agent.focus t7', 'app ls'])
  expect(w.opens).toEqual([])
  expect(w.toasts).toEqual([])
})

test('AC: a click the switch declines looks up no run activity and shows only the decline (D3)', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, { [KEY]: CD34 }, withSide('tp-x-cd34', 'working'))
  await openInHerdr($, w, 'x-ab12')
  expect(lookups(w)).toEqual([])
  expect(w.runs.filter(step => /^(app pane\.split|app pane\.close|hc label|hc keys)/.test(step))).toEqual([])
  expect(w.toasts).toEqual(['x-cd34 is still working; click again to switch anyway'])
  expect(w.opens).toEqual([])
  expect(w.herdr.panes.get('p2')).toBe('t2')
})

// D9: herdr-core runs the session's terminal, but no herdr-app window shows it (the window is
// closed, or the terminal is only attached), so there is no pane to split from.
for (const [label, herdr] of [
  ['its terminal in no pane', { terminals: { t1: {}, t5: {} }, panes: { p5: 't5' } }],
  ['no window open', { terminals: { t1: {} }, panes: {} }],
  ['herdr-app ls failing', { ...MAIN_ONLY, fails: { 'app ls': { message: 'no window (faked)' } } }],
  ['herdr-app ls never answering', { ...MAIN_ONLY, fails: { 'app ls': 'rejects' } }],
] as const) {
  test(`D9: a main session with HC_TERMINAL_ID but ${label} opens the read-only pane quietly`, WITH_CALLER, async ($, on) => {
    const w = world(on, MAIN_ENV, {}, herdr)
    await openInHerdr($, w, 'x-ab12')
    expect(w.runs).toEqual(['app ls'])
    expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
    expect(w.toasts).toEqual([])
    expect(w.paneTickets).toEqual(['x-ab12'])
    expect(w.stored.get(KEY)).toBeUndefined()
  })
}

// ---------- the lock ----------

test('AC: a click while an open runs, its run lookup included, toasts still opening at once and calls nothing (E10)', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV)
  w.lookupHoldMs = 5000
  const first = open($, 'x-ab12')
  await w.time.advance(LAUNCH_MS)
  // The first open is in syncActivity, held at its run lookup.
  expect(lookups(w)).toEqual(['lookup x-ab12'])
  const runs = w.runs.length
  const stats = w.stats.length
  await open($, 'x-cd34')
  expect(w.toasts).toEqual(['still opening x-ab12'])
  expect(w.runs).toHaveLength(runs)
  expect(w.stats).toHaveLength(stats)
  expect(w.opens).toEqual([])
  await w.time.advance(5000)
  await first
  // The first open had nothing to say, and the lock is free again: a click on the ticket shown
  // focuses its agent.
  expect(w.toasts).toEqual(['still opening x-ab12'])
  w.lookupHoldMs = 0
  await openInHerdr($, w, 'x-ab12')
  expect(w.runs).toContain('app agent.focus t2')
  expect(lookups(w)).toEqual(['lookup x-ab12', 'lookup x-ab12'])
  expect(w.toasts).toEqual(['still opening x-ab12'])
})

test('a click while an open runs keeps the messages that open has collected', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, { ...MAIN_ONLY, starts: ['blocked'] })
  w.lookupHoldMs = 5000
  const first = open($, 'x-ab12')
  await w.time.advance(LAUNCH_MS)
  expect(lookups(w)).toEqual(['lookup x-ab12'])
  await open($, 'x-cd34')
  expect(w.toasts).toEqual(['still opening x-ab12'])
  await w.time.advance(5000)
  await first
  expect(w.toasts).toEqual(['still opening x-ab12', 'x-ab12 needs an answer in the side pane'])
})

test('a click while a read-only open waits on its pane toasts still opening and opens nothing', WITH_CALLER, async ($, on) => {
  let release = () => {}
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  // Ahead of the world's own `ui.open`, which answers the bare event, so this one has a matcher.
  on('ui.open', {}, async ($, e, next) => {
    await held
    return next(e)
  })
  const w = world(on, { TICKETS_DIR: DIR })
  const first = open($, 'x-ab12')
  await w.time.settle()
  await open($, 'x-cd34')
  expect(w.toasts).toEqual(['still opening x-ab12'])
  release()
  await first
  expect(w.opens).toEqual([PANE_OPEN('x-ab12')])
  expect(w.paneTickets).toEqual(['x-ab12'])
})

// The refused pane also puts back the ticket shown before it (none), so the next open replaces none.
test('an open that fails lets go of the lock: it toasts what failed, and the next click opens', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  w.openAnswer = 'refused'
  await open($, 'x-ab12')
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toMatch(/^could not open x-ab12: .*no pane can open here \(faked\)$/)
  expect(w.paneTickets).toEqual(['x-ab12', null])
  w.openAnswer = 'placed'
  await open($, 'x-cd34')
  expect(w.opens).toEqual([PANE_OPEN('x-ab12'), PANE_OPEN('x-cd34')])
  expect(w.toasts).toHaveLength(1)
})

test('a refused open while the pane shows a ticket leaves it on that ticket', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  const ui = await mountPane($)
  w.openAnswer = 'refused'
  await open($, 'x-cd34')
  expect(w.paneTickets).toEqual(['x-ab12', 'x-cd34', 'x-ab12'])
  expect((await texts(ui))[0]).toBe('x-ab12')
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toMatch(/^could not open x-cd34: /)
})

// ---------- the read-only pane ----------

test('AC: a side session opens the read-only pane, runs no herdr command, and draws the ticket expanded without toggles', WITH_CALLER, async ($, on) => {
  const w = world(on, SIDE_ENV)
  await open($, 'x-ab12')
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
  expect(w.runs).toEqual([])
  expect(w.toasts).toEqual([])
  for (const surface of SURFACES) {
    const ui = await mountPane($, surface)
    expect(await texts(ui)).toEqual(['x-ab12', 'open · task · P2', 'Widen the widget', '1 note'])
    expect((await ui.findAll({ type: 'Markdown' })).map(m => m.text)).toEqual(['What x-ab12 is for.', '**2030-03-01T11:00:00Z**\n\nA note on x-ab12.'])
    expect(await ui.findAll({ type: 'Button' })).toEqual([])
    await ui.unmount()
  }
})

test('D12: a side session opens its own ticket in the read-only pane too', WITH_CALLER, async ($, on) => {
  const w = world(on, SIDE_ENV)
  await open($, 'x-ef56')
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ef56')])
  expect(w.runs).toEqual([])
  expect(w.toasts).toEqual([])
})

for (const [label, env] of [
  ['with no Herdr variable', { TICKETS_DIR: DIR }],
  ['with HC_TERMINAL_ID empty', { HC_TERMINAL_ID: '', TICKETS_DIR: DIR }],
  ['with only the old herdr TUI variables', { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', TICKETS_DIR: DIR }],
] as const) {
  test(`AC: a session not in Herdr (${label}) opens the read-only pane and runs no command (D9)`, WITH_CALLER, async ($, on) => {
    const w = world(on, env)
    await open($, 'x-ab12')
    expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
    expect(w.runs).toEqual([])
    // No side pane was tried, so none failed.
    expect(w.toasts).toEqual([])
    expect(w.paneTickets).toEqual(['x-ab12'])
    expect(await texts(await mountPane($))).toContain('Widen the widget')
  })
}

test('AC: a pane with no room is still opened, and the click says so', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  w.openAnswer = 'unplaced'
  await open($, 'x-ab12')
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
  expect(w.toasts).toEqual(['x-ab12: no room to show the ticket pane'])
})

test('AC: opening another ticket while the pane shows one replaces it and says so', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  const ui = await mountPane($)
  expect((await texts(ui))[0]).toBe('x-ab12')
  await open($, 'x-cd34')
  expect((await texts(ui)).slice(0, 3)).toEqual(['x-cd34', 'open · task · P2', 'Narrow the widget'])
  expect(w.toasts).toEqual(['Showing x-cd34 (replaced x-ab12)'])
  expect(w.opens).toEqual([PANE_OPEN('x-ab12'), PANE_OPEN('x-cd34')])
})

test('opening the ticket the pane shows again replaces nothing', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  await open($, 'x-ab12')
  expect(w.toasts).toEqual([])
  expect(w.opens).toEqual([PANE_OPEN('x-ab12'), PANE_OPEN('x-ab12')])
})

// The pane shows x-ab12 when it closes, so only the close keeps the toast away from x-cd34.
test('AC: once the pane is closed it shows no ticket, and opening x-cd34 replaces none', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  await close($)
  expect(w.closes).toEqual([PANE_ID])
  expect(w.paneTickets).toEqual(['x-ab12', null])
  expect(await texts(await mountPane($))).toEqual(['no ticket'])
  await open($, 'x-cd34')
  expect(w.toasts).toEqual([])
  expect(w.opens).toEqual([PANE_OPEN('x-ab12'), PANE_OPEN('x-cd34')])
  // Open again, the pane replaces its ticket as before.
  await open($, 'x-ab12')
  expect(w.toasts).toEqual(['Showing x-ab12 (replaced x-cd34)'])
})

test('a close refused beneath the plugin leaves the pane on its ticket', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  w.isCloseRefused = true
  await expect(close($)).rejects.toThrow()
  expect(w.closes).toEqual([PANE_ID])
  expect(w.paneTickets).toEqual(['x-ab12'])
  expect((await texts(await mountPane($)))[0]).toBe('x-ab12')
  await open($, 'x-cd34')
  expect(w.toasts).toEqual(['Showing x-cd34 (replaced x-ab12)'])
})

test('a pane the engine dropped without a close (unload) is replaced by none', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  w.openPanes.delete(PANE_ID) // an unload: the pane is gone and ui.close never ran
  await open($, 'x-cd34')
  expect(w.toasts).toEqual([])
})

test('a close of another pane leaves the ticket pane alone', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  await close($, 'other-pane')
  expect(w.closes).toEqual(['other-pane'])
  expect(w.paneTickets).toEqual(['x-ab12'])
  await open($, 'x-cd34')
  expect(w.toasts).toEqual(['Showing x-cd34 (replaced x-ab12)'])
})

// ---------- failures ----------

test('AC: a side pane that fails toasts what failed and opens the read-only pane (D13)', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, { ...MAIN_ONLY, fails: { 'app pane.split': { message: 'herdr-app could not split (faked)' } } })
  await openInHerdr($, w, 'x-ab12')
  expect(w.toasts).toEqual(['no side pane for x-ab12: pane split: herdr-app could not split (faked)'])
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
  expect(lookups(w)).toEqual([])
  expect(w.stored.get(KEY)).toBeUndefined()
  expect(await texts(await mountPane($))).toContain('Widen the widget')
})

test('D13: a side pane whose Claude ends at once is closed, and the toast says it exited', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, { ...MAIN_ONLY, starts: ['exits'] })
  await openInHerdr($, w, 'x-ab12')
  expect(w.toasts).toEqual(['no side pane for x-ab12: agent start: claude exited (status 1)'])
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
  expect(lookups(w)).toEqual([])
  expect([...w.herdr.panes.keys()]).toEqual(['p1'])
  expect(w.stored.get(KEY)).toBeUndefined()
})

test('a side pane failure and a pane with no room show as one toast, joined in order', WITH_CALLER, async ($, on) => {
  const w = world(on, MAIN_ENV, {}, { ...MAIN_ONLY, fails: { 'hc ls': { kind: 'server', message: 'hc is not answering (faked)' } } })
  w.openAnswer = 'unplaced'
  await openInHerdr($, w, 'x-ab12')
  expect(w.toasts).toEqual(['no side pane for x-ab12: agent list: hc is not answering (faked); x-ab12: no room to show the ticket pane'])
  expect(w.runs).toEqual(['app ls', LIST_AB12])
})

test('a failure that is no SidePaneError is named by its first line, and the read-only pane opens', WITH_CALLER, async ($, on) => {
  // Ahead of the world's store, which answers the bare event, so this one has a matcher.
  on('store.get', {}, () => ({ deny: 'the store is locked (faked)\nand a second line' }))
  const w = world(on, MAIN_ENV)
  await open($, 'x-ab12')
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toMatch(/^no side pane for x-ab12: .*the store is locked \(faked\)$/)
  // Only the look that found the session in the window ran; the store failed before any other.
  expect(w.runs).toEqual(['app ls'])
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
})

for (const [label, id] of [
  ['an id with shell in it', 'x-ab12; rm'],
  ['an id with a /', '../x-ab12'],
  ['an id with no ticket file', 'x-zz99'],
] as const) {
  test(`AC: ${label} toasts not a ticket and does nothing else`, WITH_CALLER, async ($, on) => {
    const w = world(on, MAIN_ENV)
    await open($, id)
    expect(w.toasts).toEqual([`not a ticket: ${id}`])
    expect(w.runs).toEqual([])
    expect(w.opens).toEqual([])
    expect(w.paneTickets).toEqual([])
    // Only the ticket's own file is looked for, and only for an id a tk id could be.
    expect(w.stats).toEqual(id === 'x-zz99' ? [`${DIR}/x-zz99.md`] : [])
  })
}

test('an id that is not a string is not a ticket, even when a file has its text for a name', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 42)
  expect(w.toasts).toEqual(['not a ticket: 42'])
  expect(w.opens).toEqual([])
  expect(w.stats).toEqual([])
  // The same name as a string is the ticket.
  await open($, '42')
  expect(w.opens).toStrictEqual([PANE_OPEN('42')])
})

test('a ui.panes that rejects toasts could not open, opens nothing and lets go of the lock', WITH_CALLER, async ($, on) => {
  // Ahead of the world's ui.panes, which answers the bare event, so this one has a matcher.
  on('ui.panes', {}, () => ({ deny: 'panes refused (faked)' }))
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, 'x-ab12')
  expect(w.toasts).toEqual(['could not open x-ab12: ticket-panes: $.ui.panes: panes refused (faked)'])
  expect(w.opens).toEqual([])
  expect(w.paneTickets).toEqual([])
  // A leaked lock would toast 'still opening x-ab12' here.
  await open($, 'x-cd34')
  expect(w.toasts).toEqual([
    'could not open x-ab12: ticket-panes: $.ui.panes: panes refused (faked)',
    'could not open x-cd34: ticket-panes: $.ui.panes: panes refused (faked)',
  ])
})

test('an id whose text cannot be read is not a ticket, and the call resolves', WITH_CALLER, async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await open($, { toString: 1 })
  expect(w.toasts).toEqual(['not a ticket: object'])
  expect(w.stats).toEqual([])
  await open($, 'x-ab12')
  expect(w.opens).toStrictEqual([PANE_OPEN('x-ab12')])
})
