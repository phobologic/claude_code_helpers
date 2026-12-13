import type { On, ProcessRunResult, PromptComposeInput, PromptComposeSection, SessionEndReason, SessionEndResult } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'

import { HerdrWorld } from './herdr-world'
import { roleRef } from './role'
import type { Role } from './role'

// side.ts through the engine: the plugin loads fresh for each test, so each starts as a reload
// would leave it (no compose yet in this load, a session record due). The test's hooks stand in
// for the world beneath the plugin: the environment, the ticket's file, the session, the store,
// and the engine's own answers to compose, submit and end.

const DIR = '/repo/.tickets'
const FILE = `${DIR}/x-ab12.md`
const KEY = `session:${DIR}:x-ab12`
const SIDE_ENV = { TICKET_PANES_TICKET: 'x-ab12', TICKETS_DIR: DIR }
const V1 = '---\nid: x-ab12\nstatus: open\n---\n# Widen the widget\n\nThe first text.'
const V2 = '---\nid: x-ab12\nstatus: in_progress\n---\n# Widen the widget\n\nThe second text.'

const COMPOSE: PromptComposeInput = {
  model: 'claude-test',
  promptModel: 'claude-test',
  surfaces: ['terminal'],
  tools: [],
  outputStyle: null,
  traits: [],
}
const BASE: PromptComposeSection = { id: 'intro', text: 'You are Claude Code.', scope: 'shared' }
const ORIGIN = { kind: 'composer' } as const

type Ticket = { mtimeMs: number; text: string }
type World = {
  // The ticket's file, or undefined while it is gone.
  ticket: Ticket | undefined
  sessionId: string
  // The `context` each prompt reached the engine with.
  contexts: (readonly string[] | undefined)[]
  // Every `$.store.set`, as key and value.
  records: { key: string; value: unknown }[]
  // How many store writes to refuse before taking them.
  storeRefusals: number
  // The file as it becomes just after the next read answers: a change landing between a stat and
  // its read.
  afterRead?: Ticket
  // Every line the plugin logged.
  logs: string[]
  // The store's values by key, as `$.store.get` and `$.store.keys` read them.
  stored: Record<string, unknown>
  // In order: each Herdr call the plugin made, as HerdrWorld's steps name it (`app ls`,
  // `app pane.close p3`), the engine's end step (`end`), and each toast (`toast <text>`).
  events: string[]
  // The Herdr beneath the plugin: its terminals, the panes that show them, and the calls that fail.
  herdr: HerdrWorld
}

// Answers what the plugin asks of the world beneath it. Only the ticket's file exists: any other
// path, the tickets folders a walk looks for included, is missing. With `kept`, the environment
// refuses TICKET_PANES_TICKET, so the role is the one `$.state` kept (role.ts's fallback).
function world(on: On, env: Record<string, string>, kept?: Role): World {
  const w: World = {
    ticket: { mtimeMs: 100, text: V1 },
    sessionId: 'S1',
    contexts: [],
    records: [],
    storeRefusals: 0,
    logs: [],
    stored: {},
    events: [],
    herdr: new HerdrWorld(),
  }
  if (kept === undefined) {
    mock.env(on, env)
  } else {
    on('env.get', ($, e) => (e.name === 'TICKET_PANES_TICKET' ? { deny: 'the variable cannot be read here' } : { value: env[e.name] }))
    on('state.get', roleRef, () => ({ value: { value: kept, version: 1 } }))
  }
  mock.clock(on, { now: 1_000_000 })
  on('fs.stat', ($, e) => {
    if (e.path !== FILE || w.ticket === undefined) return { deny: `ENOENT: no such file or directory, stat '${e.path}'` }
    return { value: { kind: 'file', size: w.ticket.text.length, mtimeMs: w.ticket.mtimeMs, isLink: false } }
  })
  on('fs.read', ($, e) => {
    if (e.path !== FILE || w.ticket === undefined) return { deny: `ENOENT: no such file or directory, open '${e.path}'` }
    const text = w.ticket.text
    if (w.afterRead !== undefined) {
      w.ticket = w.afterRead
      w.afterRead = undefined
    }
    return { value: text }
  })
  on('session.id', () => ({ value: w.sessionId }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('store.set', ($, e) => {
    if (w.storeRefusals > 0) {
      w.storeRefusals -= 1
      return { deny: 'the store refused the write' }
    }
    w.records.push({ key: e.key, value: e.value })
    return { value: undefined }
  })
  on('prompt.compose', () => ({ sections: [BASE] }))
  on('prompt.submit', ($, e) => {
    w.contexts.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('store.get', ($, e) => ({ value: w.stored[e.key] }))
  on('store.keys', () => ({ value: Object.keys(w.stored) }))
  on('process.run', async ($, e) => {
    const calls = w.herdr.runs.length
    try {
      const answer = await w.herdr.run(e.argv, e.init)
      if (answer === undefined) return { value: ran(127, '', `${e.argv[0]}: command not found`) }
      return { value: answer }
    } catch (error) {
      return { deny: error instanceof Error ? error.message : String(error) }
    } finally {
      // The call as HerdrWorld names it, when it was one of Herdr's.
      if (w.herdr.runs.length > calls) w.events.push(w.herdr.steps().at(-1) ?? '')
    }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => {
    w.events.push('end')
    return { sessionId: e.sessionId }
  })
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    w.events.push(`toast ${e.text}`)
    return { value: undefined }
  })
  return w
}

function ran(exitCode: number, stdout: string, stderr: string): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

// A new session starting; an enable or a worker respawn raises it too, after this conversation's
// compose may already have run.
async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
}

async function compose($: Engine, traits: PromptComposeInput['traits'] = []): Promise<readonly PromptComposeSection[]> {
  return (await $.prompt.compose({ ...COMPOSE, traits })).sections
}

// A prompt the person typed (R5's counted prompt), with `context` when another hook attached some.
async function say($: Engine, context?: readonly string[]): Promise<void> {
  await $.prompt.submit({ text: 'what next?', wait: false, origin: ORIGIN, ...(context ? { context } : {}) })
}

async function slash($: Engine, name: string): Promise<void> {
  await $.prompt.submit({ text: `/${name}`, command: { name, args: '' }, wait: false, origin: ORIGIN })
}

async function end($: Engine, reason: SessionEndReason, sessionId: string): Promise<SessionEndResult> {
  return $.session.end({ reason, sessionId, resume: { id: sessionId } })
}

function change(w: World, mtimeMs: number, text: string): void {
  w.ticket = { mtimeMs, text }
}

function note(text: string): string {
  return `Ticket x-ab12 changed; its current text:\n\n${text}`
}

// ---------- the system prompt ----------

test("AC: a side session's composed prompt ends with a section holding the ticket's text and its rules", async ($, on) => {
  world(on, SIDE_ENV)
  const sections = await compose($)
  expect(sections).toHaveLength(2)
  expect(sections[0]).toEqual(BASE)
  const side = sections[1]
  expect(side?.id).toBe('ticket-panes:side')
  expect(side?.scope).toBe('session')
  const text = side?.text ?? ''
  expect(text).toContain('side agent for tk ticket x-ab12')
  expect(text).toContain(`\`${FILE}\``)
  expect(text).toContain(`<ticket-file>\n${V1}\n</ticket-file>`)
  expect(text).toContain('must not edit')
  expect(text).toContain('backlog epic')
  expect(text).toContain('`.tmp/`')
  expect(text).toContain('must not commit or push')
  expect(text).toContain('no status changes')
  expect(text).toContain('Ticket x-ab12 changed; its current text:')
})

test("AC: a main session's composed prompt has no ticket section", async ($, on) => {
  world(on, { TICKETS_DIR: DIR, HC_TERMINAL_ID: 't1' })
  expect(await compose($)).toEqual([BASE])
})

test('a kept role of kind side reads as the side session it was', async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR }, { kind: 'side', sideTicket: 'x-ab12' })
  expect((await compose($))[1]?.id).toBe('ticket-panes:side')
  await say($)
  expect(w.records).toHaveLength(1)
})

// The kind decides, and a side role names its ticket: a kept role with one but not the other is
// no side session, so nothing here acts on it.
test('a kept role of kind main that names a ticket is a main session: no section, note or record', async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR }, { kind: 'main', sideTicket: 'x-ab12' })
  expect(await compose($)).toEqual([BASE])
  await say($)
  expect(w.contexts).toEqual([undefined])
  expect(w.records).toEqual([])
})

test('a kept role of kind side that names no ticket does nothing either', async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR }, { kind: 'side' })
  expect(await compose($)).toEqual([BASE])
  await say($)
  expect(w.contexts).toEqual([undefined])
  expect(w.records).toEqual([])
})

test("a ticket file that can't be read still leaves the rules, and says where the text is", async ($, on) => {
  const w = world(on, SIDE_ENV)
  w.ticket = undefined
  const text = (await compose($))[1]?.text ?? ''
  expect(text).toContain('must not edit')
  expect(text).toContain(`The ticket's file, \`${FILE}\`, could not be read (`)
  expect(text).toContain('ENOENT')
  expect(text).toContain('Run `tk show x-ab12` for its text.')
  expect(text).not.toContain('<ticket-file>')
})

test('with no tickets folder at all, the section says so and keeps the rules', async ($, on) => {
  world(on, { TICKET_PANES_TICKET: 'x-ab12' })
  const text = (await compose($))[1]?.text ?? ''
  expect(text).toContain('backlog epic')
  expect(text).toContain("The ticket's file could not be read (no tickets folder was found). Run `tk show x-ab12` for its text.")
})

test('a side ticket no tk id could be names no file: the section says it could not be read, and nothing outside the tickets dir is read', async ($, on) => {
  // Ahead of the world's own fs hooks, so it sees every look; the world registers the bare
  // events, so these have a matcher.
  const looked: string[] = []
  on('fs.stat', {}, ($, e, next) => {
    looked.push(`stat ${e.path}`)
    return next(e)
  })
  on('fs.read', {}, ($, e, next) => {
    looked.push(`read ${e.path}`)
    return next(e)
  })
  const w = world(on, { TICKET_PANES_TICKET: '../x', TICKETS_DIR: DIR })
  const text = (await compose($))[1]?.text ?? ''
  expect(text).toContain('must not edit')
  expect(text).toContain("The ticket's file could not be read (the id is not a tk id). Run `tk show ../x` for its text.")
  await say($)
  expect(w.contexts).toEqual([undefined])
  expect(looked).toEqual([])
})

// ---------- ticket changes as notes (D16) ----------

test('AC: a change between two counted prompts reaches the second as a note; no change, no note', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  await say($)
  expect(w.contexts).toEqual([undefined])
  change(w, 200, V2)
  await say($)
  expect(w.contexts[1]).toEqual([note(V2)])
  expect(w.contexts[1]?.[0]).toStartWith('Ticket x-ab12 changed')
  // Sent once: the next prompt, with the file as it was, carries nothing.
  await say($)
  expect(w.contexts[2]).toBeUndefined()
})

test('the note joins the context other hooks attached, after it', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await say($, ['from another hook'])
  expect(w.contexts).toEqual([['from another hook', note(V2)]])
})

test('a slash command or a hidden prompt carries no note and leaves the change for the next counted prompt', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await slash($, 'model')
  await $.prompt.submit({ text: 'a hidden prompt', isMeta: true, wait: false, origin: ORIGIN })
  expect(w.contexts).toEqual([undefined, undefined])
  await say($)
  expect(w.contexts[2]).toEqual([note(V2)])
})

test("a new session's first counted prompt, ahead of its first compose, carries no note: the compose brings the text", async ($, on) => {
  const w = world(on, SIDE_ENV)
  await start($)
  await say($)
  expect(w.contexts).toEqual([undefined])
  expect((await compose($))[1]?.text).toContain(`<ticket-file>\n${V1}\n</ticket-file>`)
  await say($)
  change(w, 200, V2)
  await say($)
  expect(w.contexts).toEqual([undefined, undefined, [note(V2)]])
})

test('in a new session, /context ahead of the first compose leaves that compose due', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await start($)
  await compose($, ['analysis'])
  await say($)
  expect(w.contexts).toEqual([undefined])
})

test('a session.start that no compose follows (an enable, a respawn) still lets later notes through', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await start($)
  await say($)
  change(w, 200, V2)
  await say($)
  expect(w.contexts[1]).toEqual([note(V2)])
})

test('a compose ahead of session.start skips at most one note', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  await start($)
  await say($)
  change(w, 200, V2)
  await say($)
  expect(w.contexts[1]).toEqual([note(V2)])
})

test('a new session still records its first counted prompt, ahead of its first compose', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await start($)
  await say($)
  expect(w.records).toEqual([{ key: KEY, value: { sessionId: 'S1', cwd: '/repo' } }])
})

test("after a reload, with no compose in this load, the first counted prompt sends the ticket's text", async ($, on) => {
  const w = world(on, SIDE_ENV)
  await say($)
  await say($)
  expect(w.contexts).toEqual([[note(V1)], undefined])
})

test('a compose that could not read the file leaves the text to the first counted prompt that can', async ($, on) => {
  const w = world(on, SIDE_ENV)
  w.ticket = undefined
  await compose($)
  await say($)
  change(w, 100, V1)
  await say($)
  expect(w.contexts).toEqual([undefined, [note(V1)]])
})

test('a later compose that could not read the file drops the baseline, so the text follows as a note', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  w.ticket = undefined
  await compose($)
  // Back as it was: the agent's prompt no longer holds it, so the next counted prompt sends it.
  change(w, 100, V1)
  await say($)
  expect(w.contexts).toEqual([[note(V1)]])
})

test('a file gone at a counted prompt sends no note; the change shows once it is back', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  w.ticket = undefined
  await say($)
  change(w, 300, V2)
  await say($)
  expect(w.contexts).toEqual([undefined, [note(V2)]])
})

test('a render that only measures the prompt (/context) shows the new text but still leaves the note to come', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  expect((await compose($, ['analysis']))[1]?.text).toContain(V2)
  await say($)
  expect(w.contexts).toEqual([[note(V2)]])
})

test('a teammate render leaves the note for the main agent', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await compose($, ['teammate'])
  await say($)
  expect(w.contexts).toEqual([[note(V2)]])
})

// Another plugin measuring the prompt with `$.prompt.compose()`: composed for nobody to send. It
// passes every compose fact, as the engine's own would, so ticket-panes' hook runs on it. The
// fixture runs on its own, so it cannot use this file's COMPOSE.
const MEASURER: Plugin = {
  name: 'measurer',
  register(on) {
    on('prompt.suggest', async $ => {
      await $.prompt.compose({ model: 'claude-test', promptModel: 'claude-test', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
      return { isShown: false }
    })
  },
}

test('a compose another plugin asks for leaves the note to come', { plugins: [MEASURER] }, async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await $.prompt.suggest({ text: 'run the tests', origin: { kind: 'suggestion' } })
  await say($)
  expect(w.contexts).toEqual([[note(V2)]])
})

test('a change landing between the stat and the read is sent again', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 150, V2)
  w.afterRead = { mtimeMs: 200, text: V1 }
  await say($)
  await say($)
  expect(w.contexts).toEqual([[note(V2)], [note(V1)]])
})

test('a file put back to an older mtime is still a change', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 50, V2)
  await say($)
  expect(w.contexts).toEqual([[note(V2)]])
})

test("AC: after a note and then /clear, the first counted prompt carries the ticket's current text", async ($, on) => {
  const w = world(on, SIDE_ENV)
  await start($)
  await compose($)
  change(w, 200, V2)
  await say($)
  expect(w.contexts[0]).toEqual([note(V2)])
  await end($, 'clear', 'S1')
  await say($)
  expect(w.contexts[1]).toEqual([note(V2)])
  await say($)
  expect(w.contexts[2]).toBeUndefined()
})

test('AC: when compose runs again after /clear, the new prompt holds the current text and no note follows', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await say($)
  await end($, 'clear', 'S1')
  expect((await compose($))[1]?.text).toContain(`<ticket-file>\n${V2}\n</ticket-file>`)
  await say($)
  expect(w.contexts).toEqual([[note(V2)], undefined])
})

test('after /clear with the ticket as the last compose embedded it, no note is sent', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  await say($)
  await end($, 'clear', 'S1')
  await say($)
  expect(w.contexts).toEqual([undefined, undefined])
})

test('/resume puts the baseline back to the last compose, as /clear does', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await say($)
  await end($, 'resume', 'S1')
  await say($)
  expect(w.contexts).toEqual([[note(V2)], [note(V2)]])
})

test('a session that ends for another reason leaves the baseline where it was', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await compose($)
  change(w, 200, V2)
  await say($)
  await end($, 'other', 'S1')
  await say($)
  expect(w.contexts).toEqual([[note(V2)], undefined])
})

test('after a compaction, the next counted prompt carries the current text again', async ($, on) => {
  const w = world(on, SIDE_ENV)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }))
  await compose($)
  change(w, 200, V2)
  await say($)
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  expect(w.contexts).toEqual([[note(V2)], [note(V2)]])
})

test("the engine's own compaction and a plugin's resend the text, as /compact does", async ($, on) => {
  const w = world(on, SIDE_ENV)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }))
  await compose($)
  change(w, 200, V2)
  await say($)
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  await $.session.compact({ trigger: 'plugin', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  expect(w.contexts).toEqual([[note(V2)], [note(V2)], [note(V2)]])
})

test('after a compaction, a ticket as the last compose embedded it sends no note', async ($, on) => {
  const w = world(on, SIDE_ENV)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }))
  await compose($)
  await say($)
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  expect(w.contexts).toEqual([undefined, undefined])
})

test('a precompute installs nothing, so the note already sent stands', async ($, on) => {
  const w = world(on, SIDE_ENV)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }))
  await compose($)
  change(w, 200, V2)
  await say($)
  await $.session.compact({ trigger: 'precompute', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  expect(w.contexts).toEqual([[note(V2)], undefined])
})

test("a subagent's compaction or a skipped one leaves the main conversation's baseline", async ($, on) => {
  const w = world(on, SIDE_ENV)
  let isSkip = false
  on('session.compact', () => (isSkip ? { skip: 'off' } : { messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }))
  await compose($)
  change(w, 200, V2)
  await say($)
  await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  isSkip = true
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'what next?', toolUses: [] }] })
  await say($)
  expect(w.contexts).toEqual([[note(V2)], undefined, undefined])
})

test('a main session gets no notes', async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR })
  await say($)
  change(w, 200, V2)
  await say($)
  expect(w.contexts).toEqual([undefined, undefined])
})

// ---------- the session record (R3) ----------

test('AC: the first counted prompt records the session id and root for the ticket; later ones do not', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await say($)
  expect(w.records).toEqual([{ key: KEY, value: { sessionId: 'S1', cwd: '/repo' } }])
  await say($)
  expect(w.records).toHaveLength(1)
})

test('AC: /model alone records nothing; the next counted prompt records', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await slash($, 'model')
  expect(w.records).toEqual([])
  await say($)
  expect(w.records).toEqual([{ key: KEY, value: { sessionId: 'S1', cwd: '/repo' } }])
})

test('AC: after /clear or /resume, the next counted prompt records the id then current', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await say($)
  await end($, 'clear', 'S1')
  w.sessionId = 'S2'
  await slash($, 'model')
  expect(w.records).toHaveLength(1)
  await say($)
  await say($)
  await end($, 'resume', 'S2')
  w.sessionId = 'S3'
  await say($)
  expect(w.records.map(r => r.value)).toEqual([
    { sessionId: 'S1', cwd: '/repo' },
    { sessionId: 'S2', cwd: '/repo' },
    { sessionId: 'S3', cwd: '/repo' },
  ])
})

test('a session that ends for another reason is not recorded again', async ($, on) => {
  const w = world(on, SIDE_ENV)
  await say($)
  await end($, 'other', 'S1')
  await say($)
  expect(w.records).toHaveLength(1)
})

test('a record the store refuses is tried again on the next counted prompt, and the note still goes', async ($, on) => {
  const w = world(on, SIDE_ENV)
  w.storeRefusals = 1
  await say($)
  expect(w.records).toEqual([])
  expect(w.logs.some(l => l.includes('could not be recorded') && l.includes('the store refused the write'))).toBe(true)
  expect(w.contexts).toEqual([[note(V1)]])
  await say($)
  expect(w.records).toEqual([{ key: KEY, value: { sessionId: 'S1', cwd: '/repo' } }])
})

test('with no tickets folder, nothing is recorded', async ($, on) => {
  const w = world(on, { TICKET_PANES_TICKET: 'x-ab12' })
  await say($)
  expect(w.records).toEqual([])
})

test('a main session records nothing', async ($, on) => {
  const w = world(on, { TICKETS_DIR: DIR, HC_TERMINAL_ID: 't1' })
  await say($)
  expect(w.records).toEqual([])
})

// ---------- processes the pane's Claude starts (R4) ----------
// The launcher names the folder it starts the side pane in (TICKET_PANES_CWD), and every process
// the pane's Claude starts inherits it with the ticket. So any `claude` a hook or tool starts from
// the pane loads the user's plugins with both: a child `claude -p`, say, that labels the pane from
// the temp folder. Only the pane's own Claude, a REPL drawing on the terminal in the launch folder,
// is the side session.

const LAUNCHED = { ...SIDE_ENV, HC_TERMINAL_ID: 't2', TICKET_PANES_CWD: '/repo' }
const TEMP = '/private/var/folders/xy/T'

// The session's root is `root`. Registered ahead of world(), so it answers first; world registers
// the bare event, so this one has a matcher.
function rootedAt(on: On, root: string): void {
  on('session.root', {}, () => ({ value: root }))
}

// The session draws nowhere, as a `claude -p` run: `$.session.surfaces()` is empty. Ahead of
// world(), with a matcher, as `rootedAt`.
function drawsNowhere(on: On): void {
  on('session.surfaces', {}, () => ({ value: [] }))
}

// A child `claude` as its own session: a fresh load whose session starts in `cwd`, drawing on the
// terminal or (a `claude -p`) nowhere.
async function startChild($: Engine, cwd: string, isInteractive: boolean): Promise<void> {
  await $.session.start({ cwd, surface: isInteractive ? 'terminal' : null, isInteractive })
}

// Each prompt, a ticket change, a /clear and a prompt after it, as a side session would note and
// record them.
async function promptsAndClear($: Engine, w: World, sessionId: string): Promise<void> {
  await say($)
  change(w, 200, V2)
  await say($)
  await end($, 'clear', sessionId)
  await say($)
}

test("AC: a child `claude` in another folder (the pane's ticket, a root other than the launch folder) adds no section, sends no note and records nothing", async ($, on) => {
  rootedAt(on, TEMP)
  const w = world(on, LAUNCHED)
  w.sessionId = 'T1'
  await startChild($, TEMP, true)
  expect(await compose($)).toEqual([BASE])
  await promptsAndClear($, w, 'T1')
  expect(w.contexts).toEqual([undefined, undefined, undefined])
  expect(w.records).toEqual([])
})

test("AC: a child `claude -p` in the launch folder (the pane's ticket and root, drawing nowhere) adds no section, sends no note and records nothing", async ($, on) => {
  drawsNowhere(on)
  const w = world(on, LAUNCHED)
  w.sessionId = 'T1'
  await startChild($, '/repo', false)
  expect(await compose($)).toEqual([BASE])
  await promptsAndClear($, w, 'T1')
  expect(w.contexts).toEqual([undefined, undefined, undefined])
  expect(w.records).toEqual([])
})

test("the pane's own Claude, its root the launch folder, is the side session", async ($, on) => {
  const w = world(on, LAUNCHED)
  await start($)
  expect((await compose($))[1]?.id).toBe('ticket-panes:side')
  await say($)
  expect(w.records).toEqual([{ key: KEY, value: { sessionId: 'S1', cwd: '/repo' } }])
})

// AC: sessions in order, sharing the user's store as separate processes do. The test kit loads
// the plugin once per test, so each session is a test of its own: the first is the pane's own
// Claude, the others children it starts right after, one in another folder and one a `claude -p`
// in the launch folder. The store's writes are kept here, across them, and each later one checks
// that the ones before it ran.
const SHARED_WRITES: { key: string; value: unknown }[] = []
const PANE_RECORD = { key: KEY, value: { sessionId: 'S3', cwd: '/repo' } }

// Keeps every store write in SHARED_WRITES; ahead of world()'s own hook, so it sees each one.
function sharedStore(on: On): void {
  on('store.set', {}, ($, e, next) => {
    SHARED_WRITES.push({ key: e.key, value: e.value })
    return next(e)
  })
}

test("AC (session 1 of 3): the pane's own Claude records its id and folder on its first counted prompt, after /clear and after /resume", async ($, on) => {
  sharedStore(on)
  const w = world(on, LAUNCHED)
  await start($)
  await say($)
  await end($, 'clear', 'S1')
  w.sessionId = 'S2'
  await say($)
  await end($, 'resume', 'S2')
  w.sessionId = 'S3'
  await say($)
  expect(SHARED_WRITES.map(r => r.value)).toEqual([
    { sessionId: 'S1', cwd: '/repo' },
    { sessionId: 'S2', cwd: '/repo' },
    { sessionId: 'S3', cwd: '/repo' },
  ])
})

test('AC (session 2 of 3): a child `claude` in another folder right after leaves the record the pane wrote', async ($, on) => {
  expect(SHARED_WRITES).toHaveLength(3)
  expect(SHARED_WRITES.at(-1)).toEqual(PANE_RECORD)
  sharedStore(on)
  rootedAt(on, TEMP)
  const w = world(on, LAUNCHED)
  w.sessionId = 'T1'
  await startChild($, TEMP, true)
  await promptsAndClear($, w, 'T1')
  expect(SHARED_WRITES).toHaveLength(3)
  expect(SHARED_WRITES.at(-1)).toEqual(PANE_RECORD)
})

test('AC (session 3 of 3): a child `claude -p` in the launch folder right after leaves the record the pane wrote', async ($, on) => {
  expect(SHARED_WRITES).toHaveLength(3)
  expect(SHARED_WRITES.at(-1)).toEqual(PANE_RECORD)
  sharedStore(on)
  drawsNowhere(on)
  const w = world(on, LAUNCHED)
  w.sessionId = 'T2'
  await startChild($, '/repo', false)
  await promptsAndClear($, w, 'T2')
  expect(SHARED_WRITES).toHaveLength(3)
  expect(SHARED_WRITES.at(-1)).toEqual(PANE_RECORD)
})

// ---------- leaving the side Claude ----------
// The main session runs in terminal t1, shown in pane p1. The side pane p2 shows the side
// session's own terminal, t2 (LAUNCHED's HC_TERMINAL_ID), and the run-activity pane p3 below it
// shows t3. The record is kept under the main session's terminal. The side pane closes by itself
// when its Claude exits, so the side session closes only the activity pane.

const SIDE_RECORD = {
  ticketId: 'x-ab12',
  paneId: 'p2',
  paneTerminalId: 't2',
  agentName: 'tp-x-ab12',
  activityPaneId: 'p3',
  activityTerminalId: 't3',
  activityTicketId: 'x-ab12',
}
const LAYOUT = { p1: 't1', p2: 't2', p3: 't3' }
const TERMINALS = { t1: {}, t2: { status: 'idle' }, t3: {} } as const

// A world whose store holds the side pane's record, with each pane showing its terminal.
function paned(w: World): World {
  w.stored = { 'side:t1': SIDE_RECORD }
  w.herdr = new HerdrWorld({ terminals: TERMINALS, panes: LAYOUT })
  return w
}

// The Herdr calls among the world's events.
function herdrRuns(w: World): string[] {
  return w.events.filter(event => event.startsWith('hc ') || event.startsWith('app '))
}

test("AC: /exit in the side pane closes the activity pane below it after the engine's end step, and leaves its own pane to close with its Claude", async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  await start($)
  expect(await end($, 'prompt_input_exit', 'S1')).toEqual({ sessionId: 'S1' })
  expect(w.events).toEqual(['end', 'app ls', 'app pane.close p3'])
  expect([...w.herdr.panes.keys()]).toEqual(['p1', 'p2'])
  // The record is only read: the main session's next look drops what is gone.
  expect(w.records).toEqual([])
})

test("leaving makes each Herdr call with the end step's short bound", async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  await end($, 'prompt_input_exit', 'S1')
  expect(w.herdr.timeouts).toEqual([400, 400])
})

test('AC: with no activity pane, leaving closes nothing and asks Herdr nothing', async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  const { activityPaneId, activityTerminalId, activityTicketId, ...side } = SIDE_RECORD
  w.stored = { 'side:t1': side }
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual([])
  expect([...w.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
})

test('AC: /clear, /resume and any other end of a side session close no pane', async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  await start($)
  for (const reason of ['clear', 'resume', 'other', 'logout'] as const) await end($, reason, 'S1')
  expect(herdrRuns(w)).toEqual([])
})

test('AC: a main session that ends with prompt_input_exit closes no pane', async ($, on) => {
  const main = paned(world(on, { TICKETS_DIR: DIR, HC_TERMINAL_ID: 't1' }))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(main)).toEqual([])
})

test('a side session outside herdr (no HC_TERMINAL_ID) closes no pane when it is left', async ($, on) => {
  const w = paned(world(on, SIDE_ENV))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual([])
})

test('a side session whose HC_TERMINAL_ID is empty closes no pane when it is left', async ($, on) => {
  const w = paned(world(on, { ...SIDE_ENV, HC_TERMINAL_ID: '' }))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual([])
})

// The kind decides, and a side role names its ticket, as for the hooks above: a kept role in a
// herdr terminal with one but not the other closes nothing.
test('a kept role of kind main that names a ticket closes no pane when it is left', async ($, on) => {
  const main = paned(world(on, LAUNCHED, { kind: 'main', sideTicket: 'x-ab12', hcTerminalId: 't2' }))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(main)).toEqual([])
})

test('a kept role of kind side that names no ticket closes no pane when it is left', async ($, on) => {
  const side = paned(world(on, LAUNCHED, { kind: 'side', hcTerminalId: 't2' }))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(side)).toEqual([])
})

test('a kept side role in a herdr terminal is the side session: leaving closes its activity pane', async ($, on) => {
  const side = paned(world(on, LAUNCHED, { kind: 'side', sideTicket: 'x-ab12', hcTerminalId: 't2' }))
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(side)).toEqual(['app ls', 'app pane.close p3'])
})

test("AC: a child `claude` in another folder, leaving with the pane's variables, closes no pane", async ($, on) => {
  rootedAt(on, TEMP)
  const w = paned(world(on, LAUNCHED))
  await startChild($, TEMP, true)
  await end($, 'prompt_input_exit', 'T1')
  expect(herdrRuns(w)).toEqual([])
})

test("AC: a child `claude -p` in the launch folder, leaving with the pane's variables, closes no pane", async ($, on) => {
  drawsNowhere(on)
  const w = paned(world(on, LAUNCHED))
  await startChild($, '/repo', false)
  await end($, 'prompt_input_exit', 'T1')
  expect(herdrRuns(w)).toEqual([])
})

test('AC (E9): an activity pane already closed (a switch got there first) or now showing another terminal is not closed', async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  w.herdr = new HerdrWorld({ terminals: TERMINALS, panes: { p1: 't1', p2: 't2' } })
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual(['app ls'])
  // The pane id now shows a terminal the record never had in it.
  w.events = []
  w.herdr = new HerdrWorld({ terminals: { ...TERMINALS, t9: {} }, panes: { p1: 't1', p2: 't2', p3: 't9' } })
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual(['app ls'])
  expect([...w.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p3'])
})

test('AC: Herdr failing or not answering: the end still resolves, closes nothing on a guess, and shows no toast', async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  for (const failed of [{ message: 'no window (faked)' }, 'rejects'] as const) {
    w.events = []
    w.herdr = new HerdrWorld({ terminals: TERMINALS, panes: LAYOUT, fails: { 'app ls': failed } })
    expect(await end($, 'prompt_input_exit', 'S1'), JSON.stringify(failed)).toEqual({ sessionId: 'S1' })
    expect(w.events, JSON.stringify(failed)).toEqual(['end', 'app ls'])
  }
  // The window answers but the close fails: passed over.
  for (const failed of [{ message: 'no pane p3 (faked)' }, 'rejects'] as const) {
    w.events = []
    w.herdr = new HerdrWorld({ terminals: TERMINALS, panes: LAYOUT, fails: { 'app pane.close': failed } })
    expect(await end($, 'prompt_input_exit', 'S1'), JSON.stringify(failed)).toEqual({ sessionId: 'S1' })
    expect(w.events, JSON.stringify(failed)).toEqual(['end', 'app ls', 'app pane.close p3'])
  }
})

test('a store that cannot be read closes nothing and asks Herdr nothing, with no toast', async ($, on) => {
  on('store.keys', {}, () => ({ deny: 'the store is locked (faked)' }))
  const w = paned(world(on, LAUNCHED))
  expect(await end($, 'prompt_input_exit', 'S1')).toEqual({ sessionId: 'S1' })
  expect(w.events).toEqual(['end'])
})

test("every record naming this side terminal counts, under any main session's key, with one window look; others are left alone", async ($, on) => {
  const w = paned(world(on, LAUNCHED))
  w.stored = {
    'side:t1': SIDE_RECORD,
    // A main session that ended unclicked left a record naming this terminal too.
    'side:t5': { ...SIDE_RECORD, activityPaneId: 'p6', activityTerminalId: 't6' },
    // Another side pane's record, and a key that is no side record.
    'side:t7': { ...SIDE_RECORD, paneId: 'p8', paneTerminalId: 't8', activityPaneId: 'p9', activityTerminalId: 't9' },
    [KEY]: { sessionId: 'S0', cwd: '/repo' },
  }
  w.herdr = new HerdrWorld({
    terminals: { ...TERMINALS, t6: {}, t8: {}, t9: {} },
    panes: { ...LAYOUT, p6: 't6', p8: 't8', p9: 't9' },
  })
  await end($, 'prompt_input_exit', 'S1')
  expect(herdrRuns(w)).toEqual(['app ls', 'app pane.close p3', 'app pane.close p6'])
  expect([...w.herdr.panes.keys()]).toEqual(['p1', 'p2', 'p8', 'p9'])
})

