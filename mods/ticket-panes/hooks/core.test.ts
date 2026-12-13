import type { EngineInterface, FsStat, On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { beginNotices, flushNotices, notify } from './notify'
import { forgetRole, isCountedPrompt, isPaneClaude, knownRole, resolveRole, role, roleFrom, roleRef } from './role'
import type { Role } from './role'
import { recordSession, recordedSession } from './sessions'
import type { RecordedSession } from './sessions'
import { isTicket, ticketFile, ticketsDir } from './tickets'

const SIDE: Role = { kind: 'side', sideTicket: 'x-ab12', hcTerminalId: 't1' }
const SIDE_ENV = { TICKET_PANES_TICKET: 'x-ab12', HC_TERMINAL_ID: 't1' }
// What the engine says when a hook writes `$.state` while a `ui.render` hook draws.
const DRAW_DENIAL =
  'ticket-panes: state.set: denied: it was made while ui.render is being dispatched, and drawing is pure (a render hook reads state and returns a tree; write from a handler such as onPress, or from another event) (host check)'

// ---------- through the engine: what session.start does ----------

const START = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const

// Stands in for the engine beneath the plugin: answers session.start, gives the plugin `env`
// (or refuses every variable when it is null) and, when given, `stored` as the role `$.state`
// kept, and records the roles the plugin stores and the debug lines it logs.
function engine(on: On, env: Record<string, string> | null, stored?: Role) {
  if (env === null) on('env.get', () => ({ deny: 'the environment cannot be read here' }))
  else mock.env(on, env)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  if (stored !== undefined) on('state.get', roleRef, () => ({ value: { value: stored, version: 3 } }))
  const seen = { stored: [] as unknown[], logs: [] as string[] }
  on('state.set', roleRef, ($, e, next) => {
    seen.stored.push(e.value)
    return next(e)
  })
  on('ui.log', ($, e) => {
    seen.logs.push(e.text)
    return { value: undefined }
  })
  return seen
}

test('a new side session in herdr stores its role at start and runs the ready steps once', async ($, on) => {
  const seen = engine(on, SIDE_ENV)
  expect(await $.session.start(START)).toEqual({ cwd: '/repo' })
  expect(seen.stored).toEqual([SIDE])
  expect(seen.logs).toEqual([`ticket-panes: role ${JSON.stringify(SIDE)}`])
  // Started again in the same load: the role is known, so nothing is stored or run again.
  await $.session.start(START)
  expect(seen.stored).toHaveLength(1)
  expect(seen.logs).toHaveLength(1)
})

test('a main session stores main, with its terminal only when in herdr', async ($, on) => {
  const seen = engine(on, { HC_TERMINAL_ID: 't1' })
  await $.session.start(START)
  expect(seen.stored).toEqual([{ kind: 'main', hcTerminalId: 't1' }])
})

test('a session with none of the variables stores plain main', async ($, on) => {
  const seen = engine(on, {})
  await $.session.start(START)
  expect(seen.stored).toEqual([{ kind: 'main' }])
})

test('a role already stored is not written again', async ($, on) => {
  const same = engine(on, SIDE_ENV, SIDE)
  await $.session.start(START)
  expect(same.stored).toEqual([])
  expect(same.logs).toEqual([`ticket-panes: role ${JSON.stringify(SIDE)}`])
})

test('a stored role from another ticket is replaced by the one the environment gives', async ($, on) => {
  const seen = engine(on, SIDE_ENV, { kind: 'side', sideTicket: 'x-cd34', hcTerminalId: 't1' })
  await $.session.start(START)
  expect(seen.stored).toEqual([SIDE])
})

test('when the environment cannot be read, the role is the one $.state kept', async ($, on) => {
  const seen = engine(on, null, { kind: 'side', sideTicket: 'x-cd34' })
  await $.session.start(START)
  expect(seen.stored).toEqual([])
  expect(seen.logs).toEqual(['ticket-panes: role {"kind":"side","sideTicket":"x-cd34"}'])
})

// ---------- a stand-in for `$` ----------
// The rule modules' functions are called by no hook of this task yet. A test cannot reach them
// through the engine: its own `$` has no env, fs, store, state or clock, its hooks may only answer
// (the engine refuses a call on `$` they make), and this file runs its own copy of the modules.
// So they run against this stand-in, which has just the nouns they use and records what it was
// asked. Module variables carry over from test to test here, so tests use paths of their own
// and call `forgetRole()` before using `role`.

type Entry = { kind: 'file' | 'dir'; realPath?: string; isRealPathWithheld?: boolean }
type World = {
  env?: Record<string, string>
  isEnvRefused?: boolean
  root?: string
  isRootRefused?: boolean
  // What `$.session.surfaces()` answers: `['terminal']` unless given (a REPL).
  surfaces?: string[]
  isSurfacesRefused?: boolean
  files?: Record<string, Entry>
  stored?: Role | null
  isStateGetRefused?: boolean
  stateSetDenial?: string
  isLogRefused?: boolean
}

function fake(world: World = {}) {
  const seen = { env: [] as string[], stats: [] as string[], sets: [] as unknown[], toasts: [] as string[], logs: [] as string[] }
  const clock = { now: 0 }
  const store = new Map<string, unknown>()
  let stored = world.stored
  const $ = {
    env: {
      get: async (name: string) => {
        seen.env.push(name)
        if (world.isEnvRefused) throw new Error('env.get: refused')
        return world.env?.[name]
      },
    },
    session: {
      root: async () => {
        if (world.isRootRefused) throw new Error('session.root: refused')
        return world.root ?? '/'
      },
      surfaces: async () => {
        if (world.isSurfacesRefused) throw new Error('session.surfaces: refused')
        return world.surfaces ?? ['terminal']
      },
    },
    fs: {
      stat: async (path: string, options?: { resolve: boolean }): Promise<FsStat> => {
        seen.stats.push(path)
        const entry = world.files?.[path]
        if (entry === undefined) throw new Error(`ENOENT: no such file or directory, stat '${path}'`)
        const stat: FsStat = { kind: entry.kind, size: 0, mtimeMs: 0, isLink: entry.realPath !== undefined }
        if (options?.resolve && !entry.isRealPathWithheld) stat.realPath = entry.realPath ?? path
        return stat
      },
    },
    // `every` for the band's ready step (band.tsx), which starts its poll when the role first
    // resolves to a side session; the stand-in's timers never fire.
    clock: { now: async () => clock.now, every: () => ({ cancel: () => {} }) },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
    },
    state: {
      get: async () => {
        if (world.isStateGetRefused) throw new Error('state.get: refused')
        return { value: stored, version: 0 }
      },
      set: async (ref: unknown, value: Role) => {
        if (world.stateSetDenial !== undefined) throw new Error(world.stateSetDenial)
        seen.sets.push(value)
        stored = value
        return { isSet: true, version: 1 }
      },
    },
    ui: {
      toast: (text: string) => {
        seen.toasts.push(text)
      },
      log: (text: string) => {
        if (world.isLogRefused) throw new Error('ui.log: refused')
        seen.logs.push(text)
      },
    },
  }
  return { $: $ as unknown as EngineInterface, seen, clock, store }
}

// ---------- R4 and R5: role.ts ----------

test('R4: the side ticket comes from TICKET_PANES_TICKET, the terminal from HC_TERMINAL_ID when it is set', () => {
  expect(roleFrom('x-ab12', 't1')).toStrictEqual(SIDE)
  expect(roleFrom('x-ab12', undefined)).toStrictEqual({ kind: 'side', sideTicket: 'x-ab12' })
  expect(roleFrom(undefined, 't1')).toStrictEqual({ kind: 'main', hcTerminalId: 't1' })
  expect(roleFrom(undefined, undefined)).toStrictEqual({ kind: 'main' })
  // Not in herdr: HC_TERMINAL_ID empty counts as unset, as tk treats its own variables.
  expect(roleFrom('x-ab12', '')).toStrictEqual({ kind: 'side', sideTicket: 'x-ab12' })
  expect(roleFrom(undefined, '')).toStrictEqual({ kind: 'main' })
  // An empty ticket counts as unset too.
  expect(roleFrom('', 't1')).toStrictEqual({ kind: 'main', hcTerminalId: 't1' })
  expect(roleFrom('', '')).toStrictEqual({ kind: 'main' })
})

test('R4: resolveRole reads the terminal from HC_TERMINAL_ID, and only from it', async () => {
  expect(await resolveRole(fake({ env: { HC_TERMINAL_ID: 't7' } }).$)).toStrictEqual({ kind: 'main', hcTerminalId: 't7' })
  expect(await resolveRole(fake({ env: { HC_TERMINAL_ID: '' } }).$)).toStrictEqual({ kind: 'main' })
  expect(await resolveRole(fake({ env: {} }).$)).toStrictEqual({ kind: 'main' })
  // The old pair of variables names no terminal any more.
  expect(await resolveRole(fake({ env: { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' } }).$)).toStrictEqual({ kind: 'main' })
  expect(await resolveRole(fake({ env: { TICKET_PANES_TICKET: 'x-ab12', HC_TERMINAL_ID: '' } }).$)).toStrictEqual({
    kind: 'side',
    sideTicket: 'x-ab12',
  })
})

test('resolveRole stores the role only when it differs from the stored one', async () => {
  const fresh = fake({ env: SIDE_ENV })
  expect(await resolveRole(fresh.$)).toStrictEqual(SIDE)
  expect(fresh.seen.sets).toEqual([SIDE])
  const same = fake({ env: SIDE_ENV, stored: { ...SIDE } })
  expect(await resolveRole(same.$)).toStrictEqual(SIDE)
  expect(same.seen.sets).toEqual([])
  // Each field is compared: a stored role that differs in any one of them is replaced.
  for (const old of [
    { kind: 'side', sideTicket: 'x-cd34', hcTerminalId: 't1' },
    { kind: 'side', sideTicket: 'x-ab12', hcTerminalId: 't2' },
    { kind: 'main', sideTicket: 'x-ab12', hcTerminalId: 't1' },
    { kind: 'main', hcTerminalId: 't1' },
  ] as Role[]) {
    const changed = fake({ env: SIDE_ENV, stored: old })
    await resolveRole(changed.$)
    expect(changed.seen.sets, JSON.stringify(old)).toEqual([SIDE])
  }
})

test('resolveRole falls back to the stored role when the environment cannot be read', async () => {
  const kept = fake({ isEnvRefused: true, stored: SIDE })
  expect(await resolveRole(kept.$)).toStrictEqual(SIDE)
  expect(kept.seen.sets).toEqual([])
  expect(await resolveRole(fake({ isEnvRefused: true }).$)).toBeUndefined()
  expect(await resolveRole(fake({ isEnvRefused: true, stored: null }).$)).toBeUndefined()
  expect(await resolveRole(fake({ isEnvRefused: true, isStateGetRefused: true }).$)).toBeUndefined()
  // $.state unreadable but the environment fine: the environment's role, stored.
  const unreadable = fake({ env: SIDE_ENV, isStateGetRefused: true })
  expect(await resolveRole(unreadable.$)).toStrictEqual(SIDE)
  expect(unreadable.seen.sets).toEqual([SIDE])
})

test('resolveRole answers the role when $.state refuses the write, as it does inside a draw', async () => {
  const draw = fake({ env: SIDE_ENV, stateSetDenial: DRAW_DENIAL })
  expect(await resolveRole(draw.$)).toStrictEqual(SIDE)
})

// The launch folder the side pane was started in (herdr.ts), and the temp folder a child `claude`
// may run in: any `claude` a hook or tool starts from the pane inherits the pane's variables.
const LAUNCHED = { ...SIDE_ENV, TICKET_PANES_CWD: '/repo' }
const TEMP = '/private/var/folders/xy/T'
const MAIN_IN_HERDR: Role = { kind: 'main', hcTerminalId: 't1' }

test('R4: the pane is its own Claude unless it draws nowhere, or the launcher named a folder and the root is known to be another', () => {
  expect(isPaneClaude('/repo', '/repo', 1)).toBe(true)
  expect(isPaneClaude('/repo', TEMP, 1)).toBe(false)
  expect(isPaneClaude('/repo', '/repo/sub', 1)).toBe(false)
  // No launch folder named, or an empty one: the root counts for nothing.
  expect(isPaneClaude(undefined, TEMP, 1)).toBe(true)
  expect(isPaneClaude('', TEMP, 1)).toBe(true)
  // A root that cannot be read leaves the session the pane's own, so the guard still holds.
  expect(isPaneClaude('/repo', undefined, 1)).toBe(true)
  // A session that draws nowhere (a `claude -p`) is not the pane's own, wherever it runs.
  expect(isPaneClaude('/repo', '/repo', 0)).toBe(false)
  expect(isPaneClaude(undefined, '/repo', 0)).toBe(false)
  // Surfaces that cannot be read leave it to the rest, as an unread root does.
  expect(isPaneClaude('/repo', '/repo', undefined)).toBe(true)
})

test("AC R4: a session with the pane's ticket but a root other than the launch folder is a main session", async () => {
  const child = fake({ env: LAUNCHED, root: TEMP })
  expect(await resolveRole(child.$)).toStrictEqual(MAIN_IN_HERDR)
  expect(child.seen.sets).toEqual([MAIN_IN_HERDR])
  // The pane's own Claude, with its root the launch folder, is the side session.
  expect(await resolveRole(fake({ env: LAUNCHED, root: '/repo' }).$)).toStrictEqual(SIDE)
})

test("AC R4: a session with the pane's ticket in the launch folder that draws nowhere (a child `claude -p`) is a main session", async () => {
  const child = fake({ env: LAUNCHED, root: '/repo', surfaces: [] })
  expect(await resolveRole(child.$)).toStrictEqual(MAIN_IN_HERDR)
  expect(child.seen.sets).toEqual([MAIN_IN_HERDR])
  // With no launch folder named too.
  expect(await resolveRole(fake({ env: SIDE_ENV, root: '/repo', surfaces: [] }).$)).toStrictEqual(MAIN_IN_HERDR)
})

test('R4: a side pane whose root or surfaces cannot be read, or whose launch folder is unset or empty, stays a side session', async () => {
  expect(await resolveRole(fake({ env: LAUNCHED, isRootRefused: true }).$)).toStrictEqual(SIDE)
  expect(await resolveRole(fake({ env: LAUNCHED, root: '/repo', isSurfacesRefused: true }).$)).toStrictEqual(SIDE)
  expect(await resolveRole(fake({ env: SIDE_ENV, root: TEMP }).$)).toStrictEqual(SIDE)
  expect(await resolveRole(fake({ env: { ...SIDE_ENV, TICKET_PANES_CWD: '' }, root: TEMP }).$)).toStrictEqual(SIDE)
})

test('R4: a side agent whose root moved stays side after a reload, by the side role it stored for the same ticket', async () => {
  const moved = fake({ env: LAUNCHED, root: '/elsewhere', stored: { ...SIDE } })
  expect(await resolveRole(moved.$)).toStrictEqual(SIDE)
  expect(moved.seen.sets).toEqual([])
  // Surfaces that cannot be read count as drawing here too.
  const unread = fake({ env: LAUNCHED, root: '/elsewhere', isSurfacesRefused: true, stored: { ...SIDE } })
  expect(await resolveRole(unread.$)).toStrictEqual(SIDE)
  // Nothing stored, as in any new process the pane's Claude starts: main.
  expect(await resolveRole(fake({ env: LAUNCHED, root: '/elsewhere' }).$)).toStrictEqual(MAIN_IN_HERDR)
  // A stored side role for another ticket does not stay.
  const other = fake({ env: LAUNCHED, root: '/elsewhere', stored: { kind: 'side', sideTicket: 'x-cd34', hcTerminalId: 't1' } })
  expect(await resolveRole(other.$)).toStrictEqual(MAIN_IN_HERDR)
  expect(other.seen.sets).toEqual([MAIN_IN_HERDR])
  // Only a side role stays: a stored main one naming the ticket is replaced.
  const main = fake({ env: LAUNCHED, root: '/elsewhere', stored: { kind: 'main', sideTicket: 'x-ab12' } as Role })
  expect(await resolveRole(main.$)).toStrictEqual(MAIN_IN_HERDR)
  // Nor does one in a session that draws nowhere, wherever it runs.
  const quiet = fake({ env: LAUNCHED, root: '/repo', surfaces: [], stored: { ...SIDE } })
  expect(await resolveRole(quiet.$)).toStrictEqual(MAIN_IN_HERDR)
  expect(quiet.seen.sets).toEqual([MAIN_IN_HERDR])
})

test('AC R4: after a reload, the first draw resolves the side role without throwing and runs the ready steps once', async () => {
  forgetRole() // as a reload leaves the module: nothing resolved, and no session.start
  const draw = fake({ env: SIDE_ENV, stateSetDenial: DRAW_DENIAL })
  expect(knownRole()).toBeUndefined()
  expect(await role(draw.$)).toStrictEqual(SIDE)
  expect(draw.seen.logs).toEqual([`ticket-panes: role ${JSON.stringify(SIDE)}`])
  expect(knownRole()).toStrictEqual(SIDE)
  // The next draw: the role is known, so the environment is not read and nothing runs again.
  const reads = draw.seen.env.length
  expect(await role(draw.$)).toStrictEqual(SIDE)
  expect(draw.seen.env).toHaveLength(reads)
  expect(draw.seen.logs).toHaveLength(1)
})

test('role answers main and tries again later while neither the environment nor $.state can say', async () => {
  forgetRole()
  const blind = fake({ isEnvRefused: true })
  expect(await role(blind.$)).toStrictEqual({ kind: 'main' })
  expect(knownRole()).toBeUndefined()
  expect(blind.seen.logs).toEqual([])
  const later = fake({ env: SIDE_ENV })
  expect(await role(later.$)).toStrictEqual(SIDE)
  expect(later.seen.logs).toHaveLength(1)
})

test('calls made while the role resolves wait for that one resolution', async () => {
  forgetRole()
  const both = fake({ env: SIDE_ENV })
  expect(await Promise.all([role(both.$), role(both.$)])).toStrictEqual([SIDE, SIDE])
  // Each of the role's variables read once; the band's ready step then reads TICKETS_DIR (R1).
  expect(both.seen.env.filter(name => name !== 'TICKETS_DIR')).toEqual(['TICKET_PANES_TICKET', 'HC_TERMINAL_ID', 'TICKET_PANES_CWD'])
  expect(both.seen.logs).toHaveLength(1)
})

test('the role resolves even when the debug log refuses its line', async () => {
  forgetRole()
  const quiet = fake({ env: SIDE_ENV, isLogRefused: true })
  expect(await role(quiet.$)).toStrictEqual(SIDE)
  expect(knownRole()).toStrictEqual(SIDE)
  forgetRole()
})

test('AC R5: a prompt counts unless it runs a slash command or is one the person did not see typed', () => {
  expect(isCountedPrompt({})).toBe(true)
  expect(isCountedPrompt({ command: { name: 'model', args: '' } })).toBe(false)
  expect(isCountedPrompt({ isMeta: true })).toBe(false)
})

// ---------- R1: tickets.ts ----------

// A repo whose worktree's .tickets is a link to the repo's.
const LINKED: Record<string, Entry> = {
  '/repo/.tickets': { kind: 'dir' },
  '/repo/.worktrees/w1/.tickets': { kind: 'dir', realPath: '/repo/.tickets' },
  '/repo/.tickets/x-ab12.md': { kind: 'file' },
}

test('AC R1: from a worktree whose .tickets links to the repo, the tickets dir is the repo one, by its real path', async () => {
  const worktree = fake({ root: '/repo/.worktrees/w1', files: LINKED })
  expect(await ticketsDir(worktree.$)).toBe('/repo/.tickets')
  expect(await ticketsDir(fake({ root: '/repo', files: LINKED }).$)).toBe('/repo/.tickets')
  expect(await isTicket(worktree.$, 'x-ab12')).toBe(true)
  expect(worktree.seen.stats).toContain('/repo/.tickets/x-ab12.md')
})

test('the tickets dir is the nearest .tickets folder walking up, checked up to /', async () => {
  const deep = fake({ root: '/repo/src/deep/', files: LINKED })
  expect(await ticketsDir(deep.$)).toBe('/repo/.tickets')
  expect(deep.seen.stats).toEqual(['/repo/src/deep/.tickets', '/repo/src/.tickets', '/repo/.tickets'])
  const none = fake({ root: '/elsewhere/x', files: LINKED })
  expect(await ticketsDir(none.$)).toBeUndefined()
  expect(none.seen.stats).toEqual(['/elsewhere/x/.tickets', '/elsewhere/.tickets', '/.tickets'])
  expect(await ticketsDir(fake({ root: '/a', files: { '/.tickets': { kind: 'dir' } } }).$)).toBe('/.tickets')
  // A .tickets that is a file is not the folder; the walk goes on past it.
  const shadowed = { ...LINKED, '/repo/sub/.tickets': { kind: 'file' } } as Record<string, Entry>
  expect(await ticketsDir(fake({ root: '/repo/sub', files: shadowed }).$)).toBe('/repo/.tickets')
  // A folder whose real path a hook withheld is taken as spelled. (A root of its own: the walk's
  // answer for /repo/.worktrees/w1 is cached from the first test.)
  const withheld = { '/repo/.worktrees/w2/.tickets': { kind: 'dir', realPath: '/repo/.tickets', isRealPathWithheld: true } } as Record<string, Entry>
  expect(await ticketsDir(fake({ root: '/repo/.worktrees/w2', files: withheld }).$)).toBe('/repo/.worktrees/w2/.tickets')
})

test('the walk runs once per root: later calls, for tickets found or missing, stat no .tickets folder', async () => {
  const files: Record<string, Entry> = { '/r3/.tickets': { kind: 'dir' }, '/r3/.tickets/x-ab12.md': { kind: 'file' } }
  const r3 = fake({ root: '/r3/a/b', files })
  for (let i = 0; i < 5; i++) {
    expect(await isTicket(r3.$, 'x-ab12')).toBe(true)
    expect(await isTicket(r3.$, 'x-cd34')).toBe(false)
  }
  expect(r3.seen.stats.filter(path => path.endsWith('/.tickets'))).toEqual(['/r3/a/b/.tickets', '/r3/a/.tickets', '/r3/.tickets'])
})

test('a root with no tickets dir is walked once, and again only after 60 seconds', async () => {
  const plain = fake({ root: '/plain/proj/sub' })
  const walk = ['/plain/proj/sub/.tickets', '/plain/proj/.tickets', '/plain/.tickets', '/.tickets']
  plain.clock.now = 5_000_000
  for (let i = 0; i < 5; i++) expect(await isTicket(plain.$, 'x-ab12')).toBe(false)
  expect(plain.seen.stats).toEqual(walk)
  plain.clock.now += 59_999
  expect(await ticketsDir(plain.$)).toBeUndefined()
  expect(plain.seen.stats).toEqual(walk)
  plain.clock.now += 1
  expect(await ticketsDir(plain.$)).toBeUndefined()
  expect(plain.seen.stats).toEqual([...walk, ...walk])
})

test('a token no tk id could be is no ticket, even when the file it names exists', async () => {
  const files: Record<string, Entry> = {
    '/r4/.tickets': { kind: 'dir' },
    '/r4/.tickets/../README.md': { kind: 'file' },
    '/r4/.tickets/sub/x-ab12.md': { kind: 'file' },
    '/r4/.tickets/x-ab12.md': { kind: 'file' },
  }
  const r4 = fake({ root: '/r4', files })
  expect(await isTicket(r4.$, '../README')).toBe(false)
  expect(await isTicket(r4.$, 'sub/x-ab12')).toBe(false)
  expect(await isTicket(r4.$, '')).toBe(false)
  expect(r4.seen.stats).toEqual([])
  expect(await isTicket(r4.$, 'x-ab12')).toBe(true)
})

// tk keeps the folder name's case in an id's prefix, and its short fallback prefix can carry '.' or '_'.
test('a tk id with capitals, dots or underscores is a ticket when its file exists', async () => {
  const ids = ['AbC-ab12', 'a.b-ab12', 'a_b-ab12']
  const files: Record<string, Entry> = { '/r5/.tickets': { kind: 'dir' } }
  for (const id of ids) files[`/r5/.tickets/${id}.md`] = { kind: 'file' }
  const r5 = fake({ root: '/r5', files })
  const answers: [string, boolean][] = []
  for (const id of ids) answers.push([id, await isTicket(r5.$, id)])
  expect(answers).toEqual(ids.map(id => [id, true]))
})

test('TICKETS_DIR, when set, is the tickets dir as given; empty counts as unset', async () => {
  const given = fake({ env: { TICKETS_DIR: '/data/tickets' }, root: '/repo', files: LINKED })
  expect(await ticketsDir(given.$)).toBe('/data/tickets')
  expect(given.seen.stats).toEqual([])
  expect(await ticketsDir(fake({ env: { TICKETS_DIR: '' }, root: '/repo', files: LINKED }).$)).toBe('/repo/.tickets')
})

test('AC R1: a ticket found stays found; a missing one is looked for again only after 60 seconds', async () => {
  const files: Record<string, Entry> = { '/r1/.tickets': { kind: 'dir' }, '/r1/.tickets/x-ab12.md': { kind: 'file' } }
  const r1 = fake({ root: '/r1', files })
  const looks = () => r1.seen.stats.filter(path => path.endsWith('.md'))
  r1.clock.now = 1_000_000
  expect(await isTicket(r1.$, 'x-ab12')).toBe(true)
  expect(await isTicket(r1.$, 'x-ab12')).toBe(true)
  expect(looks()).toEqual(['/r1/.tickets/x-ab12.md'])
  expect(await isTicket(r1.$, 'x-cd34')).toBe(false)
  // The file appears; until 60 seconds have passed the miss stands without another look.
  files['/r1/.tickets/x-cd34.md'] = { kind: 'file' }
  r1.clock.now += 59_999
  expect(await isTicket(r1.$, 'x-cd34')).toBe(false)
  expect(looks()).toEqual(['/r1/.tickets/x-ab12.md', '/r1/.tickets/x-cd34.md'])
  r1.clock.now += 1
  expect(await isTicket(r1.$, 'x-cd34')).toBe(true)
  expect(looks()).toHaveLength(3)
  // A ticket that is gone stays found for the load.
  delete files['/r1/.tickets/x-ab12.md']
  expect(await isTicket(r1.$, 'x-ab12')).toBe(true)
})

test('ticketFile is <tickets dir>/<id>.md for a tk id, and undefined for an id holding / or with no tickets dir', async () => {
  const given = fake({ env: { TICKETS_DIR: '/data/tickets' }, root: '/r9' })
  expect(await ticketFile(given.$, 'x-ab12')).toBe('/data/tickets/x-ab12.md')
  // It names the file whether or not it exists: no file is looked at.
  expect(given.seen.stats).toEqual([])
  // An id no tk id could be names no file, so nothing outside the tickets dir is reached, and the
  // tickets dir is not even looked for.
  const odd = fake({ root: '/r7', files: { '/r7/.tickets': { kind: 'dir' }, '/r7/x.md': { kind: 'file' } } })
  expect(await ticketFile(odd.$, '../x')).toBeUndefined()
  expect(await ticketFile(odd.$, 'sub/x-ab12')).toBeUndefined()
  expect(await ticketFile(odd.$, '')).toBeUndefined()
  expect(odd.seen.stats).toEqual([])
  expect(await ticketFile(odd.$, 'x-ab12')).toBe('/r7/.tickets/x-ab12.md')
  // No tickets dir: no file, for a tk id too.
  const nowhere = fake({ root: '/r8' })
  expect(await ticketFile(nowhere.$, 'x-ab12')).toBeUndefined()
  expect(nowhere.seen.stats).toEqual(['/r8/.tickets', '/.tickets'])
})

test('a fresh look skips a cached miss; the miss it finds is cached for other looks, and a hit is kept', async () => {
  const files: Record<string, Entry> = { '/r6/.tickets': { kind: 'dir' } }
  const r6 = fake({ root: '/r6', files })
  const looks = () => r6.seen.stats.filter(path => path.endsWith('.md'))
  r6.clock.now = 2_000_000
  expect(await isTicket(r6.$, 'x-ab12')).toBe(false)
  r6.clock.now += 30_000
  expect(await isTicket(r6.$, 'x-ab12', { fresh: true })).toBe(false)
  expect(looks()).toHaveLength(2)
  // The fresh miss is noted: 60 s after the first miss, but not after the fresh one, a look that
  // is not fresh still waits.
  files['/r6/.tickets/x-ab12.md'] = { kind: 'file' }
  r6.clock.now += 30_000
  expect(await isTicket(r6.$, 'x-ab12')).toBe(false)
  expect(looks()).toHaveLength(2)
  expect(await isTicket(r6.$, 'x-ab12', { fresh: true })).toBe(true)
  expect(looks()).toHaveLength(3)
  // Found by a fresh look, it is found for every look after, with no file looked at again.
  delete files['/r6/.tickets/x-ab12.md']
  expect(await isTicket(r6.$, 'x-ab12')).toBe(true)
  expect(await isTicket(r6.$, 'x-ab12', { fresh: true })).toBe(true)
  expect(looks()).toHaveLength(3)
})

test('no tickets dir, or a folder named like a ticket file, is no ticket', async () => {
  const nowhere = fake({ root: '/nowhere' })
  expect(await isTicket(nowhere.$, 'x-ab12')).toBe(false)
  expect(nowhere.seen.stats).toEqual(['/nowhere/.tickets', '/.tickets'])
  const odd = fake({ root: '/r2', files: { '/r2/.tickets': { kind: 'dir' }, '/r2/.tickets/x-ab12.md': { kind: 'dir' } } })
  expect(await isTicket(odd.$, 'x-ab12')).toBe(false)
})

// ---------- R3: sessions.ts ----------

test('AC R3: the session recorded last for a dir and ticket is the one returned; another dir has none', async () => {
  const s = fake()
  await recordSession(s.$, '/repo/.tickets', 'x-ab12', { sessionId: 'S1', cwd: '/repo' })
  await recordSession(s.$, '/repo/.tickets', 'x-ab12', { sessionId: 'S2', cwd: '/repo/.worktrees/w1' })
  expect(await recordedSession(s.$, '/repo/.tickets', 'x-ab12')).toEqual({ sessionId: 'S2', cwd: '/repo/.worktrees/w1' })
  expect(await recordedSession(s.$, '/other/.tickets', 'x-ab12')).toBeUndefined()
  expect(await recordedSession(s.$, '/repo/.tickets', 'x-cd34')).toBeUndefined()
  expect([...s.store.keys()]).toEqual(['session:/repo/.tickets:x-ab12'])
})

test('a session is stored as just its sessionId and cwd', async () => {
  const s = fake()
  await recordSession(s.$, '/repo/.tickets', 'x-ab12', { sessionId: 'S1', cwd: '/repo', extra: 1 } as unknown as RecordedSession)
  expect(s.store.get('session:/repo/.tickets:x-ab12')).toStrictEqual({ sessionId: 'S1', cwd: '/repo' })
})

test('a stored value that is not a session reads as none', async () => {
  const s = fake()
  for (const junk of ['S1', null, 7, { sessionId: 'S1' }, { cwd: '/repo' }, { sessionId: 7, cwd: '/repo' }, { sessionId: 'S1', cwd: 7 }]) {
    s.store.set('session:/repo/.tickets:x-ab12', junk)
    expect(await recordedSession(s.$, '/repo/.tickets', 'x-ab12'), JSON.stringify(junk)).toBeUndefined()
  }
})

// ---------- notify.ts ----------

test('AC: the notices of one open show as one toast when it ends; any other shows at once', () => {
  const n = fake()
  notify(n.$, 'outside')
  expect(n.seen.toasts).toEqual(['outside'])
  beginNotices()
  notify(n.$, 'a')
  notify(n.$, 'b')
  expect(n.seen.toasts).toEqual(['outside'])
  flushNotices(n.$)
  expect(n.seen.toasts).toEqual(['outside', 'a; b'])
  // After the open, at once again; an open with nothing to say shows nothing.
  notify(n.$, 'after')
  beginNotices()
  flushNotices(n.$)
  flushNotices(n.$)
  expect(n.seen.toasts).toEqual(['outside', 'a; b', 'after'])
})

test('a new open drops what an open that never ended collected', () => {
  const n = fake()
  beginNotices()
  notify(n.$, 'a')
  beginNotices()
  notify(n.$, 'b')
  flushNotices(n.$)
  expect(n.seen.toasts).toEqual(['b'])
})
