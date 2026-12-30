/**
 * Ownership of the daemon's push entry (AIP-73, tunnels; AIP-60, feeds).
 *
 * One public address must reach ONE daemon. When a hostname is served by two
 * connectors the edge balances between them, and about every other webhook
 * delivery lands on the wrong service. Two proofs, one verdict:
 *
 *  - `connectors()` (a tunnel provider with an API, e.g. Cloudflare): more than
 *    one connector is a CERTAIN conflict.
 *  - the in-band probe, for every other provider: `GET
 *    /.well-known/agentproto/ingress-probe?nonce=…` answers HMAC(probeKey,
 *    instance + nonce) on a fresh connection; a reply that is not ours means
 *    another daemon is behind the address. Probabilistic by nature (a connector
 *    the edge never picks for our probes stays invisible), which is why the
 *    burst at start is larger (8) than the steady rate (3 per minute).
 *
 * The probe key is dedicated to the probe — never a webhook secret — and the
 * endpoint is rate limited (per client and globally) and reveals only the
 * signature.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { agentprotoHome } from "./agentproto-home.js"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type { IngressState, IngressStatus, IngressView, OriginLiveness } from "@agentproto/sentinel"
import type { TunnelConnector } from "./remote-providers/types.js"

export const INGRESS_PROBE_PATH = "/.well-known/agentproto/ingress-probe"

/** Probes sent when an address is first checked, or after a conflict. */
export const PROBE_BURST = 8
/** Steady-state probe cadence once the address is proven. */
export const PROBES_PER_MINUTE = 3

// ── Identity ───────────────────────────────────────────────────────────────

export interface IngressIdentity {
  /** Survives restarts: it is the owner recorded on the hooks this daemon holds. */
  instanceId: string
  /** Dedicated to the probe. Never leaves the machine. */
  probeKey: string
}

const identityPath = (): string => join(agentprotoHome(), "ingress-identity.json")

/** Load (or create, mode 0600) this daemon's ingress identity. */
export function loadIngressIdentity(path: string = identityPath()): IngressIdentity {
  if (existsSync(path)) {
    try {
      const v = JSON.parse(readFileSync(path, "utf8")) as Partial<IngressIdentity>
      if (typeof v.instanceId === "string" && typeof v.probeKey === "string" && v.instanceId && v.probeKey) {
        return { instanceId: v.instanceId, probeKey: v.probeKey }
      }
    } catch {
      // unreadable: regenerate below
    }
  }
  const fresh: IngressIdentity = { instanceId: `ing_${randomBytes(8).toString("hex")}`, probeKey: randomBytes(32).toString("hex") }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(fresh) + "\n", { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  return fresh
}

const sign = (id: IngressIdentity, nonce: string): string =>
  createHmac("sha256", id.probeKey).update(`${id.instanceId}.${nonce}`).digest("hex")

// ── Probe endpoint ─────────────────────────────────────────────────────────

export interface ProbeResponse {
  status: 200 | 400 | 429
  body: Record<string, unknown>
  /** Seconds, set on 429. */
  retryAfter?: number
}

export interface ProbeLimits {
  /** Requests per client per minute. */
  perClientPerMinute: number
  /** Requests per minute across all clients. */
  globalPerMinute: number
}

/**
 * Our own probing is 8 at start and 3 a minute: well inside both. The endpoint
 * is unauthenticated by design (it must answer through the public address) and
 * limited per client and globally. A client behind the shared address can thus
 * keep the global budget spent and delay a burst, which only leaves an address
 * that is not proven yet unproven (a proven address stays proven on lost
 * probes): the cost of the limit is a late proof, never a wrong one.
 */
export const DEFAULT_PROBE_LIMITS: ProbeLimits = { perClientPerMinute: 20, globalPerMinute: 60 }

const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/

export const WEBHOOK_PROCESS_CHALLENGE_HEADER = "x-agentproto-webhook-process-challenge"

export interface ProbeResponder {
  handle(client: string, nonce: string | null): ProbeResponse
  confirmProcess(url: string, request?: typeof fetch): Promise<boolean>
  acceptProcessChallenge(nonce: string): void
}

/** Handle only the reserved process-challenge header, before any webhook processing. */
export function handleWebhookProcessChallenge(req: IncomingMessage, res: ServerResponse, probe?: ProbeResponder): boolean {
  const challenge = req.headers[WEBHOOK_PROCESS_CHALLENGE_HEADER]
  if (challenge === undefined) return false
  if (typeof challenge === "string") probe?.acceptProcessChallenge(challenge)
  res.writeHead(404, { "cache-control": "no-store" })
  res.end()
  return true
}

export function createProbeResponder(opts: { identity: IngressIdentity; limits?: ProbeLimits; now?: () => number }): ProbeResponder {
  const limits = opts.limits ?? DEFAULT_PROBE_LIMITS
  const now = opts.now ?? Date.now
  const perClient = new Map<string, number[]>()
  let global: number[] = []
  const WINDOW = 60_000

  const pending = new Map<string, boolean>()
  return {
    async confirmProcess(url, request = fetch) {
      const nonce = `webhook-${randomBytes(32).toString("hex")}`
      pending.set(nonce, false)
      try {
        await request(url, {
          method: "POST", headers: { [WEBHOOK_PROCESS_CHALLENGE_HEADER]: nonce },
          redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
        })
        return pending.get(nonce) === true
      } catch {
        return false
      } finally {
        pending.delete(nonce)
      }
    },
    acceptProcessChallenge(nonce) {
      if (pending.get(nonce) === false) pending.set(nonce, true)
    },
    handle(client, nonce) {
      const t = now()
      global = global.filter(x => t - x < WINDOW)
      const mine = (perClient.get(client) ?? []).filter(x => t - x < WINDOW)
      if (perClient.size > 1024) for (const [k, v] of perClient) if (v.every(x => t - x >= WINDOW)) perClient.delete(k)
      if (mine.length >= limits.perClientPerMinute || global.length >= limits.globalPerMinute) {
        const oldest = mine.length >= limits.perClientPerMinute ? mine[0]! : global[0]!
        perClient.set(client, mine)
        return { status: 429, body: { error: "rate_limited" }, retryAfter: Math.max(1, Math.ceil((oldest + WINDOW - t) / 1000)) }
      }
      mine.push(t)
      global.push(t)
      perClient.set(client, mine)
      if (nonce === null || !NONCE_RE.test(nonce)) return { status: 400, body: { error: "nonce_required" } }
      return { status: 200, body: { sig: sign(opts.identity, nonce) } }
    },
  }
}

// ── Guard ──────────────────────────────────────────────────────────────────

export interface ProbeReply {
  status: number
  body: string
}

export interface IngressGuardOptions {
  identity: IngressIdentity
  /** The designated address now: its origin, or why there is none (ambiguity). */
  designated: () => { origin?: string; reason?: string }
  /** One GET on a FRESH connection. Rejects on transport failure. */
  probe: (url: string) => Promise<ProbeReply>
  /** Connectors the tunnel provider's edge has for the designated address;
   *  `undefined` = this provider cannot tell. */
  connectors?: () => Promise<readonly TunnelConnector[] | undefined>
  nonce?: () => string
  /** Probes of a burst. Default {@link PROBE_BURST}. */
  burst?: number
  /** `connectors()` is a provider API call (rate limited, billed to the
   *  operator's token): it runs for a new address and otherwise at most this
   *  often, whatever the state. Default 5 minutes. */
  connectorsEveryMs?: number
  /** Called when the verdict (state or origin) changes. */
  onChange?: (status: IngressStatus) => void
  now?: () => number
  log?: (line: string) => void
}

export interface IngressGuardCounters {
  self: number
  foreign: number
  failed: number
}

export interface IngressGuard extends IngressView {
  /** Re-read the designated address and prove it: a full burst when the address
   *  changed or is not proven, a single probe otherwise. Never throws. */
  refresh(): Promise<IngressStatus>
  /** Steady-state check (the timer calls it about every 20 s, i.e. 3 a minute):
   *  same as `refresh`. */
  tick(): Promise<IngressStatus>
  /** Last counters of probes by outcome (diagnostics, tests). */
  counters(): IngressGuardCounters
  start(intervalMs?: number): void
  stop(): void
}

type Outcome = "self" | "foreign" | "failed"

export function createIngressGuard(opts: IngressGuardOptions): IngressGuard {
  const burst = opts.burst ?? PROBE_BURST
  const connectorsEveryMs = opts.connectorsEveryMs ?? 300_000
  const now = opts.now ?? Date.now
  let connectorsAt: number | undefined
  let connectorsFor: string | undefined
  let connectorsConflict: string | undefined
  const nonce = opts.nonce ?? (() => randomBytes(12).toString("base64url"))
  const log = opts.log ?? (() => {})
  let current: IngressStatus = { state: "unready", reason: "no public address designated yet" }
  const totals: IngressGuardCounters = { self: 0, foreign: 0, failed: 0 }
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<IngressStatus> | undefined

  const set = (next: IngressStatus): IngressStatus => {
    const changed = next.state !== current.state || next.origin !== current.origin
    current = next
    if (changed) {
      try {
        opts.onChange?.(next)
      } catch (err) {
        log(`[ingress] onChange failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return current
  }

  async function probeOnce(origin: string): Promise<Outcome> {
    const n = nonce()
    try {
      const reply = await opts.probe(`${origin}${INGRESS_PROBE_PATH}?nonce=${encodeURIComponent(n)}`)
      if (reply.status === 429) return "failed"
      if (reply.status !== 200) return "failed"
      const sig = (JSON.parse(reply.body) as { sig?: unknown }).sig
      if (typeof sig !== "string") return "foreign"
      const want = Buffer.from(sign(opts.identity, n))
      const got = Buffer.from(sig)
      return got.length === want.length && timingSafeEqual(got, want) ? "self" : "foreign"
    } catch {
      return "failed"
    }
  }

  async function verify(count: number): Promise<IngressStatus> {
    const d = opts.designated()
    if (!d.origin) return set({ state: "unready", reason: d.reason ?? "no public address designated" })
    const origin = d.origin

    // Certain proof first: the provider's own view of the edge. The probes
    // carry the bursts; this provider API call is re-asked for a new address
    // and otherwise at most every `connectorsEveryMs`, proven or not. Between
    // two asks a conflict it found stays standing (probes cannot clear it).
    if (opts.connectors) {
      const due = connectorsFor !== origin || connectorsAt === undefined || now() - connectorsAt >= connectorsEveryMs
      if (due) {
        connectorsFor = origin
        connectorsAt = now()
        try {
          const list = await opts.connectors()
          // Only a successful answer settles the question: a failed ask (rate
          // limit, 5xx) keeps the standing conflict, the conservative reading.
          connectorsConflict = undefined
          if (list && list.length > 1) {
            connectorsConflict = `${list.length} connectors are registered on ${origin} (${list.map(c => c.originIp ?? c.id).join(", ")}): the edge splits its traffic between them`
          }
        } catch (err) {
          log(`[ingress] connectors() failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (connectorsConflict) return set({ state: "conflict", origin, reason: connectorsConflict })
    }

    const outcomes: Outcome[] = []
    for (let i = 0; i < count; i++) outcomes.push(await probeOnce(origin))
    for (const o of outcomes) totals[o]++
    const foreign = outcomes.filter(o => o === "foreign").length
    const self = outcomes.filter(o => o === "self").length
    if (foreign > 0) {
      return set({
        state: "conflict",
        origin,
        reason: `${foreign} of ${outcomes.length} probes on ${origin} were answered by another daemon: the address is shared`,
      })
    }
    if (self === outcomes.length && outcomes.length > 0) {
      return set({ state: "proven", origin })
    }
    if (current.state === "proven" && current.origin === origin) return current // one lost probe does not unprove
    return set({ state: "unproven", origin, reason: `the probes of ${origin} did not come back (${outcomes.length - self} of ${outcomes.length} failed)` })
  }

  const serialized = (fn: () => Promise<IngressStatus>): Promise<IngressStatus> => {
    const run = (running ?? Promise.resolve(current)).catch(() => current).then(fn)
    running = run
    void run.finally(() => {
      if (running === run) running = undefined
    })
    return run
  }

  const refresh = (): Promise<IngressStatus> =>
    serialized(async () => {
      const d = opts.designated()
      if (d.origin !== current.origin) {
        // A new address starts from scratch: nothing is proven about it yet.
        current = d.origin
          ? { state: "unproven", origin: d.origin, reason: "new address, not proven yet" }
          : { state: "unready", reason: d.reason ?? "no public address designated" }
      }
      return verify(current.state === "proven" ? 1 : burst)
    })

  const guard: IngressGuard = {
    instanceId: opts.identity.instanceId,
    status: () => current,
    counters: () => ({ ...totals }),
    refresh,
    tick: refresh,
    async liveness(origin: string): Promise<OriginLiveness> {
      try {
        const reply = await opts.probe(`${origin}${INGRESS_PROBE_PATH}?nonce=${encodeURIComponent(nonce())}`)
        if (reply.status === 200 || reply.status === 400 || reply.status === 429) return "alive"
        if ([404, 502, 503, 504, 521, 522, 523, 530].includes(reply.status)) return "dead"
        return "unknown"
      } catch {
        return "dead"
      }
    },
    start(intervalMs = 20_000) {
      if (timer) return
      timer = setInterval(() => void refresh().catch(() => {}), intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
  return guard
}

export type { IngressState }

/**
 * Re-check the designated address when it may have moved: a tunnel starting,
 * stopping or changing role, or `config_set` touching `ingress.*` (that key is
 * `hot`, so the new address must take effect without a restart). Bursts of
 * changes collapse into one `refresh` after `debounceMs`. Returns the unbind.
 */
export function bindIngressRefresh(o: {
  tunnels: { onChange(listener: () => void): () => void }
  events: { on(type: "config:changed", handler: (ev: { keys: string[] }) => void): () => void }
  refresh: () => Promise<unknown>
  debounceMs?: number
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const soon = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => void o.refresh().catch(() => {}), o.debounceMs ?? 500)
    timer.unref?.()
  }
  const offTunnels = o.tunnels.onChange(soon)
  const offConfig = o.events.on("config:changed", ev => {
    if (ev.keys.some(k => k === "ingress" || k.startsWith("ingress."))) soon()
  })
  return () => {
    clearTimeout(timer)
    offTunnels()
    offConfig()
  }
}
