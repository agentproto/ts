import type { ProcessSpawner, SpawnRequest, SupervisedProcess } from "../../../remote-providers/process-supervisor.js"
import type { Clock } from "../address.js"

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
  kill(signal?: NodeJS.Signals): void {
    this.killed = true
    this.cbs.forEach(cb => cb(null, signal ?? "SIGTERM"))
  }
  onExit(cb: (c: number | null, s: NodeJS.Signals | null) => void): void {
    this.cbs.push(cb)
  }
}

export function fakeSpawner(): { spawner: ProcessSpawner; procs: FakeProc[]; requests: SpawnRequest[] } {
  const procs: FakeProc[] = []
  const requests: SpawnRequest[] = []
  return {
    procs,
    requests,
    spawner: req => {
      requests.push(req)
      const p = new FakeProc()
      procs.push(p)
      return p
    },
  }
}
