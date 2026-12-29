import type { ProcessSpawner, SpawnRequest, SupervisedProcess } from "../../../remote-providers/process-supervisor.js"
import type { FetchLike } from "../../../remote-providers/cloudflare-api.js"
import type { Clock } from "../address.js"
import type { FakeProvisioner } from "./fake-provisioner.js"

/** A clock the test moves by hand. `jump` moves time without running anything (a paused machine). */
export class ManualClock implements Clock {
  t = 5_000_000
  private timers: Array<{ id: number; at: number; fn: () => void; every?: number }> = []
  private n = 0
  now = (): number => this.t
  after(ms: number, fn: () => void): () => void {
    const id = ++this.n
    this.timers.push({ id, at: this.t + ms, fn })
    return () => void (this.timers = this.timers.filter(x => x.id !== id))
  }
  every(ms: number, fn: () => void): () => void {
    const id = ++this.n
    this.timers.push({ id, at: this.t + ms, fn, every: ms })
    return () => void (this.timers = this.timers.filter(x => x.id !== id))
  }
  /** Moves time forward, running what falls due in order. */
  async run(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      const due = this.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.t = Math.max(this.t, due.at)
      if (due.every) due.at = this.t + due.every
      else this.timers = this.timers.filter(x => x.id !== due.id)
      due.fn()
      await flush()
    }
    this.t = end
    await flush()
  }
  /** Time passes while nothing runs (the machine was suspended), then the due timers run once. */
  async jump(ms: number): Promise<void> {
    this.t += ms
    const due = this.timers.filter(x => x.at <= this.t)
    for (const d of due) {
      if (d.every) d.at = this.t + d.every
      else this.timers = this.timers.filter(x => x.id !== d.id)
    }
    // heartbeat first (it is what notices the gap), then anything else due
    due.sort((a, b) => (a.every ? 0 : 1) - (b.every ? 0 : 1)).forEach(d => d.fn())
    await flush()
  }
}

export async function flush(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r))
}

export class FakeProc implements SupervisedProcess {
  readonly pid = 987_654_243
  killed = false
  private cbs: Array<(c: number | null, s: NodeJS.Signals | null) => void> = []
  /** `stubborn`: takes the signals and never exits. */
  constructor(private readonly stubborn = false) {}
  kill(signal?: NodeJS.Signals): void {
    this.killed = true
    if (this.stubborn) return
    this.cbs.forEach(cb => cb(null, signal ?? "SIGTERM"))
  }
  onExit(cb: (c: number | null, s: NodeJS.Signals | null) => void): void {
    this.cbs.push(cb)
  }
}

export function fakeSpawner(o: { stubborn?: boolean; onSpawn?: () => void } = {}): { spawner: ProcessSpawner; procs: FakeProc[]; requests: SpawnRequest[] } {
  const procs: FakeProc[] = []
  const requests: SpawnRequest[] = []
  return {
    procs,
    requests,
    spawner: req => {
      requests.push(req)
      o.onSpawn?.()
      const p = new FakeProc(o.stubborn)
      procs.push(p)
      return p
    },
  }
}

/** What a call asks of the service: an authorization, a reservation, its deletion, the end of the authorization. */
export type CallKind = "POST" | "PUT" | "DELETE" | "REVOKE"

export interface WireCall {
  readonly kind: CallKind
  /** The bearer. Empty for a POST. */
  readonly token: string
  readonly bornAborted: boolean
  /** The caller has its answer (or its failure). */
  settled: boolean
  /** Lets a held call reach the service. */
  land: () => void
}

/**
 * The network between the door and the stand-in service. A kind in `hold` waits for {@link land}; one in `fail` gets a
 * network error. `onAbort` is what an aborted held call does:
 * - "drop": the caller fails and the service never sees the call (the usual case);
 * - "ignore": the call does not listen to its signal, the caller keeps waiting;
 * - "deliver": the caller fails, and the service still gets the call when it lands.
 */
export class Wire {
  readonly sent: WireCall[] = []
  readonly hold = new Set<CallKind>()
  readonly fail = new Set<CallKind>()
  onAbort: "drop" | "ignore" | "deliver" = "drop"
  onSend: ((c: WireCall) => void) | undefined
  constructor(private readonly prov: FakeProvisioner) {}

  fetch: FetchLike = async (url, init) => {
    const signal = init?.signal
    const revoke = url.endsWith("/v1/authorizations/current")
    const call: WireCall = {
      kind: revoke ? "REVOKE" : ((init?.method ?? "GET") as CallKind),
      token: init?.headers?.authorization?.replace("Bearer ", "") ?? "",
      bornAborted: signal?.aborted === true,
      settled: false,
      land: () => {},
    }
    this.sent.push(call)
    this.onSend?.(call)
    try {
      signal?.throwIfAborted()
      if (this.hold.has(call.kind)) {
        await new Promise<void>((resolve, reject) => {
          let gone = false
          call.land = () => {
            if (!gone) resolve()
            else if (this.onAbort === "deliver") void this.prov.fetch(url, init)
            call.land = () => {}
          }
          if (this.onAbort !== "ignore") {
            signal?.addEventListener("abort", () => {
              gone = true
              reject(signal.reason)
            })
          }
        })
      }
      if (this.fail.has(call.kind)) throw new TypeError("fetch failed")
      return await this.prov.fetch(url, init)
    } finally {
      call.settled = true
    }
  }

  /** Lets the calls of this kind that are waiting now reach the service. */
  land(kind: CallKind): void {
    for (const c of this.sent) if (c.kind === kind) c.land()
  }

  count(kind: CallKind): number {
    return this.sent.filter(c => c.kind === kind).length
  }

  /** The calls in the order they were sent, with a letter per authorization: `PUT:A DELETE:A REVOKE:A PUT:B`. */
  order(from = 0): string {
    const letters = new Map<string, string>()
    return this.sent
      .map(c => {
        if (!c.token) return c.kind
        if (!letters.has(c.token)) letters.set(c.token, String.fromCharCode(65 + letters.size))
        return `${c.kind}:${letters.get(c.token)}`
      })
      .slice(from)
      .join(" ")
  }
}

/** Whether a promise is over once everything that can run without the clock has run. */
export async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false
  p.then(
    () => (done = true),
    () => (done = true),
  )
  await flush()
  return done
}
