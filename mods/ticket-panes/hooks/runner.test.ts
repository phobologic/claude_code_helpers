import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { app, appDo, closePane, field, hc, text } from './herdr'

// herdr.ts's two runners, the ones route.ts, switch.ts and activity.ts call Herdr through. They run
// against a stand-in `$` whose `process.run` gives one faked answer and records what it was asked.
// - `hc <args> --json` answers JSON on stdout, and on failure exits non-zero (3 for not_found) with
//   `{ error: { kind, message, hint } }` on stderr.
// - `herdr-app ls` and `herdr-app do <command> <json>` answer JSON on stdout, and on failure exit 1
//   with `{ error: "<message>" }` on stdout.

type Asked = { argv: string[]; init?: ProcessRunInit }

function written(exitCode: number, stdout: string, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

// A `$` whose `process.run` answers `out`, or rejects with it when it is an Error.
function stand(out: ProcessRunResult | Error) {
  const asked: Asked[] = []
  const run = async (argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> => {
    asked.push({ argv: [...argv], init })
    if (out instanceof Error) throw out
    return out
  }
  return { $: { process: { run } } as unknown as EngineInterface, asked }
}

function hcError(kind: string, message?: string): string {
  return JSON.stringify({ error: { kind, ...(message === undefined ? {} : { message }), hint: '' } })
}

// ---------- hc ----------

test('a call hc answers gives the whole JSON it printed, run as hc <args> --json with a 10 s timeout', async () => {
  const info = { address: 't2', state: 'live', cols: 80 }
  const s = stand(written(0, JSON.stringify(info)))
  expect(await hc(s.$, ['get', 't2'])).toStrictEqual({ isOk: true, result: info })
  expect(s.asked).toEqual([{ argv: ['hc', 'get', 't2', '--json'], init: { timeoutMs: 10_000 } }])
})

test('a timeout given to hc is the one the call runs with', async () => {
  const s = stand(written(0, JSON.stringify({ ended: true })))
  await hc(s.$, ['wait', 't2', '--timeout', '30'], 45_000)
  expect(s.asked).toEqual([{ argv: ['hc', 'wait', 't2', '--timeout', '30', '--json'], init: { timeoutMs: 45_000 } }])
})

test('a call hc answers with output that is not JSON goes through with no result', async () => {
  const s = stand(written(0, 't2 live\n'))
  expect(await hc(s.$, ['get', 't2'])).toStrictEqual({ isOk: true, result: undefined })
})

test("AC: hc's error gives its kind as the code and its message as the reason; not_found exits 3", async () => {
  const s = stand(written(3, '', hcError('not_found', 'no terminal t9')))
  expect(await hc(s.$, ['get', 't9'])).toStrictEqual({ isOk: false, code: 'not_found', reason: 'no terminal t9' })
  const other = stand(written(1, '', hcError('finished', 'terminal t2 has finished')))
  expect(await hc(other.$, ['keys', 't2', 'esc'])).toStrictEqual({ isOk: false, code: 'finished', reason: 'terminal t2 has finished' })
})

test('an hc error with a kind and no message gives the kind, and the first line of stderr as the reason', async () => {
  const stderr = `${hcError('server')}\n`
  const s = stand(written(1, '', stderr))
  expect(await hc(s.$, ['ls'])).toStrictEqual({ isOk: false, code: 'server', reason: hcError('server') })
})

test('hc stderr that is not its JSON gives no code, and its first line as the reason', async () => {
  const s = stand(written(2, '', '\n  error: unexpected argument --bogus\n\nUsage: hc get <TERMINAL>\n'))
  expect(await hc(s.$, ['get', '--bogus'])).toStrictEqual({ isOk: false, code: undefined, reason: 'error: unexpected argument --bogus' })
})

test('an hc failure with nothing on stderr gives its exit status as the reason', async () => {
  const s = stand(written(4, '', ''))
  expect(await hc(s.$, ['label', 't2', 'a=b'])).toStrictEqual({ isOk: false, code: undefined, reason: 'exit status 4' })
})

test("an hc call that never answers (hc missing, or past its time) gives no code, and the run's message", async () => {
  const s = stand(new Error('process.run: hc get ran past its timeout'))
  expect(await hc(s.$, ['get', 't2'])).toStrictEqual({ isOk: false, reason: 'process.run: hc get ran past its timeout' })
  // A rejection that is no Error is named as it is.
  const odd = { $: { process: { run: async () => Promise.reject('hc is not installed') } } as unknown as EngineInterface }
  expect(await hc(odd.$, ['get', 't2'])).toStrictEqual({ isOk: false, reason: 'hc is not installed' })
})

// ---------- herdr-app ----------

test('a call herdr-app answers gives its JSON, run as herdr-app <args> with a 10 s timeout', async () => {
  const layout = { spaces: [] }
  const s = stand(written(0, JSON.stringify(layout)))
  expect(await app(s.$, ['ls'])).toStrictEqual({ isOk: true, result: layout })
  expect(s.asked).toEqual([{ argv: ['herdr-app', 'ls'], init: { timeoutMs: 10_000 } }])
  const timed = stand(written(0, '{}'))
  await app(timed.$, ['ls'], 400)
  expect(timed.asked.map(asked => asked.init)).toEqual([{ timeoutMs: 400 }])
})

test('appDo runs herdr-app do <command> with its arguments as one JSON object', async () => {
  const s = stand(written(0, JSON.stringify({ pane: 'p2', terminal: 't2' })))
  const argv = ['/bin/sh', '-c', 'cd -- "$0" && exec "$@"', '/repo', 'claude']
  expect(await appDo(s.$, 'pane.split', { direction: 'right', pane: 'p1', argv })).toStrictEqual({ isOk: true, result: { pane: 'p2', terminal: 't2' } })
  expect(s.asked).toEqual([
    { argv: ['herdr-app', 'do', 'pane.split', JSON.stringify({ direction: 'right', pane: 'p1', argv })], init: { timeoutMs: 10_000 } },
  ])
  const timed = stand(written(0, '{}'))
  await appDo(timed.$, 'pane.close', { pane: 'p2' }, 400)
  expect(timed.asked.map(asked => asked.init)).toEqual([{ timeoutMs: 400 }])
})

test("AC: herdr-app's error, { error: message } on stdout with exit status 1, gives its message as the reason", async () => {
  const s = stand(written(1, JSON.stringify({ error: 'no pane p9' })))
  expect(await appDo(s.$, 'pane.close', { pane: 'p9' })).toStrictEqual({ isOk: false, reason: 'no pane p9' })
  // An error answer counts even with exit status 0.
  const quiet = stand(written(0, JSON.stringify({ error: 'no window' })))
  expect(await app(quiet.$, ['ls'])).toStrictEqual({ isOk: false, reason: 'no window' })
})

test('a herdr-app failure that is not its JSON gives the first line of stderr, else of stdout, else its exit status', async () => {
  const stderr = stand(written(2, 'ignored\n', '\nusage: herdr-app do <command> <json>\n  more\n'))
  expect(await app(stderr.$, ['do'])).toStrictEqual({ isOk: false, reason: 'usage: herdr-app do <command> <json>' })
  const stdout = stand(written(1, 'the window is not running\nstart it first\n'))
  expect(await app(stdout.$, ['ls'])).toStrictEqual({ isOk: false, reason: 'the window is not running' })
  const silent = stand(written(5, ''))
  expect(await app(silent.$, ['ls'])).toStrictEqual({ isOk: false, reason: 'exit status 5' })
})

test('a herdr-app answer that is not JSON goes through with no result', async () => {
  const s = stand(written(0, 'ok\n'))
  expect(await app(s.$, ['ls'])).toStrictEqual({ isOk: true, result: undefined })
})

test("a herdr-app call that never answers gives the run's message", async () => {
  const s = stand(new Error('process.run: herdr-app ls ran past its timeout'))
  expect(await app(s.$, ['ls'])).toStrictEqual({ isOk: false, reason: 'process.run: herdr-app ls ran past its timeout' })
})

// ---------- closePane ----------

test('closePane runs herdr-app do pane.close and resolves when herdr-app refuses it or never answers', async () => {
  const refused = stand(written(1, JSON.stringify({ error: 'no pane p3' })))
  await closePane(refused.$, 'p3')
  expect(refused.asked).toEqual([{ argv: ['herdr-app', 'do', 'pane.close', JSON.stringify({ pane: 'p3' })], init: { timeoutMs: 10_000 } }])
  const lost = stand(new Error('process.run: herdr-app do ran past its timeout'))
  await closePane(lost.$, 'p3', 400)
  expect(lost.asked.map(asked => asked.init)).toEqual([{ timeoutMs: 400 }])
})

// ---------- answer readers ----------

test('field reads a key of an object only, and text only a string one', () => {
  expect(field({ a: 1 }, 'a')).toBe(1)
  expect(field(null, 'a')).toBeUndefined()
  expect(field('a', 'length')).toBeUndefined()
  expect(text({ a: 'x' }, 'a')).toBe('x')
  expect(text({ a: 3 }, 'a')).toBeUndefined()
  expect(text(undefined, 'a')).toBeUndefined()
})
