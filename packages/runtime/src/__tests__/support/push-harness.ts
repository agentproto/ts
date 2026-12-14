/**
 * Push-ingress end-to-end harness (shared test support, no network).
 *
 * Wires a fake GitHub and a fake edge to the REAL daemon HTTP server
 * (`startHttpServer`), the real webhook sentinel provider / store / runtime,
 * and a session double that collects the inbox. Everything runs on 127.0.0.1
 * and in-process; nothing leaves the machine.
 *
 *   FakeGitHub ──hook POST──▶ FakeEdge ──▶ real daemon HTTP server ──▶ sentinel runtime ──▶ SessionDouble.inbox
 *        ▲                                       │ journal (GET /inbound-journal)
 *        └── `gh` runner (hooks, deliveries, pings, graphql, rate_limit) ◀── webhook provider
 *
 * ── API ────────────────────────────────────────────────────────────────────
 *
 * `createPushHarness(opts?)` → `PushHarness`. `stop()` is idempotent; an `afterEach` registered by this
 *   module stops any harness a test left open (so the fake `Date` cannot leak), but still stop it yourself.
 *   opts.daemons      number of daemons behind the edge (default 1; each has its own
 *                     store/runtime/inbox/journal — enables "several targets on one address")
 *   opts.sessionId    session the first subscription targets (default "sess_1")
 *   opts.hostname     public hostname of the edge (default "hooks.example.com")
 *   opts.failSend     make the session double throw (see `session.failNext`)
 *   opts.hostnames    one public hostname per daemon (default: all share `hostname`)
 *   opts.ingress      gate each provider on its ingress guard (proof before attach, hook
 *                     ownership). Default false: providers behave as before the guard.
 *   opts.probeLimits  rate limits of the daemons' ingress-probe endpoint
 *   opts.startClock   epoch ms the driven clock starts at (default 2026-01-01T00:00:00Z)
 *
 * PushHarness
 *   .clock            driven clock: `now()`, `advance(ms)`. Fakes ONLY `Date` (timers and
 *                     sockets stay real), so the journal, the provider and the server all
 *                     see the same driven time. `stop()` restores it.
 *   .github           FakeGitHub (below)
 *   .edge             FakeEdge (below)
 *   .daemons[]        PushDaemon: `{ port, baseUrl, store, runtime, hooks, provider, session,
 *                     journal, journalUrl(), stop() }`
 *   .daemon           `daemons[0]`
 *                     daemon.address / setAddress(origin|undefined): its designated public address;
 *                     daemon.guard: its IngressGuard (probes go through the fake edge; a `proven`
 *                     verdict re-points the held hooks); daemon.connectors: set a fake `connectors()`;
 *                     daemon.identity / probeUrl(nonce): its probe identity and endpoint.
 *   .session          `daemon.session` — inbox collector (`inbox: string[]`, `messages` with their data, `failNext(n)`)
 *   .subscribe(subject, daemonIdx = 0, until?)
 *                     create a webhook-provider sentinel on `subject` ("github:o/r#12");
 *                     creates the repo hook on the fake GitHub through the real provider.
 *   .hookFor(repo)    the hook record the provider persisted ({ key, secret, hookId, ... })
 *   .journal(daemonIdx = 0)  GET /inbound-journal on that daemon (parsed JSON)
 *
 * FakeGitHub (also usable standalone as a `WebhookGhRunner` via `.gh`)
 *   .gh               the `gh` runner handed to the provider; understands
 *                     api repos/:r/hooks (GET list, POST, GET/PATCH/DELETE :id),
 *                     hooks/:id/deliveries (list), deliveries/:did/attempts (redeliver),
 *                     hooks/:id/pings, rate_limit, graphql, user, auth status.
 *   .emit(repo, event, payload, { guid?, hookId? })
 *                     build, sign (HMAC of the hook's secret) and POST a delivery to the
 *                     hook's configured URL through the edge; records it in `deliveries`
 *                     (status_code 0 when the edge is down) and returns the record.
 *   .redeliver(guid)  what GitHub does on a redelivery: same guid, `redelivery: true`.
 *   .ping(repo)       emit a `ping` delivery.
 *   .deliveries(repo) delivery records, newest first (the shape GitHub's API returns).
 *   .hooks            repo → hook rows (`config.url` etc.); `.setHookUrl(repo, url)` repoints it.
 *   .calls            { graphql, rateLimit, hookApi, deliveryApi, total, log: string[] }
 *   .rateLimit        independent counters `{ core, graphql }`, each `{ limit, remaining, resetAtMs }`;
 *                     a graphql call costs 1 graphql, any other REST call (except rate_limit) costs 1 core
 *   .graphql          settable handler `(query, vars) => unknown` (default `{ data: {} }`)
 *   .failApi(pattern, status, times?)  make matching `gh api` calls fail with an HTTP error
 *
 * FakeEdge — one public hostname fanned out to N targets
 *   .route(hostname, targetBaseUrls[])  (the harness does this for you)
 *   .setWeights([..]) deterministic split between targets (default: round-robin)
 *   .down(i) / .up(i) mark one target unreachable / back; .cut() / .restore() the whole edge
 *   .forward(url, { body, headers, method? })  → { status, body } (status 0 + `error` on cut / unreachable)
 *   .hits             per-target request counts
 *
 * Session double (`daemon.session`): satisfies the sentinel runtime registry;
 *   `inbox` collects delivered texts; `failNext(n)` makes the next n sends throw
 *   (the daemon then answers 5xx and journals the cause).
 *
 * Reuse: later steps add capabilities to the fakes (e.g. more GitHub endpoints) here, in
 * this one file — don't fork a second copy in a test.
 */

import "../../sentinel-platform.js"

import { createHmac, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"
import {
  createSentinelRuntime,
  createSentinelStore,
  createWebhookHookStore,
  deliveryPreferenceFor,
  genericWebhookSentinelProvider,
  singleMatch,
  GENERIC_WEBHOOK_SLUG,
  webhookSentinelProvider,
  localGhSentinelProvider,
  LOCAL_GH_SLUG,
  type GenericWebhookSentinelProvider,
  type SentinelProviderHandle,
  type Sentinel,
  type SentinelRuntimeRegistry,
  type SentinelSpec,
  type SentinelStore,
  type WebhookGhRunner,
} from "@agentproto/sentinel"

import { startHttpServer } from "../../http/http-server.js"
import { wireDeliverySupervision, type DeliverySupervisionWiring } from "../../messaging/delivery-supervision-wiring.js"
import { createRuntimeEvents } from "../../events.js"
import type { ConversationStore } from "../../conversations/conversations.js"
import type { HeartbeatRunner } from "../../automation/heartbeat.js"
import { createInboundJournal, type InboundJournal } from "../../messaging/inbound-journal.js"
import {
  createIngressGuard,
  createProbeResponder,
  type IngressGuard,
  type IngressIdentity,
  type ProbeLimits,
  type ProbeResponder,
} from "../../ingress-guard.js"
import type { TunnelConnector } from "../../remote-providers/types.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import type { SendMessageResult } from "../../sessions/sessions.js"

// ── Driven clock ───────────────────────────────────────────────────────────

export interface DrivenClock {
  now(): number
  advance(ms: number): void
  restore(): void
}

export function createDrivenClock(startMs = Date.UTC(2026, 0, 1)): DrivenClock {
  vi.useFakeTimers({ toFake: ["Date"], now: startMs })
  return {
    now: () => Date.now(),
    advance: ms => {
      vi.setSystemTime(Date.now() + ms)
    },
    restore: () => {
      vi.useRealTimers()
    },
  }
}

// ── Fake edge ──────────────────────────────────────────────────────────────

export interface ForwardResult {
  status: number
  body: unknown
  error?: string
}

export interface FakeEdge {
  route(hostname: string, targets: readonly string[]): void
  setWeights(weights: readonly number[]): void
  down(targetIndex: number): void
  up(targetIndex: number): void
  /** Make one target answer `status` (e.g. 403/502) without reaching a daemon; `null` clears it. */
  fault(targetIndex: number, status: number | null): void
  cut(): void
  restore(): void
  forward(url: string, req: { body?: string; headers?: Record<string, string>; method?: "GET" | "POST" }): Promise<ForwardResult>
  readonly hits: number[]
}

export function createFakeEdge(): FakeEdge {
  const routes = new Map<string, string[]>()
  const downTargets = new Set<number>()
  const faults = new Map<number, number>()
  let weights: number[] | undefined
  let cut = false
  let cursor = 0
  const hits: number[] = []

  const pick = (n: number): number => {
    if (weights) {
      const total = weights.reduce((a, b) => a + b, 0)
      let r = cursor++ % total
      for (let i = 0; i < weights.length; i++) {
        if (r < weights[i]!) return i
        r -= weights[i]!
      }
    }
    return cursor++ % n
  }

  return {
    route: (hostname, targets) => {
      routes.set(hostname, [...targets])
      for (let i = hits.length; i < targets.length; i++) hits[i] = 0
    },
    setWeights: w => {
      weights = [...w]
    },
    down: i => void downTargets.add(i),
    up: i => void downTargets.delete(i),
    fault: (i, status) => void (status === null ? faults.delete(i) : faults.set(i, status)),
    cut: () => {
      cut = true
    },
    restore: () => {
      cut = false
    },
    hits,
    async forward(url, req) {
      const u = new URL(url)
      const targets = routes.get(u.hostname)
      if (cut || !targets || targets.length === 0) return { status: 0, body: null, error: cut ? "edge_down" : "no_route" }
      const i = pick(targets.length)
      if (downTargets.has(i)) return { status: 0, body: null, error: "target_down" }
      hits[i] = (hits[i] ?? 0) + 1
      const faulted = faults.get(i)
      if (faulted !== undefined) return { status: faulted, body: null }
      try {
        const get = req.method === "GET"
        const res = await fetch(`${targets[i]}${u.pathname}${u.search}`, {
          method: get ? "GET" : "POST",
          ...(req.headers ? { headers: req.headers } : {}),
          ...(get ? {} : { body: req.body ?? "" }),
        })
        const text = await res.text()
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // keep text
        }
        return { status: res.status, body }
      } catch (err) {
        return { status: 0, body: null, error: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

// ── Fake GitHub ────────────────────────────────────────────────────────────

export interface FakeDelivery {
  id: number
  guid: string
  delivered_at: string
  redelivery: boolean
  duration: number
  status: string
  status_code: number
  event: string
  action: string | null
  /** Not part of GitHub's list shape — kept so a redelivery can resend the same payload. */
  repo: string
  hookId: number
  payload: string
  /** The daemon's response body (for assertions). */
  response: unknown
}

interface FakeHook {
  id: number
  name: "web"
  active: boolean
  events: string[]
  config: { url: string; content_type: string; secret: string; insecure_ssl: string }
}

class GhHttpError extends Error {
  constructor(readonly httpStatus: number, message?: string) {
    super(`gh: ${message ?? "error"} (HTTP ${httpStatus})`)
  }
}

export interface RateBucket {
  limit: number
  remaining: number
  resetAtMs: number
}

export interface FakeGitHub {
  readonly gh: WebhookGhRunner
  emit(repo: string, event: string, payload: Record<string, unknown>, opts?: { guid?: string; hookId?: number }): Promise<FakeDelivery>
  redeliver(guid: string): Promise<FakeDelivery>
  ping(repo: string): Promise<FakeDelivery>
  deliveries(repo: string): FakeDelivery[]
  hooks(repo: string): FakeHook[]
  setHookUrl(repo: string, url: string): void
  deleteHook(repo: string): void
  readonly calls: { graphql: number; rateLimit: number; hookApi: number; deliveryApi: number; redeliveryPosts: number; listings: number; total: number; log: string[] }
  readonly rateLimit: { core: RateBucket; graphql: RateBucket }
  graphql: (query: string, vars: Record<string, string>) => unknown
  failApi(pattern: RegExp, status: number, times?: number): void
}

export function createFakeGitHub(edge: FakeEdge, clock: { now(): number } = { now: Date.now }): FakeGitHub {
  const hooksByRepo = new Map<string, FakeHook[]>()
  const deliveriesByRepo = new Map<string, FakeDelivery[]>()
  let nextHookId = 1000
  let nextDeliveryId = 1
  const failures: { pattern: RegExp; status: number; times: number }[] = []
  const calls = { graphql: 0, rateLimit: 0, hookApi: 0, deliveryApi: 0, redeliveryPosts: 0, listings: 0, total: 0, log: [] as string[] }
  const bucket = (): RateBucket => ({ limit: 5000, remaining: 5000, resetAtMs: clock.now() + 3_600_000 })
  const rateLimit = { core: bucket(), graphql: bucket() }
  const toWire = (b: RateBucket) => ({ limit: b.limit, remaining: b.remaining, reset: Math.floor(b.resetAtMs / 1000), used: b.limit - b.remaining })

  const hookOf = (repo: string, id?: number): FakeHook | undefined => {
    const list = hooksByRepo.get(repo) ?? []
    return id === undefined ? list[0] : list.find(h => h.id === id)
  }

  async function send(repo: string, hook: FakeHook, event: string, payload: string, guid: string, redelivery: boolean, action: string | null): Promise<FakeDelivery> {
    const sig = `sha256=${createHmac("sha256", hook.config.secret).update(payload).digest("hex")}`
    const started = Date.now()
    const res = await edge.forward(hook.config.url, {
      body: payload,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": guid,
        "x-github-hook-id": String(hook.id),
        "x-hub-signature-256": sig,
        "user-agent": "GitHub-Hookshot/fake",
      },
    })
    const rec: FakeDelivery = {
      id: nextDeliveryId++,
      guid,
      delivered_at: new Date(clock.now()).toISOString(),
      redelivery,
      duration: Date.now() - started,
      status: res.status >= 200 && res.status < 300 ? "OK" : res.status === 0 ? "Failed to connect" : `Invalid HTTP Response: ${res.status}`,
      status_code: res.status,
      event,
      action,
      repo,
      hookId: hook.id,
      payload,
      response: res.body,
    }
    const list = deliveriesByRepo.get(repo) ?? []
    list.unshift(rec)
    deliveriesByRepo.set(repo, list)
    return rec
  }

  const emit: FakeGitHub["emit"] = async (repo, event, payload, opts) => {
    const hook = hookOf(repo, opts?.hookId)
    if (!hook) throw new Error(`fake github: no hook on ${repo}`)
    const action = typeof payload.action === "string" ? payload.action : null
    return send(repo, hook, event, JSON.stringify(payload), opts?.guid ?? randomUUID(), false, action)
  }

  const findDelivery = (guid: string): FakeDelivery | undefined => {
    for (const list of deliveriesByRepo.values()) {
      const d = list.find(x => x.guid === guid)
      if (d) return d
    }
    return undefined
  }

  const redeliverRec = async (d: FakeDelivery): Promise<FakeDelivery> => {
    const hook = hookOf(d.repo, d.hookId)
    if (!hook) throw new GhHttpError(404, "hook gone")
    return send(d.repo, hook, d.event, d.payload, d.guid, true, d.action)
  }

  const gh: WebhookGhRunner = async (args, opts) => {
    calls.total++
    const a = [...args]
    calls.log.push(a.join(" "))
    if (a[0] === "auth" && a[1] === "status") return "Logged in"
    if (a[0] !== "api") throw new Error(`fake gh: unsupported command ${a[0]}`)
    let method = "GET"
    let endpoint: string | undefined
    for (let i = 1; i < a.length; i++) {
      const x = a[i]!
      if (x === "-X") method = a[++i]!
      else if (x === "-H" || x === "--input" || x === "-f" || x === "-F" || x === "--jq" || x === "-q") i++
      else if (!x.startsWith("-") && endpoint === undefined) endpoint = x
    }
    if (endpoint === undefined) throw new Error("fake gh: no endpoint")
    const withHeaders = a.includes("-i") || a.includes("--include")
    const qIdx = endpoint.indexOf("?")
    const query = new URLSearchParams(qIdx >= 0 ? endpoint.slice(qIdx + 1) : "")
    if (qIdx >= 0) endpoint = endpoint.slice(0, qIdx)
    for (const f of failures) {
      if (f.times > 0 && f.pattern.test(`${method} ${endpoint}`)) {
        f.times--
        throw new GhHttpError(f.status)
      }
    }
    if (endpoint === "rate_limit") {
      calls.rateLimit++
      return JSON.stringify({ resources: { core: toWire(rateLimit.core), graphql: toWire(rateLimit.graphql) }, rate: toWire(rateLimit.core) })
    }
    if (endpoint !== "graphql") rateLimit.core.remaining = Math.max(0, rateLimit.core.remaining - 1)
    if (endpoint === "user") return `HTTP/2 200\nx-ratelimit-remaining: ${rateLimit.core.remaining}\n\n{"login":"fake"}`
    if (endpoint === "graphql") {
      calls.graphql++
      if (rateLimit.graphql.remaining <= 0) throw new GhHttpError(403, "API rate limit exceeded")
      rateLimit.graphql.remaining--
      const vars: Record<string, string> = {}
      let query = ""
      for (let i = 1; i < a.length; i++) {
        if (a[i] === "-f" || a[i] === "-F") {
          const [k, ...rest] = a[++i]!.split("=")
          if (k === "query") query = rest.join("=")
          else vars[k!] = rest.join("=")
        }
      }
      return JSON.stringify(fake.graphql(query, vars))
    }
    const m = endpoint.match(/^repos\/([^/]+\/[^/]+)\/hooks(?:\/(\d+))?(?:\/(deliveries|pings))?(?:\/(\d+))?(?:\/(attempts))?$/)
    if (!m) throw new GhHttpError(404, `fake gh: unrouted ${method} ${endpoint}`)
    const [, repo, idStr, sub, did, attempts] = m as unknown as [string, string, string | undefined, "deliveries" | "pings" | undefined, string | undefined, string | undefined]
    calls.hookApi++
    if (!idStr) {
      if (method === "POST") {
        const body = JSON.parse(opts?.input ?? "{}") as Partial<FakeHook>
        const hook: FakeHook = {
          id: nextHookId++,
          name: "web",
          active: body.active ?? true,
          events: body.events ?? [],
          config: { url: "", content_type: "json", secret: "", insecure_ssl: "0", ...(body.config ?? {}) },
        }
        hooksByRepo.set(repo, [...(hooksByRepo.get(repo) ?? []), hook])
        return JSON.stringify(redact(hook))
      }
      return JSON.stringify((hooksByRepo.get(repo) ?? []).map(redact))
    }
    const hook = hookOf(repo, Number(idStr))
    if (!hook) throw new GhHttpError(404, "Not Found")
    if (!sub) {
      if (method === "DELETE") {
        hooksByRepo.set(repo, (hooksByRepo.get(repo) ?? []).filter(h => h.id !== hook.id))
        return ""
      }
      if (method === "PATCH") {
        const body = JSON.parse(opts?.input ?? "{}") as Partial<FakeHook>
        if (body.config) hook.config = { ...hook.config, ...body.config }
        if (body.events) hook.events = body.events
        if (body.active !== undefined) hook.active = body.active
      }
      return JSON.stringify(redact(hook))
    }
    if (sub === "pings") {
      calls.deliveryApi++
      await send(repo, hook, "ping", JSON.stringify({ zen: "Keep it logically awesome.", hook_id: hook.id }), randomUUID(), false, null)
      return ""
    }
    // deliveries
    calls.deliveryApi++
    if (!did) {
      calls.listings++
      // Newest first; the cursor is "v1_<id of the last row of the previous page>".
      const perPage = Number(query.get("per_page") ?? 30)
      const after = query.get("cursor") ? Number(query.get("cursor")!.slice(3)) : Infinity
      const all = (deliveriesByRepo.get(repo) ?? []).filter(d => d.hookId === hook.id && d.id < after)
      const page = all.slice(0, perPage)
      const body = JSON.stringify(page.map(({ payload: _p, response: _r, repo: _repo, hookId: _h, ...row }) => row))
      if (!withHeaders) return body
      const more = all.length > perPage
      const link = more ? `link: <https://api.github.com/repositories/1/hooks/${hook.id}/deliveries?per_page=${perPage}&cursor=v1_${page[page.length - 1]!.id}>; rel="next"\n` : ""
      return `HTTP/2 200\n${link}\n${body}`
    }
    const target = (deliveriesByRepo.get(repo) ?? []).find(d => d.id === Number(did))
    if (!target) throw new GhHttpError(404, "Not Found")
    if (attempts && method === "POST") {
      calls.redeliveryPosts++
      await redeliverRec(target)
      return "{}"
    }
    return JSON.stringify(target)
  }

  const fake: FakeGitHub = {
    gh,
    emit,
    redeliver: async guid => {
      const d = findDelivery(guid)
      if (!d) throw new Error(`fake github: unknown delivery ${guid}`)
      return redeliverRec(d)
    },
    ping: async repo => {
      const hook = hookOf(repo)
      if (!hook) throw new Error(`fake github: no hook on ${repo}`)
      return send(repo, hook, "ping", JSON.stringify({ zen: "Keep it logically awesome.", hook_id: hook.id }), randomUUID(), false, null)
    },
    deliveries: repo => [...(deliveriesByRepo.get(repo) ?? [])],
    hooks: repo => [...(hooksByRepo.get(repo) ?? [])],
    setHookUrl: (repo, url) => {
      const h = hookOf(repo)
      if (!h) throw new Error(`fake github: no hook on ${repo}`)
      h.config.url = url
    },
    deleteHook: repo => {
      hooksByRepo.set(repo, [])
    },
    calls,
    rateLimit,
    graphql: () => ({ data: {} }),
    failApi: (pattern, status, times = 1) => {
      failures.push({ pattern, status, times })
    },
  }
  return fake
}

function redact(h: FakeHook): FakeHook {
  return { ...h, config: { ...h.config, secret: "********" } }
}

// ── Session double ─────────────────────────────────────────────────────────

export interface SessionDouble {
  readonly inbox: string[]
  /** The full messages behind `inbox` (data included, e.g. the `replayed` flag). */
  readonly messages: SessionMessage[]
  readonly registry: SentinelRuntimeRegistry
  failNext(n?: number): void
}

export function createSessionDouble(): SessionDouble {
  const inbox: string[] = []
  const messages: SessionMessage[] = []
  let failures = 0
  return {
    inbox,
    messages,
    failNext: (n = 1) => {
      failures = n
    },
    registry: {
      async sendMessage(msg: SessionMessage): Promise<SendMessageResult> {
        if (failures > 0) {
          failures--
          throw new Error("session unavailable")
        }
        inbox.push(msg.text)
        messages.push(msg)
        return { messageId: `m${inbox.length}`, delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }
      },
    },
  }
}

// ── Daemon (real HTTP server) ──────────────────────────────────────────────

export interface PushDaemon {
  port: number
  baseUrl: string
  store: SentinelStore
  runtime: ReturnType<typeof createSentinelRuntime>
  hooks: ReturnType<typeof createWebhookHookStore>
  provider: ReturnType<typeof webhookSentinelProvider>
  /** The generic signed-webhook provider, sharing this daemon's feed registry. */
  generic: GenericWebhookSentinelProvider
  /** The `local-gh` provider, when the harness wired the feeds' shared
   *  fallback poller (`fallback: true`). */
  localGh: ReturnType<typeof localGhSentinelProvider> | undefined
  session: SessionDouble
  journal: InboundJournal
  /** Delivery supervision wired the way the daemon wires it (`/health` exposes it as `ingress`). */
  supervision: DeliverySupervisionWiring
  journalUrl(query?: string): string
  identity: IngressIdentity
  guard: IngressGuard
  probeResponder: ProbeResponder
  /** Designated public origin, or undefined. */
  address: string | undefined
  setAddress(origin: string | undefined): void
  /** What the guard's `connectors()` returns (undefined = provider cannot tell). */
  connectors: TunnelConnector[] | undefined
  probeUrl(nonce: string): string
  stop(): Promise<void>
}

async function startPushDaemon(
  github: FakeGitHub,
  edge: FakeEdge,
  publicOrigin: string,
  o: { gated: boolean; probeLimits?: ProbeLimits; supervision?: boolean; genericCadenceMs?: number; fallback?: boolean },
): Promise<PushDaemon> {
  const hooks = createWebhookHookStore({ persist: false })
  const identity: IngressIdentity = { instanceId: `ing_${randomUUID().slice(0, 8)}`, probeKey: randomUUID() }
  const state: { address: string | undefined; connectors: TunnelConnector[] | undefined; provider?: ReturnType<typeof webhookSentinelProvider> } = {
    address: publicOrigin,
    connectors: undefined,
  }
  const guard = createIngressGuard({
    identity,
    designated: () => (state.address ? { origin: state.address } : { reason: "no public address designated" }),
    probe: async url => {
      const r = await edge.forward(url, { method: "GET" })
      if (r.status === 0) throw new Error(r.error ?? "edge_unreachable")
      return { status: r.status, body: typeof r.body === "string" ? r.body : JSON.stringify(r.body) }
    },
    connectors: async () => state.connectors,
    onChange: status => {
      if (status.state === "proven") void state.provider?.repointAll().catch(() => {})
    },
  })
  const provider = webhookSentinelProvider({
    gh: github.gh,
    hooks,
    publicUrl: () => (state.address ? { url: state.address, stable: true, source: "env" } : undefined),
    ...(o.gated ? { ingress: () => guard } : { ingress: () => undefined }),
  })
  state.provider = provider
  // The feeds' shared fallback poller snapshots a repository scope through
  // `local-gh`, driven by the same fake `gh` the rest of the harness uses.
  const localGh = o.fallback
    ? localGhSentinelProvider({ gh: github.gh, nowMs: () => Date.now(), minPollIntervalMs: 0 })
    : undefined
  const probeResponder = createProbeResponder({ identity, ...(o.probeLimits ? { limits: o.probeLimits } : {}) })
  const store = createSentinelStore({ persist: false })
  const session = createSessionDouble()
  const generic = genericWebhookSentinelProvider({
    feeds: hooks.feeds,
    publicUrl: () => (state.address ? { url: state.address, stable: true, source: "env" } : undefined),
    ...(o.genericCadenceMs ? { expectedCadenceMs: o.genericCadenceMs } : {}),
  })
  const resolveProvider = async (slug: string): Promise<SentinelProviderHandle | null> =>
    slug === "webhook" ? provider : slug === GENERIC_WEBHOOK_SLUG ? generic : o.fallback && localGh ? localGh : null
  const runtime = createSentinelRuntime({
    store,
    registry: session.registry,
    resolveProvider,
    feeds: hooks.feeds,
    isSessionAlive: () => true,
    restartSession: async id => id,
    log: () => {},
    // The feeds' shared fallback poller (AIP-60 feeds, plan §E7): one
    // snapshot per feed per minute while the push cannot carry the events.
    ...(o.fallback ? { feedPoller: { snapshotProviderSlug: LOCAL_GH_SLUG } } : {}),
  })
  const journal = createInboundJournal({ persist: false, nowMs: () => Date.now() })
  const supervision = wireDeliverySupervision({
    config: { enabled: o.supervision === true },
    feeds: hooks.feeds,
    journal,
    resolveProvider,
  })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    sentinels: { store, resolveProvider, isSessionAlive: () => true, runtime },
    inboundJournal: journal,
    onSentinelIngress: hookKey => supervision.noteIngress(hookKey),
    ingressProbe: probeResponder,
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [], ingressHealth: () => supervision.health() },
  })
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    port,
    baseUrl,
    store,
    runtime,
    hooks,
    provider,
    generic,
    localGh,
    session,
    journal,
    supervision,
    journalUrl: q => `${baseUrl}/inbound-journal${q ? `?${q}` : ""}`,
    identity,
    guard,
    probeResponder,
    get address() {
      return state.address
    },
    setAddress: origin => {
      state.address = origin
    },
    get connectors() {
      return state.connectors
    },
    set connectors(v) {
      state.connectors = v
    },
    probeUrl: nonce => `${baseUrl}/.well-known/agentproto/ingress-probe?nonce=${encodeURIComponent(nonce)}`,
    stop: async () => {
      supervision.stop()
      await http.stop()
    },
  }
}

// ── Harness ────────────────────────────────────────────────────────────────

export interface PushHarnessOptions {
  daemons?: number
  hostnames?: string[]
  ingress?: boolean
  probeLimits?: ProbeLimits
  /** Declared cadence of the generic webhook feeds (absent = no cadence). */
  genericCadenceMs?: number
  sessionId?: string
  hostname?: string
  startClock?: number
  /** Enable delivery supervision on the daemons (default off, as in the daemon). */
  supervision?: boolean
  /** Wire the feeds' shared fallback poller (AIP-60 feeds, plan §E7):
   *  `local-gh` becomes resolvable and the runtime polls a feed's scope once
   *  per minute while its push cannot carry the events. */
  fallback?: boolean
}

export interface PushHarness {
  clock: DrivenClock
  github: FakeGitHub
  edge: FakeEdge
  daemons: PushDaemon[]
  daemon: PushDaemon
  session: SessionDouble
  subscribe(subject: string, daemonIdx?: number, until?: SentinelSpec["until"], types?: string[]): Promise<Sentinel>
  /** Subscribe a sentinel to the generic signed-webhook feed `hook:<name>`. */
  subscribeGeneric(name: string, daemonIdx?: number, targetSessionId?: string): Promise<Sentinel>
  /** Route key and secret of the generic feed `hook:<name>`. */
  genericHook(name: string, daemonIdx?: number): { routeKey: string; secret: string } | undefined
  /** POST one delivery of the generic feed through the edge. `sign: false` omits the signature;
   *  `secret` overrides the signing secret. */
  emitGeneric(
    name: string,
    delivery: { id?: string; type?: string; body?: Record<string, unknown>; sign?: boolean; secret?: string },
    daemonIdx?: number,
  ): Promise<ForwardResult>
  hookFor(repo: string, daemonIdx?: number): ReturnType<PushDaemon["hooks"]["getByRepo"]>
  journal(daemonIdx?: number): Promise<{ window: { coversSince: number; entries: number }; delivery?: { id: string; class: string } }>
  stop(): Promise<void>
}

/** Harnesses not yet stopped; the `afterEach` below stops any a test forgot, so a
 *  leaked fake `Date` can never reach a sibling test. */
const openHarnesses = new Set<PushHarness>()
afterEach(async () => {
  for (const h of [...openHarnesses]) await h.stop()
})

export async function createPushHarness(opts: PushHarnessOptions = {}): Promise<PushHarness> {
  if ((opts.daemons ?? 1) < 1) throw new Error("createPushHarness: `daemons` must be >= 1")
  const clock = createDrivenClock(opts.startClock)
  const hostname = opts.hostname ?? "hooks.example.com"
  const edge = createFakeEdge()
  const github = createFakeGitHub(edge, clock)
  const daemons: PushDaemon[] = []
  try {
    for (let i = 0; i < (opts.daemons ?? 1); i++) {
      daemons.push(
        await startPushDaemon(github, edge, `https://${opts.hostnames?.[i] ?? hostname}`, {
          gated: opts.ingress === true,
          supervision: opts.supervision === true,
          fallback: opts.fallback === true,
          ...(opts.probeLimits ? { probeLimits: opts.probeLimits } : {}),
          ...(opts.genericCadenceMs ? { genericCadenceMs: opts.genericCadenceMs } : {}),
        }),
      )
    }
  } catch (err) {
    clock.restore()
    await Promise.all(daemons.map(d => d.stop()))
    throw err
  }
  if (opts.hostnames) opts.hostnames.forEach((h, i) => edge.route(h, [daemons[i]!.baseUrl]))
  edge.route(hostname, daemons.map(d => d.baseUrl))
  const sessionId = opts.sessionId ?? "sess_1"

  let stopped = false
  const harness: PushHarness = {
    clock,
    github,
    edge,
    daemons,
    daemon: daemons[0]!,
    session: daemons[0]!.session,
    async subscribe(subject, daemonIdx = 0, until = { kind: "never" }, types) {
      const d = daemons[daemonIdx]!
      const spec: SentinelSpec = {
        match: singleMatch(subject, types),
        until,
        target: { kind: "session", sessionId, urgency: "next-turn" },
        provider: "webhook",
      }
      const handle = await d.provider.create(spec, deliveryPreferenceFor(d.provider, 15_000))
      return d.store.create({ spec, provider: "webhook", handle })
    },
    async subscribeGeneric(name, daemonIdx = 0, targetSessionId) {
      const d = daemons[daemonIdx]!
      const spec: SentinelSpec = {
        match: singleMatch(`hook:${name}`),
        until: { kind: "never" },
        target: { kind: "session", sessionId: targetSessionId ?? sessionId, urgency: "next-turn" },
        provider: GENERIC_WEBHOOK_SLUG,
      }
      const sentinelId = `sen_${randomUUID().slice(0, 8)}`
      const handle = await d.generic.create(spec, { mode: "push" }, { sentinelId })
      return d.store.create({ spec, provider: GENERIC_WEBHOOK_SLUG, handle })
    },
    genericHook(name, daemonIdx = 0) {
      const sub = daemons[daemonIdx]!.hooks.feeds.get(`hook:${name}`)?.subscription
      return sub ? { routeKey: sub.routeKey, secret: sub.secret } : undefined
    },
    async emitGeneric(name, delivery, daemonIdx = 0) {
      const hook = harness.genericHook(name, daemonIdx)
      if (!hook) throw new Error(`no generic feed hook:${name}`)
      const body = JSON.stringify(delivery.body ?? { ref: "1" })
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-delivery-id": delivery.id ?? randomUUID(),
        "x-event-type": delivery.type ?? "item.created",
      }
      if (delivery.sign !== false) {
        headers["x-hub-signature-256"] = `sha256=${createHmac("sha256", delivery.secret ?? hook.secret).update(body).digest("hex")}`
      }
      return edge.forward(`https://${opts.hostnames?.[daemonIdx] ?? hostname}/inbound/sentinel-${hook.routeKey}`, { body, headers })
    },
    hookFor: (repo, daemonIdx = 0) => daemons[daemonIdx]!.hooks.getByRepo(repo),
    async journal(daemonIdx = 0) {
      return (await fetch(daemons[daemonIdx]!.journalUrl())).json() as never
    },
    async stop() {
      if (stopped) return
      stopped = true
      openHarnesses.delete(harness)
      clock.restore()
      await Promise.all(daemons.map(d => d.stop()))
    },
  }
  openHarnesses.add(harness)
  return harness
}

// ── helpers ────────────────────────────────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

/** A merged-PR payload for `repo` / `number` (the T1 nominal event). */
export function prMergedPayload(repo: string, number: number, by = "alice"): Record<string, unknown> {
  return {
    action: "closed",
    number,
    pull_request: { number, title: "t", html_url: `https://github.com/${repo}/pull/${number}`, merged: true, head: { sha: "s1" } },
    repository: { full_name: repo },
    sender: { login: by },
  }
}
