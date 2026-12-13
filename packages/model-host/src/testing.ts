/**
 * Test doubles: a virtual clock and a fake driver with scripted failures,
 * calibrated on what was measured on a real managed-container platform.
 * Everything runs in virtual time: a 57-minute host wait takes microseconds.
 */
import { ModelHostError } from "./errors"
import type { Clock } from "./ensure-ready"
import type { ResourceRef } from "./core"
import type { CallRequest, CallResponse, DeploymentState, MachineOffer, PublishVariant, ServeDriver, VerifyResult } from "./service"
import type { DeploymentPhase } from "./lease"
import type { Target } from "./target"

export class FakeClock implements Clock {
  constructor(private ms = Date.UTC(2026, 11, 10, 0, 0, 0)) {}
  nowMs(): number {
    return this.ms
  }
  async sleep(ms: number): Promise<void> {
    this.ms += ms
  }
  advance(ms: number): void {
    this.ms += ms
  }
}

/** Numbers measured on the managed platform (see DEFAULT_LEASE_STRATEGY.measured). */
export const MEASURED = {
  hostQueueL40sSeconds: 57 * 60 + 41,
  hostQueueH100Seconds: 78 * 60,
  interruptedDuringStartSeconds: 228,
  metricGraceSeconds: 254,
  dataSyncSeconds: 80,
  coldStartAfterHostSeconds: 252,
  wake503RetryAfterSeconds: 30,
} as const

export type FakeBehavior =
  | { kind: "ok"; initSeconds?: number; queueSeconds?: number; startSeconds?: number }
  /** `402 quota exceeded` as soon as a wake is attempted. */
  | { kind: "quota_exceeded" }
  /** Provider unreachable. */
  | { kind: "network_down" }
  /** The target refuses: not qualified for what was asked. */
  | { kind: "unqualified" }
  /** The first `ignored` wake pings answer 503 + Retry-After and wake nothing (measured). Then like `ok`. */
  | { kind: "ignore_pings"; ignored: number; queueSeconds?: number; initSeconds?: number; startSeconds?: number }
  /** Sets the platform interruption delay (default 228 s) on top of `ok`. */
  | { kind: "ok_interruptible"; interruptAfterSeconds: number; queueSeconds?: number; initSeconds?: number; startSeconds?: number }

interface Rec {
  phase: DeploymentPhase
  phaseStart: number
  phaseEnd?: number
  minReplicas: number
  lastActivity: number
  metricAlive: boolean
  metricDroppedAt?: number
  interruptedFlag: boolean
  runningMs: number
  lastAccrual: number
  pingsSeen: number
  wakes: number
  stops: number
  cancels: number
}

export class FakeDriver implements ServeDriver {
  readonly provider: string
  private readonly recs = new Map<string, Rec>()
  readonly log: string[] = []
  readonly scaleCalls: { targetId: string; n: number }[] = []
  private readonly published = new Map<string, Set<string>>()

  constructor(
    private readonly clock: Clock,
    private readonly behaviors: Record<string, FakeBehavior>,
    provider = "fake",
  ) {
    this.provider = provider
  }

  private behavior(t: Target): FakeBehavior {
    return this.behaviors[t.id] ?? { kind: "ok" }
  }

  private rec(t: Target): Rec {
    let r = this.recs.get(t.id)
    if (!r) {
      const now = this.clock.nowMs()
      r = {
        phase: "standby",
        phaseStart: now,
        minReplicas: 0,
        lastActivity: now,
        metricAlive: false,
        interruptedFlag: false,
        runningMs: 0,
        lastAccrual: now,
        pingsSeen: 0,
        wakes: 0,
        stops: 0,
        cancels: 0,
      }
      this.recs.set(t.id, r)
    }
    return r
  }

  private timings(b: FakeBehavior): { init: number; queue: number; start: number; interrupt: number } {
    const base = { init: MEASURED.dataSyncSeconds, queue: 0, start: MEASURED.coldStartAfterHostSeconds, interrupt: MEASURED.interruptedDuringStartSeconds }
    if (b.kind === "ok" || b.kind === "ignore_pings" || b.kind === "ok_interruptible") {
      return {
        init: b.initSeconds ?? base.init,
        queue: b.queueSeconds ?? base.queue,
        start: b.startSeconds ?? base.start,
        interrupt: b.kind === "ok_interruptible" ? b.interruptAfterSeconds : base.interrupt,
      }
    }
    return base
  }

  private isRunning(p: DeploymentPhase): boolean {
    return p === "starting" || p === "ready"
  }

  /** Brings the record up to `clock.now`, processing phase ends and platform interruptions in time order. */
  private tick(t: Target): Rec {
    const r = this.rec(t)
    const tm = this.timings(this.behavior(t))
    const now = this.clock.nowMs()
    for (;;) {
      const held = r.minReplicas >= 1 || r.metricAlive
      const active = r.phase === "queued" || r.phase === "initializing" || r.phase === "starting" || r.phase === "ready"
      let interruptAt: number | undefined
      if (active && !held) {
        interruptAt = r.lastActivity + tm.interrupt * 1000
        if (r.metricDroppedAt !== undefined) interruptAt = Math.max(interruptAt, r.metricDroppedAt + MEASURED.metricGraceSeconds * 1000)
      }
      const candidates = [r.phaseEnd, interruptAt].filter((x): x is number => x !== undefined && x <= now)
      if (candidates.length === 0) break
      const at = Math.min(...candidates)
      this.accrue(r, at)
      if (interruptAt !== undefined && at === interruptAt && (r.phaseEnd === undefined || interruptAt <= r.phaseEnd)) {
        r.phase = "standby"
        r.phaseStart = at
        r.phaseEnd = undefined
        r.interruptedFlag = true
        this.log.push(`${t.id}: interrupted by platform`)
        continue
      }
      this.nextPhase(r, tm, at)
    }
    this.accrue(r, now)
    return r
  }

  private nextPhase(r: Rec, tm: { init: number; queue: number; start: number }, at: number): void {
    const set = (p: DeploymentPhase, secs?: number) => {
      r.phase = p
      r.phaseStart = at
      r.phaseEnd = secs === undefined ? undefined : at + secs * 1000
    }
    if (r.phase === "initializing") tm.queue > 0 ? set("queued", tm.queue) : set("starting", tm.start)
    else if (r.phase === "queued") set("starting", tm.start)
    else if (r.phase === "starting") set("ready")
  }

  private accrue(r: Rec, upTo: number): void {
    if (this.isRunning(r.phase)) r.runningMs += Math.max(0, upTo - r.lastAccrual)
    r.lastAccrual = Math.max(r.lastAccrual, upTo)
  }

  // ── ServeDriver ──────────────────────────────────────────────────────────

  async state(t: Target): Promise<DeploymentState> {
    const b = this.behavior(t)
    if (b.kind === "network_down") throw new ModelHostError("network_error", { targetId: t.id })
    const r = this.tick(t)
    const out: DeploymentState = { phase: r.phase, minReplicas: r.minReplicas }
    if (r.interruptedFlag) {
      out.interrupted = true
      r.interruptedFlag = false
    }
    if (r.phase === "queued") out.hostQueue = { rank: 1, total: 1 }
    return out
  }

  async wakePing(t: Target, _ctx: { requestId: string }): Promise<void> {
    const b = this.behavior(t)
    if (b.kind === "network_down") throw new ModelHostError("network_error", { targetId: t.id })
    if (b.kind === "unqualified") throw new ModelHostError("unqualified_target", { targetId: t.id })
    if (b.kind === "quota_exceeded") throw new ModelHostError("quota_exceeded", { targetId: t.id, detail: "402: quota exceeded, please contact us" })
    const r = this.tick(t)
    r.pingsSeen++
    if (b.kind === "ignore_pings" && r.pingsSeen <= b.ignored) {
      throw new ModelHostError("wake_in_progress", { targetId: t.id, retryAfterSeconds: MEASURED.wake503RetryAfterSeconds })
    }
    r.lastActivity = this.clock.nowMs()
    if (r.phase === "standby" || r.phase === "stopped" || r.phase === "absent") {
      const tm = this.timings(b)
      r.wakes++
      r.phase = "initializing"
      r.phaseStart = this.clock.nowMs()
      r.phaseEnd = r.phaseStart + tm.init * 1000
      this.log.push(`${t.id}: wake accepted`)
    }
  }

  async scale(t: Target, n: number): Promise<void> {
    if (!Number.isInteger(n) || n < 0) throw new RangeError("replica count must be a non-negative integer")
    const max = t.limits?.maxReplicas
    if (max !== undefined && n > max) throw new ModelHostError("quota_exceeded", { targetId: t.id, detail: `scale ${n} exceeds maxReplicas ${max}` })
    const r = this.tick(t)
    r.minReplicas = n
    r.lastActivity = this.clock.nowMs()
    this.scaleCalls.push({ targetId: t.id, n })
  }

  async setMinReplicas(t: Target, n: number): Promise<void> {
    await this.scale(t, n)
  }

  async publish(t: Target, v: PublishVariant): Promise<ResourceRef> {
    if (this.behavior(t).kind === "network_down") throw new ModelHostError("network_error", { targetId: t.id })
    if (t.acceptedFormats && !t.acceptedFormats.includes(v.format)) {
      throw new ModelHostError("unqualified_target", { targetId: t.id, detail: `format ${v.format} not accepted` })
    }
    const id = v.name ?? `${v.model.fingerprint}:${v.format}`
    const ref: ResourceRef = { provider: this.provider, kind: v.format === "adapter" ? "adapter" : "model", id, reserve: t.reserve }
    const set = this.published.get(t.id) ?? new Set<string>()
    set.add(id)
    this.published.set(t.id, set)
    this.log.push(`${t.id}: published ${id}`)
    return ref
  }

  async unpublish(t: Target, ref: ResourceRef): Promise<void> {
    this.published.get(t.id)?.delete(ref.id)
    this.log.push(`${t.id}: unpublished ${ref.id}`)
  }

  async verify(t: Target, v: PublishVariant): Promise<VerifyResult> {
    const id = v.name ?? `${v.model.fingerprint}:${v.format}`
    const ok = this.published.get(t.id)?.has(id) ?? false
    return ok ? { ok } : { ok, detail: `${id} not published` }
  }

  async setLeaseMetric(t: Target, alive: boolean): Promise<void> {
    const r = this.tick(t)
    if (r.metricAlive && !alive) r.metricDroppedAt = this.clock.nowMs()
    r.metricAlive = alive
  }

  async stop(t: Target): Promise<void> {
    const r = this.tick(t)
    r.phase = "stopped"
    r.phaseEnd = undefined
    r.minReplicas = 0
    r.stops++
    this.log.push(`${t.id}: stopped`)
  }

  /** Offers returned by `listOffers`; tests set it. */
  offers: MachineOffer[] = []

  async listOffers(): Promise<MachineOffer[]> {
    return this.offers.map(o => ({ ...o, price: { ...o.price }, ...(o.quota ? { quota: { ...o.quota } } : {}) }))
  }

  async remove(t: Target): Promise<void> {
    const r = this.tick(t)
    r.phase = "absent"
    r.phaseEnd = undefined
    r.minReplicas = 0
    this.published.delete(t.id)
    this.log.push(`${t.id}: removed`)
  }

  async cancelPending(t: Target): Promise<void> {
    const r = this.tick(t)
    if (r.phase === "queued" || r.phase === "initializing" || r.phase === "starting") {
      r.cancels++
      r.phase = "standby"
      r.phaseEnd = undefined
      r.minReplicas = 0
    }
    this.log.push(`${t.id}: pending cancelled`)
  }

  async invoke(t: Target, _req: CallRequest): Promise<CallResponse> {
    const b = this.behavior(t)
    if (b.kind === "network_down") throw new ModelHostError("network_error", { targetId: t.id })
    const r = this.tick(t)
    if (r.phase !== "ready") {
      throw new ModelHostError("wake_in_progress", { targetId: t.id, retryAfterSeconds: MEASURED.wake503RetryAfterSeconds })
    }
    r.lastActivity = this.clock.nowMs()
    return { status: 200, headers: {}, body: { ok: true, target: t.id } }
  }

  // ── Inspection for tests ─────────────────────────────────────────────────

  /** Seconds the target spent in a billed (host acquired) phase. */
  runningSeconds(t: Target): number {
    return Math.round(this.tick(t).runningMs / 1000)
  }
  stats(t: Target): { wakes: number; stops: number; cancels: number; pings: number; phase: DeploymentPhase } {
    const r = this.tick(t)
    return { wakes: r.wakes, stops: r.stops, cancels: r.cancels, pings: r.pingsSeen, phase: r.phase }
  }
}
