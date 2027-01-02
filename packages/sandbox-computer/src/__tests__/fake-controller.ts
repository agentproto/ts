/**
 * In-process fake of the computer controller (`node:http`, no dependencies)
 * — a minimal mirror of the real controller's `src/api/app.ts` contract:
 * bearer auth + X-Tenant-Id, create/exec/status/suspend/resume/rm, with
 * knobs per test for failures and exec-script interception.
 */

import { createHash, randomUUID } from "node:crypto"
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http"
import {
  attachRequestSchema,
  capacityResponseSchema,
  computerListResponseSchema,
  computerStatusSchema,
  createComputerRequestSchema,
  createComputerResponseSchema,
  egressPoolResponseSchema,
  errorResponseSchema,
  execRequestSchema,
  execResponseSchema,
  resumeResponseSchema,
  sessionsResponseSchema,
  suspendResponseSchema,
  usageResponseSchema,
  type UsageWindow,
} from "@agentproto/computer-api"

/** Contract guard: the fake must emit controller-shaped bodies (the
 *  package's `contract.test.ts` pins those same schemas with fixtures). A
 *  failure here means the fake has drifted from the published contract,
 *  exactly what the schema gate exists for. */
function assertContract(
  schema: { parse: (v: unknown) => unknown },
  value: unknown,
): void {
  schema.parse(value)
}

export interface FakeControllerOptions {
  token: string
  port?: number
  /** Throw/return these statuses on specific ops to test error mapping. */
  createStatus?: number
  createError?: string
  execStatus?: number
  /** Model the edge cutting a long single request: return this status for an
   *  exec whose `timeoutSec` exceeds `execTimeoutOverSec` (default 100). */
  execTimeoutStatus?: number
  execTimeoutOverSec?: number
  /** Outcome of a detached launch's embedded command. `"pending"` models a
   *  command that never writes its exit file, for the timeout tests. */
  detachedOutcome?: (
    command: string,
  ) => { exitCode: number; stdout: string; stderr: string } | "pending" | undefined
  /** Model a launch whose backgrounded runner could not start (missing
   *  setsid/nohup/bash, bad cwd, unreadable script): no exit file is written,
   *  so the launch's liveness probe finds the child already gone and exits 1
   *  with this stderr — exactly what the real launch script produces. */
  detachedLaunchFails?: string
  /** Fail GET /v1/computers (the list) with this status/body. */
  listStatus?: number
  listError?: string
  /** Extra W0b fields merged into every `GET /v1/computers` entry. */
  listExtra?: Record<string, unknown>
  /** Fail GET /v1/usage with this status/body. */
  usageStatus?: number
  usageError?: string
  /** Windows served by GET /v1/usage (already contract-shaped). */
  usageWindows?: UsageWindow[]
  /** `host.unallocatedEur` served by GET /v1/usage; defaults to null. */
  usageUnallocatedEur?: number | null
  /** Extra fields merged into `totals` on GET /v1/usage. */
  usageTotalsExtra?: Record<string, unknown>
  /** Fail every GET /v1/computers/:id with this status/body (capacity tests). */
  statusStatus?: number
  statusError?: string
  statusErrorExtra?: Record<string, unknown>
  statusRetryAfter?: string
  statusNotFound?: boolean
  /** Simulate suspend: state stops being "running". */
  onSuspend?: () => void
  /** Ports the controller reports as published (create + GET). */
  publishedPorts?: Array<{ host: number; guest: number }>
  /** Model a controller whose GET omits `ports` (only create reports them). */
  getOmitsPorts?: boolean
  /** Edge emulation: every request must carry these headers (lowercase name → value) or it is refused with 403 before auth. */
  requireHeaders?: Record<string, string>
  /** Model a controller without the attach/detach routes (404). */
  noSessionRoutes?: boolean
  /** Make detach answer this status instead of releasing the slot. */
  detachStatus?: number
  /** Provide a custom exec outcome for this invocation */
  execOutcome?: (argv: string[], body: { timeoutSec: number }) => { exitCode: number; stdout: string; stderr: string } | undefined
  /** Delay an exec response by this many ms (models a controller/agent wedged
   *  while a probe is outstanding). Return 0/undefined for no delay. */
  execDelayMs?: (argv: string[], body: { timeoutSec: number }) => number | undefined
  /** `egressIp` reported on create and GET. Omitted from responses when undefined. */
  egressIp?: { id: string; publicIp: string } | null
  /** Slots served by `GET /v1/egress-pool`. A create that names a slot id
   *  reports that slot as its `egressIp`. Unset: the route answers 400
   *  `egress-pool-disabled`. */
  egressPool?: Array<{ id: string; sourceIp: string; publicIp: string; computers: number; hostId?: string }>
  /** Slot ids whose explicit create is refused with `409 egress-slot-dedicated`. */
  dedicatedSlots?: string[]
  /** Slot id to the `reason` of the `503 fleet-capacity` that create gets: a
   *  fleet pinning the host that owns the slot and finding it full. */
  capacityRefusedSlots?: Record<string, string>
  /** `egressIp` reported by GET for a computer created by resume (models a
   *  resumed row that carries a different address than the suspended one). */
  egressIpAfterResume?: { id: string; publicIp: string } | null
  /** Extra top-level fields on a create error body (e.g. host-capacity details). */
  createErrorExtra?: Record<string, unknown>
  /** `Retry-After` header sent with a create error. */
  createRetryAfter?: string
  /** With `createStatus`: refuse only this many creates, then serve them
   *  normally (a fleet that wakes a shelved host). Unset refuses every one. */
  createRefusals?: number
  /** Delay the create response by this many ms (deadline/cancel tests). A
   *  request aborted during the delay creates nothing. */
  createDelayMs?: number
  /** Called after a computer is created and registered, before the reply. */
  onCreate?: (id: string) => void
  /** Body served by `GET /v1/capacity`: the tenant's total/per-resource
   *  budget. Defaults to a roomy host so a capacity error is retryable
   *  unless a test opts into "can never fit". */
  capacity?: {
    memoryMiB: { budget: number; committed: number; available: number }
    cpus: { budget: number; committed: number; available: number }
    computers: number
  }
}

/** Shorter values are only rejected on an exact match, like the controller. */
const MIN_SECRET_LEN = 6

/** Hand-kept mirror of the controller's per-computer secret registry check
 *  (`SecretRegistry.rejectsArgv`, projects/computer/apps/controller/src/policy/secrets.ts;
 *  re-check it when that rule changes): an argv element is refused when it IS a
 *  registered value, contains it (or its base64 / hex / sha256 form) once the
 *  value is at least MIN_SECRET_LEN long, or is a `key=value` whose value part
 *  matches. Returns the offending argv indexes. */
export function rejectsArgv(secrets: readonly string[], argv: readonly string[]): number[] {
  const bad: number[] = []
  argv.forEach((arg, i) => {
    for (const value of secrets) {
      if (value.length === 0) continue
      if (arg === value) {
        bad.push(i)
        return
      }
      const b64 = Buffer.from(value, "utf8").toString("base64")
      const forms = [
        value,
        b64,
        b64.replace(/=+$/, ""),
        b64.replace(/\+/g, "-").replace(/\//g, "_"),
        Buffer.from(value, "utf8").toString("hex"),
        createHash("sha256").update(value).digest("hex"),
      ]
      const valuePart = arg.split("=").slice(1).join("=")
      for (const form of forms) {
        if (value.length >= MIN_SECRET_LEN && (arg.includes(form) || valuePart.includes(form))) {
          bad.push(i)
          return
        }
      }
      if (valuePart === value) {
        bad.push(i)
        return
      }
    }
  })
  return bad
}

/** Everything recorded, for assertions (no secrets captured in plain logs). */
export class FakeController {
  readonly server: Server
  readonly requestHeaders: Array<Record<string, string | string[] | undefined>> = []
  readonly createBodies: Array<Record<string, unknown>> = []
  /** `Idempotency-Key` of every create attempt, refused ones included. */
  readonly createIdempotencyKeys: Array<string | undefined> = []
  /** Successful create answers by `Idempotency-Key`, replayed for the same
   *  key like the real controller and fleet do. */
  private readonly createdByIdempotencyKey = new Map<string, unknown>()
  private createRefusalsServed = 0
  readonly execs: Array<{ id: string; argv: string[]; timeoutSec: number }> = []
  readonly suspended: string[] = []
  readonly resumed: string[] = []
  readonly removed: string[] = []
  /** Query parameters of every GET /v1/usage call. */
  readonly usageRequests: Array<{ from?: string; to?: string; endUser?: string }> = []
  /** Every DELETE, with the force flag the caller sent. */
  readonly deletes: Array<{ id: string; force: boolean }> = []
  /** Bodies of the attach/detach calls, for holder assertions. `holder` is
   *  undefined for a body-less legacy call. */
  readonly attachBodies: Array<{ id: string; holder?: string }> = []
  readonly detachBodies: Array<{ id: string; holder?: string }> = []
  /** Successful slot-taking attaches per `id` + holder (a same-holder
   *  idempotent re-attach does not count twice), and the matching detaches
   *  that actually released a held slot. */
  readonly attachCounts = new Map<string, number>()
  readonly detachCounts = new Map<string, number>()
  readonly daemonProxyRequests: Array<{
    id: string
    path: string
    method: string
    headers: Record<string, string | string[] | undefined>
  }> = []
  readonly states = new Map<string, string>()
  /** Create-time env values per computer: registered as secrets, and an exec
   *  whose argv carries one is refused with 400, like the real controller. */
  readonly registeredSecrets = new Map<string, string[]>()
  /** Controller-held session refcount and per-computer cap. */
  readonly sessions = new Map<string, number>()
  readonly maxSessions = new Map<string, number>()
  /** Holders currently occupying a session slot, per computer. */
  readonly sessionHolders = new Map<string, Set<string>>()
  readonly fileSystem = new Map<string, string>()
  /** Paths whose content is not UTF-8, held one char per byte. */
  private readonly binaryPaths = new Set<string>()
  /** Every `egressIp` a create named, refused or served, in order. */
  readonly createEgressAttempts: string[] = []
  /** Per-computer egress overrides; absent means `options.egressIp`. */
  readonly egressIpByComputer = new Map<string, { id: string; publicIp: string } | null>()
  // Process-wide so ids never repeat across instances: the provider keeps
  // per-id bookkeeping at module level.
  private static idCounter = 1
  private get nextId(): number {
    return FakeController.idCounter
  }
  private set nextId(value: number) {
    FakeController.idCounter = value
  }
  private nextStateSnapshot: string | undefined = undefined
  private lastCreateState = "running"

  constructor(public options: FakeControllerOptions) {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        res.statusCode = 500
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      })
    })
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}`
  }

  setState(id: string, state: string): void {
    this.states.set(id, state)
  }

  setNextCreateState(state: string): void {
    this.nextStateSnapshot = state
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve))
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  /** Holders occupying a slot on this computer, created on first use. */
  private holders(id: string): Set<string> {
    let holders = this.sessionHolders.get(id)
    if (!holders) {
      holders = new Set()
      this.sessionHolders.set(id, holders)
    }
    return holders
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://127.0.0.1`)
    const body = await readBody(req)
    this.requestHeaders.push(req.headers)
    for (const [name, value] of Object.entries(this.options.requireHeaders ?? {})) {
      if (req.headers[name] !== value) return reply(res, 403, { error: "edge refused" })
    }

    // Daemon-proxy route: mirrors the real controller's
    // `/v1/computers/:id/daemon/*` — gated by `X-Controller-Authorization` +
    // `X-Tenant-Id`, NOT the regular `Authorization` bearer (which belongs
    // to the box's own daemon and passes through untouched). Bypasses the
    // generic auth check below entirely, same as the real route.
    const daemonMatch = /^\/v1\/computers\/([^/]+)\/daemon(\/.*)?$/.exec(url.pathname)
    if (daemonMatch) {
      const id = decodeURIComponent(daemonMatch[1] as string)
      const ctrlAuth = req.headers["x-controller-authorization"]
      if (ctrlAuth !== `Bearer ${this.options.token}`) return reply(res, 401, { error: "unauthorized" })
      if (req.headers["x-tenant-id"] !== "tenant-a") {
        return reply(res, 403, { error: "missing X-Tenant-Id header" })
      }
      const daemonPath = (daemonMatch[2] ?? "/") + url.search
      this.daemonProxyRequests.push({
        id,
        path: daemonPath,
        method: req.method ?? "GET",
        headers: { ...req.headers },
      })
      return reply(res, 200, {
        echoPath: daemonPath,
        echoMethod: req.method ?? "GET",
        sawAuthorization: req.headers.authorization ?? null,
      })
    }

    // Auth: bearer + tenant header, exactly the real middleware's shape.
    const auth = req.headers.authorization ?? ""
    if (!/^Bearer /.test(auth) || auth.slice("Bearer ".length) !== this.options.token) {
      return reply(res, 401, { error: "unauthorized" })
    }
    if (req.headers["x-tenant-id"] !== "tenant-a") {
      return reply(res, 403, { error: "missing X-Tenant-Id header" })
    }

    if (url.pathname === "/v1/computers" && req.method === "POST") {
      const rawKey = req.headers["idempotency-key"]
      const idempotencyKey = typeof rawKey === "string" ? rawKey : undefined
      this.createIdempotencyKeys.push(idempotencyKey)
      if (idempotencyKey !== undefined && this.createdByIdempotencyKey.has(idempotencyKey)) {
        return reply(res, 201, this.createdByIdempotencyKey.get(idempotencyKey))
      }
      const refusalStatus = this.options.createStatus
      if (
        refusalStatus !== undefined &&
        (this.options.createRefusals === undefined || this.createRefusalsServed < this.options.createRefusals)
      ) {
        this.createRefusalsServed++
        const body = { error: this.options.createError ?? "failed", ...this.options.createErrorExtra }
        assertContract(errorResponseSchema, body)
        if (this.options.createRetryAfter !== undefined) res.setHeader("Retry-After", this.options.createRetryAfter)
        return reply(res, refusalStatus, body)
      }
      const parsed = JSON.parse(body) as Record<string, unknown>
      assertContract(createComputerRequestSchema, parsed)
      if (typeof parsed.egressIp === "string") this.createEgressAttempts.push(parsed.egressIp)
      const capacityReason =
        typeof parsed.egressIp === "string" ? this.options.capacityRefusedSlots?.[parsed.egressIp] : undefined
      if (capacityReason !== undefined) {
        const refusal = { error: "fleet-capacity", reason: capacityReason }
        assertContract(errorResponseSchema, refusal)
        return reply(res, 503, refusal)
      }
      if (typeof parsed.egressIp === "string" && this.options.dedicatedSlots?.includes(parsed.egressIp)) {
        const refusal = { error: "egress-slot-dedicated" }
        assertContract(errorResponseSchema, refusal)
        return reply(res, 409, refusal)
      }
      if (this.options.createDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, this.options.createDelayMs))
        // The client aborted while waiting: do not provision a box nobody
        // is left to reclaim.
        if (req.destroyed || res.destroyed) return
      }
      this.createBodies.push(parsed)
      const id = `cmp-${(this.nextId++).toString().padStart(3, "0")}`
      const state = this.nextStateSnapshot ?? this.lastCreateState
      this.nextStateSnapshot = undefined
      this.states.set(id, state)
      this.registeredSecrets.set(id, Object.values((parsed.env ?? {}) as Record<string, string>))
      this.maxSessions.set(id, typeof parsed.maxSessions === "number" ? parsed.maxSessions : 1)
      const namedSlot = this.options.egressPool?.find(slot => slot.id === parsed.egressIp)
      const reportedEgressIp = namedSlot ? { id: namedSlot.id, publicIp: namedSlot.publicIp } : this.options.egressIp
      const responseBody = {
        id,
        template: parsed.template,
        state,
        ports: this.options.publishedPorts ?? [],
        ...(reportedEgressIp !== undefined ? { egressIp: reportedEgressIp } : {}),
      }
      assertContract(createComputerResponseSchema, responseBody)
      if (idempotencyKey !== undefined) this.createdByIdempotencyKey.set(idempotencyKey, responseBody)
      this.options.onCreate?.(id)
      return reply(res, 201, responseBody)
    }

    if (url.pathname === "/v1/computers" && req.method === "GET") {
      // LIST every computer the controller holds - the orphan-gc surface.
      if (this.options.listStatus) {
        const body = { error: this.options.listError ?? "failed" }
        assertContract(errorResponseSchema, body)
        return reply(res, this.options.listStatus, body)
      }
      const computers = [...this.states.keys()].map((name) => ({
        name,
        state: this.states.get(name) ?? "unknown",
        sessions: this.sessions.get(name) ?? 0,
        ...this.options.listExtra,
      }))
      const responseBody = { computers }
      assertContract(computerListResponseSchema, responseBody)
      return reply(res, 200, responseBody)
    }

    if (url.pathname === "/v1/usage" && req.method === "GET") {
      if (this.options.usageStatus) {
        const body = { error: this.options.usageError ?? "failed" }
        assertContract(errorResponseSchema, body)
        return reply(res, this.options.usageStatus, body)
      }
      const from = url.searchParams.get("from") ?? undefined
      const to = url.searchParams.get("to") ?? undefined
      const endUser = url.searchParams.get("endUser") ?? undefined
      this.usageRequests.push({ from, to, endUser })
      const windows = (this.options.usageWindows ?? []).filter(
        (window) => endUser === undefined || window.endUser === endUser,
      )
      const usageTotals = windows.reduce(
        (acc, window) => ({
          activeSec: acc.activeSec + window.activeSec,
          vcpuSec: acc.vcpuSec + window.vcpuSec,
          gibSec: acc.gibSec + window.gibSec,
          costEur:
            acc.costEur === null || window.costEur === null
              ? null
              : acc.costEur + window.costEur,
        }),
        { activeSec: 0, vcpuSec: 0, gibSec: 0, costEur: 0 as number | null },
      )
      const responseBody = {
        from: from ?? "",
        to: to ?? "",
        windows,
        totals: { ...usageTotals, ...this.options.usageTotalsExtra },
        host: { unallocatedEur: this.options.usageUnallocatedEur ?? null },
      }
      assertContract(usageResponseSchema, responseBody)
      return reply(res, 200, responseBody)
    }

    if (url.pathname === "/v1/egress-pool" && req.method === "GET") {
      if (this.options.egressPool === undefined) {
        const refusal = { error: "egress-pool-disabled" }
        assertContract(errorResponseSchema, refusal)
        return reply(res, 400, refusal)
      }
      assertContract(egressPoolResponseSchema, this.options.egressPool)
      return reply(res, 200, this.options.egressPool)
    }

    if (url.pathname === "/v1/capacity" && req.method === "GET") {
      const body = this.options.capacity ?? {
        memoryMiB: { budget: 65_536, committed: 1_024, available: 64_512 },
        cpus: { budget: 32, committed: 1, available: 31 },
        computers: this.states.size,
      }
      assertContract(capacityResponseSchema, body)
      return reply(res, 200, body)
    }

    const computerMatch = /^\/v1\/computers\/([^/]+)/.exec(url.pathname)
    if (!computerMatch) return reply(res, 404, { error: "not found" })
    const id = decodeURIComponent(computerMatch[1] as string)

    if (req.method === "GET" && url.pathname === `/v1/computers/${productIdPath(computerMatch[1] as string)}`) {
      if (this.options.statusStatus) {
        const body = { error: this.options.statusError ?? "failed", ...this.options.statusErrorExtra }
        assertContract(errorResponseSchema, body)
        if (this.options.statusRetryAfter !== undefined) res.setHeader("Retry-After", this.options.statusRetryAfter)
        return reply(res, this.options.statusStatus, body)
      }
      if (this.options.statusNotFound || !this.states.has(id)) return reply(res, 404, { error: "not found" })
      const egressIp = this.egressIpByComputer.has(id)
        ? this.egressIpByComputer.get(id)
        : this.options.egressIp
      const responseBody = {
        name: id,
        state: this.states.get(id),
        ...(this.options.getOmitsPorts ? {} : { ports: this.options.publishedPorts ?? [] }),
        ...(egressIp !== undefined ? { egressIp } : {}),
        egress: [],
        pinsStale: false,
        pinsTtlSec: 21600,
      }
      assertContract(computerStatusSchema, responseBody)
      return reply(res, 200, responseBody)
    }
    if (url.pathname.endsWith("/attach") && req.method === "POST" && !this.options.noSessionRoutes) {
      const parsed = parseSessionBody(body)
      if (!parsed.ok) return reply(res, parsed.status, { error: parsed.error })
      this.attachBodies.push({ id, holder: parsed.body.holder })
      const held = this.sessions.get(id) ?? 0
      const max = this.maxSessions.get(id) ?? 1
      const holders = this.holders(id)
      if (parsed.body.holder !== undefined) {
        if (holders.has(parsed.body.holder)) {
          const attachBody = { sessions: held, maxSessions: max }
          assertContract(sessionsResponseSchema, attachBody)
          return reply(res, 200, attachBody)
        }
        if (held >= max) return reply(res, 409, { error: "session limit reached", sessions: held, maxSessions: max })
        holders.add(parsed.body.holder)
      } else if (held >= max) {
        return reply(res, 409, { error: "session limit reached", sessions: held, maxSessions: max })
      }
      this.sessions.set(id, held + 1)
      const countKey = `${id}:${parsed.body.holder ?? ""}`
      this.attachCounts.set(countKey, (this.attachCounts.get(countKey) ?? 0) + 1)
      const attachBody = { sessions: held + 1, maxSessions: max }
      assertContract(sessionsResponseSchema, attachBody)
      return reply(res, 200, attachBody)
    }
    if (url.pathname.endsWith("/detach") && req.method === "POST" && !this.options.noSessionRoutes) {
      const parsed = parseSessionBody(body)
      if (!parsed.ok) return reply(res, parsed.status, { error: parsed.error })
      this.detachBodies.push({ id, holder: parsed.body.holder })
      if (this.options.detachStatus) return reply(res, this.options.detachStatus, { error: "detach failed" })
      const held = this.sessions.get(id) ?? 0
      const holders = this.holders(id)
      if (parsed.body.holder !== undefined && !holders.has(parsed.body.holder)) {
        const noopBody = { sessions: held, maxSessions: this.maxSessions.get(id) ?? 1 }
        assertContract(sessionsResponseSchema, noopBody)
        return reply(res, 200, noopBody)
      }
      if (parsed.body.holder !== undefined) holders.delete(parsed.body.holder)
      const remaining = Math.max(held - 1, 0)
      this.sessions.set(id, remaining)
      const countKey = `${id}:${parsed.body.holder ?? ""}`
      this.detachCounts.set(countKey, (this.detachCounts.get(countKey) ?? 0) + 1)
      const detachBody = { sessions: remaining, maxSessions: this.maxSessions.get(id) ?? 1 }
      assertContract(sessionsResponseSchema, detachBody)
      return reply(res, 200, detachBody)
    }
    if (req.method === "DELETE") {
      const attached = this.sessions.get(id) ?? 0
      const force = url.searchParams.get("force") === "true"
      if (attached > 0 && !force) {
        return reply(res, 409, { error: "computer has attached sessions", sessions: attached })
      }
      this.removed.push(id)
      this.deletes.push({ id, force })
      this.states.delete(id)
      const deleteBody = { ok: true }
      assertContract(suspendResponseSchema, deleteBody)
      return reply(res, 200, deleteBody)
    }
    if (url.pathname.endsWith("/exec") && req.method === "POST") {
      if (this.options.execStatus) return reply(res, this.options.execStatus, { error: "exec failed" })
      const parsed = JSON.parse(body) as { argv: string[]; timeoutSec: number }
      assertContract(execRequestSchema, parsed)
      this.execs.push({ id, argv: parsed.argv, timeoutSec: parsed.timeoutSec })
      if (rejectsArgv(this.registeredSecrets.get(id) ?? [], parsed.argv).length > 0) {
        return reply(res, 400, { error: "argv contains a registered secret value" })
      }
      if (this.states.get(id) !== "running") return reply(res, 409, { error: "sandbox not running", state: this.states.get(id) })
      if (
        this.options.execTimeoutStatus !== undefined &&
        parsed.timeoutSec > (this.options.execTimeoutOverSec ?? 100)
      ) {
        return reply(res, this.options.execTimeoutStatus, { error: "exec timed out" })
      }
      const delayMs = this.options.execDelayMs?.(parsed.argv, parsed) ?? 0
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      const out = this.runExec(id, parsed.argv, parsed)
      assertContract(execResponseSchema, out)
      return reply(res, 200, out)
    }
    if (url.pathname.endsWith("/suspend")) {
      this.suspended.push(id)
      this.states.set(id, "stopped")
      this.options.onSuspend?.()
      const suspendBody = { ok: true, snapshot: `snap-${id}-0`, state: "stopped" }
      assertContract(suspendResponseSchema, suspendBody)
      return reply(res, 200, suspendBody)
    }
    if (url.pathname.endsWith("/resume")) {
      this.resumed.push(id)
      if (!this.states.has(id)) return reply(res, 404, { error: "not found" })
      // Restore into a NEW computer: the real controller's behaviour.
      const newId = `cmp-restored-${(this.nextId++).toString().padStart(3, "0")}`
      this.states.set(newId, "running")
      this.states.delete(id)
      if (this.options.egressIpAfterResume !== undefined) {
        this.egressIpByComputer.set(newId, this.options.egressIpAfterResume)
      }
      const resumeBody = { ok: true, id: newId, state: "running" }
      assertContract(resumeResponseSchema, resumeBody)
      return reply(res, 201, resumeBody)
    }
    if (url.pathname.endsWith("/fork")) return reply(res, 201, { id: `cmp-fork-${this.nextId++}`, tenantId: "tenant-a" })
    return reply(res, 404, { error: "not found" })
  }

  /** Simulate the detached transport's launch: the runner script was written
   *  via writeFile, so read the command back out of it and materialise the
   *  stdout/stderr/exit files the poll loop reads. */
  private runDetachedLaunch(
    id: string,
    argv: string[],
    parsed: { timeoutSec: number },
  ): { exitCode: number; stdout: string; stderr: string } | undefined {
    const script = argv[2] ?? ""
    if (!script.includes("setsid nohup")) return undefined
    const scriptPath = /setsid\s+nohup\s+bash\s+'([^']*)'/.exec(script)?.[1]
    if (scriptPath === undefined) return undefined
    const runner = this.fileSystem.get(scriptPath) ?? ""
    const command = /# __AP_COMMAND_START__\n([\s\S]*?)\n# __AP_COMMAND_END__/.exec(runner)?.[1] ?? ""
    const stdoutPath = /<\/dev\/null > '([^']*)'/.exec(script)?.[1]
    const stderrPath = /2> '([^']*)'/.exec(script)?.[1]
    const pidPath = /echo \$! > '([^']*)'/.exec(script)?.[1]
    const exitPath = /mv '[^']*' '([^']*)'/.exec(runner)?.[1]

    // Record the resolved command like a direct exec so existing tests that
    // look for the script text (npm i -g, a setup command) still see it.
    this.execs.push({ id, argv: ["/bin/bash", "-lc", command], timeoutSec: parsed.timeoutSec })

    // The backgrounded runner never starts: model what the launch's liveness
    // probe observes — no exit file, child gone, stderr on the wire, exit 1.
    if (this.options.detachedLaunchFails !== undefined) {
      return { exitCode: 1, stdout: "", stderr: this.options.detachedLaunchFails }
    }

    const outcome =
      this.options.execOutcome?.(["/bin/bash", "-lc", command], parsed) ??
      this.options.detachedOutcome?.(command) ?? {
        exitCode: 0,
        stdout: `ran-detached:${command.length}`,
        stderr: "",
      }

    if (pidPath !== undefined) this.fileSystem.set(pidPath, "4242\n")
    if (outcome === "pending") return { exitCode: 0, stdout: "started", stderr: "" }
    if (stdoutPath !== undefined) this.fileSystem.set(stdoutPath, outcome.stdout)
    if (stderrPath !== undefined) this.fileSystem.set(stderrPath, outcome.stderr)
    if (exitPath !== undefined) this.fileSystem.set(exitPath, String(outcome.exitCode))
    return { exitCode: 0, stdout: "started", stderr: "" }
  }

  /** Tiny in-box shell simulation so health probes / file IO flows work. */
  private runExec(id: string, argv: string[], parsed: { timeoutSec: number }): { exitCode: number; stdout: string; stderr: string } {
    const detached = this.runDetachedLaunch(id, argv, parsed)
    if (detached !== undefined) return detached
    const custom = this.options.execOutcome?.(argv, parsed)
    if (custom) return custom
    const script = argv[2] ?? ""
    if (script.includes("http://127.0.0.1") && !script.includes("agentproto serve")) {
      // Health probes: the daemon is considered DOWN until a serve command
      // ran (unless serveFixesHealth=false models a daemon that never comes
      // up — used by the reclaim test).
      const healthy = this.serveSeen && this.serveFixesHealth
      if (script.includes("done; exit 1")) {
        return { exitCode: healthy ? 0 : 1, stdout: "", stderr: "" }
      }
      return { exitCode: 0, stdout: healthy ? "ok" : "__down__", stderr: "" }
    }
    if (script.startsWith("test -f ") || script.startsWith("test -e ")) {
      const path = `"${script.replace(/'/g, "")}"` // unused; extract from quotes
      const match = /'([^']*)'/.exec(script)
      const target = match?.[1] ?? path
      return this.fileSystem.has(target) ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 65, stdout: "", stderr: "" }
    }
    if (script.includes("dd if=")) {
      const match = /dd if='([^']*)'/.exec(script)
      const content = match ? (this.fileSystem.get(match[1] as string) ?? "") : ""
      const skipMatch = /skip=(\d+)/.exec(script)
      const block = Number(skipMatch?.[1] ?? 0)
      const offset = block * 700_000
      if (script.includes("| wc -c")) {
        return { exitCode: 0, stdout: String(Math.max(0, content.length - offset)), stderr: "" }
      }
      const piece = content.slice(offset, offset + 700_000)
      const encoding = this.binaryPaths.has(match?.[1] ?? "") ? "latin1" : "utf8"
      return { exitCode: 0, stdout: Buffer.from(piece, encoding).toString("base64") + "\n", stderr: "" }
    }
    if (script.includes("base64 -d >> ")) {
      const match = />> '([^']*)'/.exec(script)
      const chunkMatch = /^printf %s '([^']*)'/.exec(script)
      const b64 = chunkMatch?.[1] ?? ""
      if (script.includes(": > ")) {
        const zeroMatch = /: > '([^']*)'/.exec(script)
        if (zeroMatch) {
          this.fileSystem.set(zeroMatch[1] as string, "")
          this.binaryPaths.delete(zeroMatch[1] as string)
        }
      }
      if (match) {
        const path = match[1] as string
        const bytes = Buffer.from(b64, "base64")
        if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) this.binaryPaths.add(path)
        const encoding = this.binaryPaths.has(path) ? "latin1" : "utf8"
        this.fileSystem.set(path, (this.fileSystem.get(path) ?? "") + bytes.toString(encoding))
      }
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    if (script.startsWith("cat ") && script.includes(".agentproto-daemon.origin")) {
      return this.daemonOrigin ? { exitCode: 0, stdout: this.daemonOrigin, stderr: "" } : { exitCode: 1, stdout: "", stderr: "" }
    }
    if (script.startsWith("cat ") && script.includes(".agentproto-daemon.token")) {
      return this.daemonToken ? { exitCode: 0, stdout: this.daemonToken, stderr: "" } : { exitCode: 1, stdout: "", stderr: "" }
    }
    if (script.includes("pkill -f")) {
      this.serveSeen = false
      this.killCount++
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    if (script.startsWith("mkdir -p") || script.startsWith(": > ") || script.includes("echo started")) {
      if (script.includes("agentproto serve")) {
        this.serveSeen = true
        this.serveCount++
        const origin = /--allow-origin '([^']*)'/.exec(script)
        this.daemonOrigin = origin?.[1]
        // The box makes the token itself; `cat` of the token file returns it.
        this.daemonToken = script.includes('> "$HOME/.agentproto-daemon.token"') ? randomUUID() : undefined
      }
      return { exitCode: 0, stdout: "started", stderr: "" }
    }
    if (script.includes("agentproto --version")) {
      return this.cliBaked
        ? { exitCode: 0, stdout: `agentproto ${this.bakedCliVersion} (d7c36672)\n`, stderr: "" }
        : { exitCode: 127, stdout: "", stderr: "agentproto: command not found" }
    }
    if (script.includes("# agentproto-baked-packages")) {
      return this.bakedPackagesFail
        ? { exitCode: 4, stdout: "", stderr: "" }
        : {
            exitCode: 0,
            stdout: Object.entries(this.bakedPackages).map(([name, version]) => `${name}\t${version}\n`).join(""),
            stderr: "",
          }
    }
    if (script.includes("npm i -g")) return { exitCode: 0, stdout: "", stderr: "" }
    // plain scripts (setupCommands, callers) echo their script hash — tests
    // shouldn't depend on real output
    return { exitCode: 0, stdout: `ran:${script.length}`, stderr: "" }
  }

  /** Models an image with the agentproto CLI already installed. */
  cliBaked = false
  bakedCliVersion = "1.26.0"
  /** npm packages baked next to the CLI (name -> version), as the in-box probe reports them. */
  bakedPackages: Record<string, string> = {}
  /** Make the in-box package probe fail (tree not found). */
  bakedPackagesFail = false
  daemonDown = false
  /** The --allow-origin recorded by the last serve command (the marker file). */
  daemonOrigin: string | undefined = undefined
  /** The auth token recorded by the last serve command (the token file). */
  daemonToken: string | undefined = undefined
  serveCount = 0
  killCount = 0
  /** Set once a serve command ran (models the box's own daemon state). */
  serveSeen = false
  /** Models a daemon that refuses to become healthy even after launch. */
  serveFixesHealth = true
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ""
    req.on("data", (c: Buffer) => (data += c.toString()))
    req.on("end", () => resolve(data))
  })
}

type ParsedSessionBody =
  | { ok: true; body: { holder?: string } }
  | { ok: false; status: 400; error: string }

/** A body-less attach/detach is the legacy `{}`; a body must match
 *  `attachRequestSchema` (the `holder` may be absent). A malformed body is
 *  a request error (400), never an exception escaping the handler. */
function parseSessionBody(body: string): ParsedSessionBody {
  if (body.trim() === "") return { ok: true, body: {} }
  try {
    const parsed: unknown = JSON.parse(body)
    return { ok: true, body: attachRequestSchema.parse(parsed) }
  } catch (err) {
    return { ok: false, status: 400, error: err instanceof Error ? err.message : "invalid session body" }
  }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader("Content-Type", "application/json")
  res.end(JSON.stringify(body))
}

/** path segment urlencoded-safe passthrough (fake ids are safe tokens) */
function productIdPath(segment: string): string {
  return segment
}
