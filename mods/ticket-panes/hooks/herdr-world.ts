import type { ProcessRunInit, ProcessRunResult } from 'claude-code'

// Test support, imported only by the tests: a fake Herdr for `$.process.run`. It answers `hc`
// (herdr-core) and `herdr-app` the way the real ones do, from a world of terminals and the panes
// that show them, and `/usr/bin/uuidgen`. Anything else is left to the test (`run` resolves
// undefined).
//
// - A terminal has an address (`t1`), a state (`live` or `finished`), an agent status (`idle`,
//   `working`, `blocked`, `done`, `error` or none), labels, its foreground argv and its columns.
// - A pane (`p1`) shows one terminal. Closing a pane ends its terminal; a terminal that ends
//   (Claude's `/exit`, a start that fails) takes its pane with it, as herdr-app closes the pane of
//   a program that exits.
// - `herdr-app do pane.split` makes the next pane and terminal never used (`p<n>`, `t<n>`) and
//   halves the split pane's columns between the two. `pane.resize` right moves `px / PX_PER_COL`
//   columns from the pane to the one before it, and left moves them back. A pane that closes does
//   not give its columns back. A split whose argv runs `claude` starts per
//   `starts` (in order; one past the list starts `idle`); any other split runs its argv live with
//   no status.
// - Failures are keyed by `<program> <verb>` or `<program> <verb> <target>`: `hc get`, `hc get t2`,
//   `hc ls`, `hc label`, `hc keys`, `hc send`, `hc wait`, `app ls`, `app pane.split`,
//   `app pane.close p3`, `app pane.resize`, `app agent.focus`, `uuidgen`. A Failure is hc's error
//   kind and message (herdr-app gives only the message), or `rejects` for a call that never answers.

export const UUID = '0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D'
export const NEW_ID = UUID.toLowerCase()
// Pixels per column for `pane.resize`.
export const PX_PER_COL = 8

export type Failure = { kind?: string; message?: string } | 'rejects'
export type Status = 'idle' | 'working' | 'blocked' | 'done' | 'error'
// How a split that runs `claude` starts: ready (`idle`), on a question (`blocked`), still not ready
// after the wait (`working`), or ended at once (`exits`, as a resume of a conversation not found).
export type StartOutcome = 'idle' | 'blocked' | 'working' | 'exits'

export type FakeTerminal = {
  state?: 'live' | 'finished'
  status?: Status
  labels?: Record<string, string>
  // The foreground program's argv; the launch argv when not given.
  foreground?: string[]
  argv?: string[]
  cols?: number
  exitCode?: number
}

export type WorldInit = {
  // Terminals by address.
  terminals?: Record<string, FakeTerminal>
  // Panes by id, each the address of the terminal it shows.
  panes?: Record<string, string>
  starts?: StartOutcome[]
  fails?: Record<string, Failure>
  // How many `hc get` checks still show a terminal live after `/exit` reaches it.
  liveChecksAfterExit?: number
  // What `pane.split` answers in place of the new pane and terminal.
  splitResult?: unknown
}

type Terminal = Required<Pick<FakeTerminal, 'state' | 'labels' | 'cols'>> & FakeTerminal & { liveLeft?: number }

function result(exitCode: number, stdout: string, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

const NOT_FOUND = 3

export class HerdrWorld {
  readonly terminals = new Map<string, Terminal>()
  // Pane id to terminal address, in window order.
  readonly panes = new Map<string, string>()
  readonly runs: string[][] = []
  readonly timeouts: (number | undefined)[] = []
  // The pane the window's focus is in: the first pane until something moves it.
  focused: string | undefined
  private readonly starts: StartOutcome[]
  private readonly init: WorldInit
  private made = 0

  constructor(init: WorldInit = {}) {
    this.init = init
    this.starts = [...(init.starts ?? [])]
    for (const [address, t] of Object.entries(init.terminals ?? {})) this.terminals.set(address, this.terminal(t))
    for (const [pane, address] of Object.entries(init.panes ?? {})) this.panes.set(pane, address)
    this.focused = this.panes.keys().next().value
    const ids = [...this.panes.keys(), ...this.terminals.keys()].map(id => Number(id.replace(/^\D+/, ''))).filter(n => !Number.isNaN(n))
    this.made = Math.max(0, ...ids)
  }

  private terminal(t: FakeTerminal): Terminal {
    return { state: 'live', cols: 200, ...t, labels: { ...(t.labels ?? {}) } }
  }

  // Answers `argv` when it is a call to hc, herdr-app or uuidgen; undefined for anything else.
  async run(argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult | undefined> {
    const [program, ...args] = argv
    if (program !== 'hc' && program !== 'herdr-app' && program !== '/usr/bin/uuidgen') return undefined
    this.runs.push([...argv])
    this.timeouts.push(init?.timeoutMs)
    if (program === '/usr/bin/uuidgen') return this.uuidgen()
    if (program === 'hc') return this.hc(args.filter(arg => arg !== '--json'))
    return this.app(args)
  }

  // Each call seen, in short: `hc get t2`, `hc keys t2 esc`, `app pane.split p1 right`, `uuidgen`.
  // The focus bookkeeping around a split (`herdr-app status`, `pane.focus`) is left out; `focused`
  // shows where it left the focus.
  steps(): string[] {
    const isFocusKeeping = (argv: string[]) => argv[0] === 'herdr-app' && (argv[1] === 'status' || argv[2] === 'pane.focus')
    return this.runs.filter(argv => !isFocusKeeping(argv)).map(argv => {
      const [program, ...rest] = argv
      if (program === '/usr/bin/uuidgen') return 'uuidgen'
      if (program === 'hc') return ['hc', ...rest.filter(arg => arg !== '--json')].join(' ').replace(/ --timeout \d+$/, '')
      if (rest[0] === 'ls') return 'app ls'
      const args = JSON.parse(rest[2] ?? '{}') as Record<string, unknown>
      const parts = ['app', rest[1] ?? '', String(args.pane ?? args.terminal ?? '')]
      if (args.direction !== undefined) parts.push(String(args.direction))
      if (args.px !== undefined) parts.push(String(args.px))
      return parts.join(' ')
    })
  }

  // The timeout of each call in `steps()`, in the same order.
  stepTimeouts(): (number | undefined)[] {
    return this.timeouts.filter((_, at) => {
      const argv = this.runs[at] ?? []
      return !(argv[0] === 'herdr-app' && (argv[1] === 'status' || argv[2] === 'pane.focus'))
    })
  }

  // The newest call in `steps()`'s short form, or undefined when it was focus bookkeeping.
  lastStep(): string | undefined {
    const argv = this.runs.at(-1)
    if (argv === undefined || (argv[0] === 'herdr-app' && (argv[1] === 'status' || argv[2] === 'pane.focus'))) return undefined
    return this.steps().at(-1)
  }

  // The argv each `pane.split` was given, in order.
  splitArgvs(): string[][] {
    return this.runs
      .filter(argv => argv[0] === 'herdr-app' && argv[2] === 'pane.split')
      .map(argv => (JSON.parse(argv[3] ?? '{}') as { argv?: string[] }).argv ?? [])
  }

  // The pane showing `address`, if any.
  paneOf(address: string): string | undefined {
    return [...this.panes].find(([, shown]) => shown === address)?.[0]
  }

  private failure(label: string, target: string | undefined): Failure | undefined {
    return this.init.fails?.[`${label} ${target}`] ?? this.init.fails?.[label]
  }

  private end(address: string): void {
    const t = this.terminals.get(address)
    if (t !== undefined) {
      t.state = 'finished'
      t.status = undefined
    }
    const pane = this.paneOf(address)
    if (pane !== undefined) this.panes.delete(pane)
  }

  private uuidgen(): ProcessRunResult {
    const failed = this.init.fails?.uuidgen
    if (failed === 'rejects') throw new Error('process.run: uuidgen ran past its timeout')
    if (failed !== undefined) return result(1, '', failed.message === undefined ? '' : `${failed.message}\n`)
    return result(0, `${UUID}\n`)
  }

  // ---------- hc ----------

  private hcError(kind: string, message = `${kind} (faked)`): ProcessRunResult {
    return result(kind === 'not_found' ? NOT_FOUND : 1, '', JSON.stringify({ error: { kind, message, hint: '' } }))
  }

  private info(address: string, t: Terminal): unknown {
    return {
      address,
      argv: t.argv ?? [],
      cols: t.cols,
      exit_code: t.state === 'finished' ? (t.exitCode ?? 0) : null,
      foreground: t.state === 'live' ? { argv: t.foreground ?? t.argv ?? [], cwd: '/repo', name: 'x', pid: 1 } : undefined,
      labels: t.labels,
      state: t.state,
      status: t.status === undefined ? null : { app: 'claude-code', state: t.status },
    }
  }

  private hc(args: string[]): ProcessRunResult {
    const [verb, target, ...rest] = args
    const failed = this.failure(`hc ${verb}`, target)
    if (failed === 'rejects') throw new Error(`process.run: hc ${verb} ran past its timeout`)
    if (failed !== undefined) return this.hcError(failed.kind ?? 'server', failed.message)
    if (verb === 'ls') return this.ls(args.slice(1))
    const t = this.terminals.get(target ?? '')
    if (t === undefined) return this.hcError('not_found', `no terminal ${target}`)
    switch (verb) {
      case 'get':
        return this.getOf(target ?? '', t)
      case 'label':
        for (const pair of rest) {
          const at = pair.indexOf('=')
          t.labels[pair.slice(0, at)] = pair.slice(at + 1)
        }
        return result(0, JSON.stringify({ address: target, labels: t.labels }))
      case 'keys':
        if (t.state !== 'live') return this.hcError('finished')
        if (rest.includes('esc') && t.status === 'working') t.status = 'idle'
        // `/exit` typed and entered ends Claude.
        if (rest.join(' ') === '/ e x i t enter') {
          t.liveLeft = this.init.liveChecksAfterExit ?? 0
          if (t.liveLeft === 0) this.end(target ?? '')
        }
        return result(0, JSON.stringify({ status: t.status ?? null, turn: 0 }))
      case 'send':
        if (t.state !== 'live') return this.hcError('finished')
        return result(0, JSON.stringify({ sent: true }))
      case 'wait':
        return result(0, JSON.stringify({ terminal: target, ended: true, reason: 'status', status: t.status ?? null, exit_code: t.exitCode ?? null }))
      default:
        return this.hcError('usage', `unknown command ${verb}`)
    }
  }

  private getOf(address: string, t: Terminal): ProcessRunResult {
    const answer = result(0, JSON.stringify(this.info(address, t)))
    if (t.liveLeft !== undefined && t.state === 'live') {
      if (t.liveLeft <= 0) {
        this.end(address)
        return result(0, JSON.stringify(this.info(address, t)))
      }
      t.liveLeft -= 1
    }
    return answer
  }

  private ls(args: string[]): ProcessRunResult {
    const wanted: [string, string][] = []
    for (let at = 0; at < args.length; at++) {
      if (args[at] !== '--label') continue
      const pair = args[at + 1] ?? ''
      const split = pair.indexOf('=')
      wanted.push([pair.slice(0, split), pair.slice(split + 1)])
    }
    const terminals = [...this.terminals]
      .filter(([, t]) => t.state === 'live' && wanted.every(([k, v]) => t.labels[k] === v))
      .map(([address, t]) => ({ address, agent: 'claude-code', cwd: '/repo', state: t.state, status: t.status ?? null }))
    return result(0, JSON.stringify({ hidden_finished: 0, machines: [], terminals }))
  }

  // ---------- herdr-app ----------

  private appError(message: string): ProcessRunResult {
    return result(1, JSON.stringify({ error: message }))
  }

  private app(args: string[]): ProcessRunResult {
    if (args[0] === 'status') {
      const failed = this.failure('app status', undefined)
      if (failed === 'rejects') throw new Error('process.run: herdr-app status ran past its timeout')
      if (failed !== undefined) return this.appError(failed.message ?? 'no window (faked)')
      return result(0, JSON.stringify({ focused_pane: this.focused ?? null, errors: [] }))
    }
    if (args[0] === 'ls') {
      const failed = this.failure('app ls', undefined)
      if (failed === 'rejects') throw new Error('process.run: herdr-app ls ran past its timeout')
      if (failed !== undefined) return this.appError(failed.message ?? 'no window (faked)')
      const terminals = [...this.panes].map(([pane, terminal]) => ({ terminal, pane, status: 'idle', app: 'claude-code', name: null }))
      return result(0, JSON.stringify({ spaces: [{ id: 'sp1', name: 'repo', tabs: [{ id: 'tb1', name: '1', terminals }] }] }))
    }
    const command = args[1] ?? ''
    const given = JSON.parse(args[2] ?? '{}') as Record<string, unknown>
    const target = typeof given.pane === 'string' ? given.pane : typeof given.terminal === 'string' ? given.terminal : undefined
    const failed = this.failure(`app ${command}`, target)
    if (failed === 'rejects') throw new Error(`process.run: herdr-app ${command} ran past its timeout`)
    if (failed !== undefined) return this.appError(failed.message ?? `${command} failed (faked)`)
    switch (command) {
      case 'pane.split':
        return this.split(given)
      case 'pane.close': {
        const shown = this.panes.get(target ?? '')
        if (shown === undefined) return this.appError(`no pane ${target}`)
        this.end(shown)
        return result(0, JSON.stringify({ ok: true }))
      }
      case 'pane.resize': {
        const shown = this.panes.get(target ?? '')
        if (shown === undefined) return this.appError(`no pane ${target}`)
        // Right narrows the pane (its left border moves right); left widens it.
        const moved = Math.round(Number(given.px) / PX_PER_COL) * (given.direction === 'left' ? -1 : 1)
        const right = this.terminals.get(shown)
        const ids = [...this.panes.keys()]
        const left = this.terminals.get(this.panes.get(ids[ids.indexOf(target ?? '') - 1] ?? '') ?? '')
        if (right !== undefined) right.cols -= moved
        if (left !== undefined) left.cols += moved
        return result(0, JSON.stringify({ ok: true }))
      }
      case 'agent.focus': {
        if (this.terminals.get(target ?? '')?.state !== 'live') return this.appError(`no agent ${target}`)
        this.focused = this.paneOf(target ?? '') ?? this.focused
        return result(0, JSON.stringify({ ok: true }))
      }
      case 'pane.focus':
        if (!this.panes.has(target ?? '')) return this.appError(`no pane ${target}`)
        this.focused = target
        return result(0, JSON.stringify({ ok: true }))
      default:
        return this.appError(`unknown command ${command}`)
    }
  }

  private split(given: Record<string, unknown>): ProcessRunResult {
    const from = typeof given.pane === 'string' ? given.pane : ''
    const shown = this.panes.get(from)
    if (shown === undefined) return this.appError(`no pane ${from}`)
    const argv = Array.isArray(given.argv) ? (given.argv as string[]) : []
    this.made += 1
    const pane = `p${this.made}`
    const address = `t${this.made}`
    const parent = this.terminals.get(shown)
    const half = Math.floor((parent?.cols ?? 200) / 2)
    if (parent !== undefined) parent.cols -= half
    const isClaude = argv.includes('claude')
    const outcome = isClaude ? (this.starts.shift() ?? 'idle') : undefined
    const t = this.terminal({ argv, cols: half, status: outcome === 'exits' ? undefined : outcome })
    this.terminals.set(address, t)
    // The new pane goes right after the one it split from.
    const entries = [...this.panes]
    entries.splice(entries.findIndex(([id]) => id === from) + 1, 0, [pane, address])
    this.panes.clear()
    for (const [id, a] of entries) this.panes.set(id, a)
    // herdr-app focuses the new pane.
    this.focused = pane
    if (outcome === 'exits') {
      t.exitCode = 1
      this.end(address)
    }
    return result(0, JSON.stringify(this.init.splitResult ?? { pane, terminal: address }))
  }
}
