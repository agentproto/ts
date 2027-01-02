/**
 * Self-hosted microVM "computer" `SandboxProvider` — talks to the computer
 * controller's HTTP API (`POST/GET /v1/computers...`) and mirrors the
 * `@agentproto/sandbox-e2b` boot flow inside a self-hosted box: ensure the
 * agentproto daemon is running on the computer (installing/updating the CLI
 * when it isn't already), expose the daemon's `/mcp` endpoint as `mcpUrl`,
 * and map the controller's lifecycle verbs onto the provider seams:
 *
 *   pause()  → POST /v1/computers/:id/suspend  (full snapshot + stop)
 *   resume   → POST /v1/computers/:id/resume   (restore; MAY rename — the
 *              controller rebuilds the computer under a NEW id, adopted
 *              transparently via an in-process alias map)
 *   stop()   → DELETE /v1/computers/:id        (rm + snapshot cleanup)
 *   connect  → GET id (404 ⇒ SandboxBoxGoneError), resume when suspended
 *   probe    → GET id (cheap liveness for `sandbox list`)
 *
 * SHARED SESSIONS: this provider declares `sharedSessions: true` —
 * descriptive metadata marking the box as advertised shareable; no runtime
 * behaviour reads the flag yet. `config.maxSessions` caps how many sessions
 * map onto one computer (default 1): it is forwarded at create so the
 * controller sizes the computer for it, and counted by the controller through
 * attach (boot, connect) and detach (pause, stop), so the cap holds across
 * processes. Against a controller without those routes the count stays
 * process-local.
 *
 * TOKENS: the controller service token travels only in the Authorization
 * header of this process's OWN calls to the controller — never in anything
 * handed back to a caller. The per-box daemon token is generated per boot,
 * written into the serve command executed IN the box (and a 0600 file
 * there, so a reconnect can read it back) and returned as
 * `BootedSandbox.token`/`authHeaders` for the host to authenticate with: in
 * `daemonRoute` mode that is the ONLY credential a caller ever sees —
 * `wrapBox` fronts the controller's daemon-proxy route with a local
 * loopback proxy (`local-daemon-proxy.ts`) that attaches the controller
 * bearer and any edge Access secret itself, so neither can end up in a
 * persisted session descriptor or a paste-ready `.mcp.json`. Neither token
 * is ever logged by this package, embedded in the create `env` payload, or
 * included in an error message (the client redacts the service token; this
 * file never puts a token into a message).
 */

import { randomUUID } from "node:crypto"
import type {
  BootedSandbox,
  SandboxBootOpts,
  SandboxEgressCoolingSlot,
  SandboxEgressHealthView,
  SandboxEgressSlot,
  SandboxExecOpts,
  SandboxExecResult,
  SandboxProbeResult,
  SandboxSpec,
  SandboxProvider,
  SandboxStatus,
  SandboxProviderBox,
  SandboxBox,
  SandboxUsageWindow,
} from "@agentproto/sandbox"
import {
  SandboxBoxGoneError,
  SandboxBootCancelledError,
  SandboxEgressAllCoolingError,
  daemonAuthConfigCommand,
} from "@agentproto/sandbox"
import {
  ComputerApiError,
  ComputerControllerClient,
  sanitizeExtraHeaders,
  type ComputerClientConfig,
} from "./client.js"
import { ComputerSandboxError, type ComputerSandboxErrorCode } from "./errors.js"
import { detachedExec, type DetachedExecIo } from "./detached-exec.js"
import { shQuote } from "./quote.js"
import { startLocalDaemonProxy, type LocalDaemonProxy } from "./local-daemon-proxy.js"
import type { ComputerListEntry, ComputerStatus, CreateComputerResponse, PortPublish } from "@agentproto/computer-api"

/** Controller states for `probe()`. A suspended computer reads back as `stopped`
 *  on current controllers, which is what gets reported. */
const COMPUTER_STATUS: ReadonlyMap<string, SandboxStatus> = new Map<string, SandboxStatus>([
  ["running", "running"],
  ["paused", "paused"],
  ["suspended", "paused"],
  ["stopped", "stopped"],
  ["crashed", "failed"],
  ["missing", "gone"],
])

/** `serve.ts`'s default port (`DEFAULT_MCP_URL` in `@agentproto/session-presets`). */
export const DEFAULT_PORT = 18790
const DEFAULT_WORKSPACE = "/home/user"
/** Tenant every computer is created under when config doesn't name one. */
export const DEFAULT_TENANT_ID = "agentproto"
export const DEFAULT_TEMPLATE = "agentproto-workstation"

/** Fallback Node heap for work in the box when its memory is unknown. A
 *  monorepo `pnpm install`/build on a 12 GB workstation dies at Node's ~4 GB
 *  default heap. When `config.memoryMiB` is known the heap is sized from it
 *  instead (see {@link boxNodeOptions}). */
const DEFAULT_BOX_NODE_OPTIONS = "--max-old-space-size=8192"
const BOX_HEAP_FLOOR_MB = 768
const BOX_HEAP_CAP_MB = 8192

/** Node heap flag sized to the box: 60% of its RAM, clamped to
 *  [768, 8192] MB so the heap stays below the box's memory reservation and
 *  leaves room for the daemon and build workers. Unknown memory falls back to
 *  {@link DEFAULT_BOX_NODE_OPTIONS}. */
function boxNodeOptions(memoryMiB: number | undefined): string {
  if (memoryMiB === undefined || memoryMiB <= 0) return DEFAULT_BOX_NODE_OPTIONS
  const heapMb = Math.min(BOX_HEAP_CAP_MB, Math.max(BOX_HEAP_FLOOR_MB, Math.floor(memoryMiB * 0.6)))
  return `--max-old-space-size=${heapMb}`
}

/** Descriptive daemon env (join self-report metadata): not secrets. The
 *  controller registers every create-time env value and refuses any exec whose
 *  argv contains one, so a short value such as `computer` would block the
 *  daemon start command (its `--allow-origin` host). These are handed to the
 *  daemon as exports in its start command instead of through create env. */
const DAEMON_ONLY_ENV_KEYS: ReadonlySet<string> = new Set([
  "AGENTPROTO_JOIN_NAME",
  "AGENTPROTO_JOIN_PROVIDER",
  "AGENTPROTO_JOIN_SANDBOX_ID",
  "AGENTPROTO_JOIN_LABELS",
])

const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

/** Controller-shapable env entry: valid key, value within the size cap and
 *  free of newlines / NUL. */
function isShapableEnv(key: string, value: unknown): value is string {
  return typeof value === "string" && ENV_KEY_RE.test(key) && value.length <= 4096 && !/[\r\n\0]/.test(value)
}

/** Split a boot env into the values sent in the create payload and the
 *  descriptive ones exported by the daemon start command. */
function splitBoxEnv(env: Record<string, string> | undefined): {
  createEnv: Record<string, string>
  daemonEnv: Record<string, string>
} {
  const createEnv: Record<string, string> = {}
  const daemonEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!isShapableEnv(k, v)) continue
    if (DAEMON_ONLY_ENV_KEYS.has(k)) daemonEnv[k] = v
    else createEnv[k] = v
  }
  return { createEnv, daemonEnv }
}

/** Layer the box's Node heap under a caller's env, matching
 *  `@agentproto/sandbox-e2b`'s merge semantics: a caller heap flag wins, a
 *  caller `NODE_OPTIONS` without one gets ours appended, and an empty value
 *  counts as absent. */
function withBoxNodeOptions(env: Record<string, string>, memoryMiB: number | undefined): void {
  const heap = boxNodeOptions(memoryMiB)
  const caller = env.NODE_OPTIONS
  if (caller === undefined || caller.trim() === "") env.NODE_OPTIONS = heap
  else if (!caller.includes("--max-old-space-size")) env.NODE_OPTIONS = `${caller} ${heap}`
}

/** Cap on one exec call: the controller accepts `timeoutSec ≤ 600`. */
const EXEC_TIMEOUT_MAX_SEC = 600
/** A caller that asks for a command timeout above this runs it through the
 *  detached transport, so no single controller request can outlive the 100
 *  second Cloudflare request cut. Short commands keep the one-shot path. */
const DETACHED_EXEC_THRESHOLD_MS = 90_000
const DEFAULT_WAIT_READY_TIMEOUT_MS = 120_000
const DAEMON_READY_TIMEOUT_MS = 30_000
/** Collect this snapshot only when a box reached `running` but the daemon
 *  never came up (or attach failed) and it is about to be destroyed. Commands
 *  run CONCURRENTLY, each capped, with one overall budget so teardown is never
 *  delayed beyond it. */
const BOOT_DIAGNOSTICS_TOTAL_MS = 20_000
const BOOT_DIAGNOSTICS_COMMAND_TIMEOUT_MS = 4_000
const BOOT_DIAGNOSTICS_MAX_CHARS = 4_096
/** One budget for the whole provider-side boot (create -> running -> daemon
 *  healthy -> attach), so a wedge in any phase fails in bounded time instead
 *  of hanging the caller indefinitely. */
const DEFAULT_BOOT_DEADLINE_MS = 300_000
/** Unshelving a host measured 568 s to ACTIVE plus the autoscaler cooldown
 *  (about 10 min 42 s from the first refusal, 2026-11-01): 12 min covers it. */
const DEFAULT_FLEET_CAPACITY_WAIT_MS = 12 * 60_000
const DEFAULT_FLEET_CAPACITY_RETRY_MS = 30_000
const MIN_FLEET_CAPACITY_RETRY_AFTER_MS = 1_000
const UPDATE_CLI_TIMEOUT_MS = 600_000
/** Base64 chunk size for writeFile chunks: ~6668 chars stays under the
 *  controller's 8192-character argv element cap. */
const WRITE_CHUNK_BASE64 = 6668
/** readFile output cap: the controller truncates a stream at 1 MiB, so read
 *  in ~700 KB raw chunks to stay under it after base64 encoding. */
const READ_CHUNK_RAW = 700_000

/** Per-computer session bookkeeping for THIS process (sharedSessions). */
const activeSessions = new Map<string, number>()
/** Controller-side session slots this process holds, per computer. */
const controllerSlots = new Map<string, number>()
/** Holder identities this process actually took a controller slot under.
 *  Scopes detach to OUR slot: a repeated detach (or a detach after the
 *  controller already released it) is a no-op, never a decrement that hides
 *  another session's still-held slot. */
const controllerHolders = new Map<string, Set<string>>()

// ── config ─────────────────────────────────────────────────────────────

interface ComputerSandboxConfig {
  /** Controller base URL. Overrides `COMPUTER_CONTROLLER_URL`. */
  controllerUrl?: string
  /** Bearer service token (secret). Overrides `COMPUTER_CONTROLLER_TOKEN`. */
  token?: string
  /** Tenant the computers are created under (`X-Tenant-Id`). */
  tenantId?: string
  /** Controller template id. Default `agentproto-workstation`. */
  template?: string
  cpus?: number
  memoryMiB?: number
  rootDiskMiB?: number
  /** Computer TTL seconds forwarded as the controller create body's `ttl`. */
  ttlSeconds?: number
  /** Egress allowlist forwarded as the create body's `egress.allow`. Entries
   *  are `"host"`, `"host:port"` (port defaults to 443) or `{ host, port? }`.
   *  The controller denies all egress (DNS included) when this is absent. */
  egress?: Array<{ host: string; port: number }>
  /** Egress IP selection forwarded as the create body's `egressIp` when not
   *  `"shared"`: `"auto"`, `"dedicated"`, or a 1-8 char lowercase alphanumeric
   *  pool slot id. Defaults to `"shared"`. Also read from spec-level
   *  `network.egressIp`; this config wins, and two different values are an
   *  error. */
  egressIp?: string
  /** How many sessions this process may map onto one computer. Default 1. */
  maxSessions?: number
  /**
   * When the LAST attached session stops, suspend the computer (full
   * snapshot + stop) instead of deleting it, so a later `connect()` resumes
   * the same box and its disk. Default false: the last session out removes
   * the computer, as before. A suspended box holds a snapshot on the host
   * until it is resumed or removed (`remove`, `force` for the gc).
   */
  retainOnLastStop?: boolean
  /**
   * Stable holder identity sent on attach/detach (the controller of PR
   * agentproto/ts "feat(sandbox-computer): send a stable session holder on
   * attach and relayed requests" makes a re-attach by the same holder
   * idempotent, so a daemon restart no longer hits the 409 session limit
   * against the slot its dead predecessor still held). Falls back to the
   * `AGENTPROTO_SESSION_ID` env var when this process runs inside a spawned
   * agent session; absent means the body-less legacy attach.
   */
  sessionHolder?: string
  /** Port the agentproto daemon listens on inside the computer. Default 18790. */
  port?: number
  /** `--workspace` passed to `agentproto serve`. Default `/home/user`. */
  workspace?: string
  /**
   * Public URL template for reaching a computer's ports, containing a
   * `{port}` (and optionally `{id}`) placeholder, e.g.
   * `http://gate.internal:{port}/computers/{id}`. `{hostPort}` is the host
   * port the controller published for that guest port (create response
   * `ports`), e.g. `http://127.0.0.1:{hostPort}` through an ssh forward of
   * the published port range. Default:
   * `http://<computer-name>:<port>` — the microVM is assumed addressable by
   * its generated name from the network this process lives on. Set this when
   * computers sit behind an edge/proxy instead. Optional: in `daemonRoute`
   * mode it is not needed, and supplying both is rejected as a conflicting
   * configuration (see `daemonRoute`).
   */
  gatewayUrl?: string
  /**
   * Reach each computer's daemon THROUGH the controller instead of a
   * per-port gateway: `gatewayUrl` defaults to
   * `<controllerUrl>/v1/computers/{id}/daemon`, and the controller credential
   * and tenant travel as `X-Controller-Authorization` / `X-Tenant-Id`
   * alongside the daemon's own `Authorization`. `gatewayUrl` is not required
   * in this mode; supplying an explicit `gatewayUrl` too is rejected with a
   * clear error rather than silently picking one route. Env:
   * `COMPUTER_DAEMON_ROUTE=1`.
   */
  daemonRoute?: boolean
  /**
   * Extra headers sent on every controller call (and, in `daemonRoute` mode,
   * on every daemon call), e.g. the credentials an edge proxy in front of the
   * controller requires. Treated as secrets: never logged, redacted from
   * errors. Merged over `COMPUTER_EXTRA_HEADERS` (a JSON object) and the
   * `COMPUTER_ACCESS_CLIENT_ID` / `COMPUTER_ACCESS_CLIENT_SECRET` pair, which
   * map to `CF-Access-Client-Id` / `CF-Access-Client-Secret`.
   */
  extraHeaders?: Record<string, string>
  /** Run `npm i -g @agentproto/cli@<cliVersion>` before starting the daemon
   *  when the health probe finds it not already up. Default true. */
  updateCliOnBoot?: boolean
  /** CLI version pin for the on-boot install. Default `@latest`. A baked CLI
   *  already satisfies `latest` (the image refresh keeps it current); an exact
   *  version must equal the baked one, anything else installs. */
  cliVersion?: string
  /** Extra npm specs installed globally ALONGSIDE the CLI update (single
   *  `npm i -g`) — e.g. the adapter about to be spawned. Ignored when
   *  `updateCliOnBoot` is false. */
  installPackages?: string[]
  /** Always run the on-boot `npm i -g`, even when the image already carries a
   *  CLI and every `installPackages` entry that satisfies the request (see
   *  `cliVersion`). Default false. Env: `COMPUTER_FORCE_INSTALL=1`. */
  forceInstall?: boolean
  /** Extra setup commands run (idempotent required) before the start. */
  setupCommands?: string[]
  /** How long to wait for the computer to reach `running` after create/resume. */
  waitReadyTimeoutMs?: number
  /** How long to wait for the daemon health probe after starting it. */
  daemonReadyTimeoutMs?: number
  /** One deadline for the WHOLE provider boot (create, running, daemon healthy,
   *  attach). Default 5 minutes. On expiry the boot fails with a
   *  `sandbox_boot_timeout` typed error naming the phase it was stuck in. */
  bootDeadlineMs?: number
  /**
   * How long a create answered `503 fleet-capacity` keeps being retried while
   * the fleet frees or wakes a host (a shelved host takes about 10 min to come
   * back). Default 12 minutes; 0 fails on the first refusal. Time spent
   * waiting here does not count against `bootDeadlineMs`. Every retry reuses
   * one `Idempotency-Key`, so a replayed create never makes a second box.
   */
  fleetCapacityWaitMs?: number
  /** Wait between two fleet-capacity retries when the refusal carries no
   *  `Retry-After`. Default 30 s. */
  fleetCapacityRetryMs?: number
  /** Internal: headers added to `authHeaders` in `daemonRoute` mode. */
  routeHeaders?: Record<string, string>
}

function parseEgress(value: unknown): Array<{ host: string; port: number }> | undefined {
  if (!Array.isArray(value)) return undefined
  const rules: Array<{ host: string; port: number }> = []
  for (const entry of value) {
    let host: string | undefined
    let port = 443
    if (typeof entry === "string") {
      const m = /^(.+?)(?::(\d{1,5}))?$/.exec(entry.trim())
      host = m?.[1]
      if (m?.[2]) port = Number(m[2])
    } else if (entry && typeof entry === "object") {
      const e = entry as Record<string, unknown>
      host = typeof e.host === "string" ? e.host.trim() : undefined
      if (typeof e.port === "number" && Number.isInteger(e.port)) port = e.port
    }
    if (host) rules.push({ host, port })
  }
  return rules.length > 0 ? rules : undefined
}

const TRUTHY = new Set(["1", "true", "on", "yes"])
const EGRESS_IP_KEYWORDS = new Set(["shared", "auto", "dedicated"])
const EGRESS_IP_SLOT_RE = /^[a-z0-9]{1,8}$/

function isEgressIp(value: string): boolean {
  return EGRESS_IP_KEYWORDS.has(value) || EGRESS_IP_SLOT_RE.test(value)
}

/** Validate an `egressIp` value from config or the spec's network block. An
 *  invalid value is rejected before any controller call. */
function readEgressIpOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !isEgressIp(value)) {
    throw new Error(
      `computer sandbox: invalid ${source} ${JSON.stringify(value)}; expected "shared", "auto", ` +
        `"dedicated", or a 1-8 character lowercase alphanumeric pool slot id`,
    )
  }
  return value
}

function envExtraHeaders(): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = process.env.COMPUTER_EXTRA_HEADERS
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v
      }
    } catch {
      // A malformed value is ignored rather than echoed: it may hold a secret.
    }
  }
  const id = process.env.COMPUTER_ACCESS_CLIENT_ID
  const secret = process.env.COMPUTER_ACCESS_CLIENT_SECRET
  if (id && secret) {
    out["CF-Access-Client-Id"] = id
    out["CF-Access-Client-Secret"] = secret
  }
  return out
}

/** A holder id the controller will accept: 1..128 chars, single line. An
 *  overlong or control-character value is dropped (legacy attach), never
 *  forwarded: the controller would 400 the whole call. */
function validHolder(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (value.length === 0 || value.length > 128 || /[\r\n\0]/.test(value)) return undefined
  return value
}

/** Resolve the holder identity for attach/detach: explicit config wins,
 *  then the `AGENTPROTO_SESSION_ID` env var this process was spawned with
 *  (the session id of the agentproto daemon behind the provider). */
function resolveSessionHolder(config: Record<string, unknown>): string | undefined {
  return validHolder(
    typeof config.sessionHolder === "string" ? config.sessionHolder : process.env.AGENTPROTO_SESSION_ID,
  )
}

function readComputerConfig(spec: SandboxSpec): ComputerSandboxConfig {
  const config = (spec.config ?? {}) as Record<string, unknown>
  const int = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined)
  const configEgressIp = readEgressIpOption(config.egressIp, "config.egressIp")
  const specEgressIp = readEgressIpOption(spec.network?.egressIp, "network.egressIp")
  // The schema defaults `network.egressIp` to "shared", so a parsed manifest
  // carries it even when the author never set it: "shared" is absent for
  // conflict resolution. Any explicit config value (including "shared") wins.
  const specSelection = specEgressIp === "shared" ? undefined : specEgressIp
  if (
    configEgressIp !== undefined &&
    configEgressIp !== "shared" &&
    specSelection !== undefined &&
    configEgressIp !== specSelection
  ) {
    throw new Error(
      `computer sandbox: conflicting egressIp values; config.egressIp is "${configEgressIp}" but ` +
        `network.egressIp is "${specSelection}". Set only one, or make them identical.`,
    )
  }
  return {
    controllerUrl: str(config.controllerUrl),
    token: str(config.token),
    tenantId: str(config.tenantId),
    template: str(config.template),
    cpus: int(config.cpus),
    memoryMiB: int(config.memoryMiB),
    rootDiskMiB: int(config.rootDiskMiB),
    ttlSeconds: int(config.ttlSeconds),
    egress: parseEgress(config.egress),
    egressIp: configEgressIp ?? specEgressIp,
    maxSessions: int(config.maxSessions),
    retainOnLastStop: config.retainOnLastStop === true ? true : undefined,
    sessionHolder: resolveSessionHolder(config),
    port: int(config.port),
    workspace: str(config.workspace),
    gatewayUrl: str(config.gatewayUrl) ?? str(process.env.COMPUTER_GATEWAY_URL),
    daemonRoute:
      typeof config.daemonRoute === "boolean"
        ? config.daemonRoute
        : TRUTHY.has((process.env.COMPUTER_DAEMON_ROUTE ?? "").toLowerCase()),
    extraHeaders: sanitizeExtraHeaders({
      ...envExtraHeaders(),
      ...(config.extraHeaders && typeof config.extraHeaders === "object"
        ? (config.extraHeaders as Record<string, string>)
        : {}),
    }),
    updateCliOnBoot: typeof config.updateCliOnBoot === "boolean" ? config.updateCliOnBoot : undefined,
    cliVersion: str(config.cliVersion),
    forceInstall:
      typeof config.forceInstall === "boolean"
        ? config.forceInstall
        : TRUTHY.has((process.env.COMPUTER_FORCE_INSTALL ?? "").toLowerCase()),
    installPackages: Array.isArray(config.installPackages)
      ? config.installPackages.filter((p): p is string => typeof p === "string" && p.length > 0)
      : undefined,
    setupCommands: Array.isArray(config.setupCommands)
      ? config.setupCommands.filter((c): c is string => typeof c === "string" && c.length > 0)
      : undefined,
    waitReadyTimeoutMs: int(config.waitReadyTimeoutMs),
    daemonReadyTimeoutMs: int(config.daemonReadyTimeoutMs),
    bootDeadlineMs: int(config.bootDeadlineMs),
    fleetCapacityWaitMs: int(config.fleetCapacityWaitMs),
    fleetCapacityRetryMs: int(config.fleetCapacityRetryMs),
  }
}

const CONTROLLER_ERROR_CODES: Record<string, ComputerSandboxErrorCode> = {
  "egress-pool-disabled": "sandbox_egress_pool_unavailable",
  "egress-pool-exhausted": "sandbox_egress_pool_exhausted",
  "egress-slot-dedicated": "sandbox_egress_slot_dedicated",
  "egress-pool-unknown": "sandbox_egress_slot_unknown",
  "host-capacity": "sandbox_capacity",
  "fleet-capacity": "sandbox_fleet_capacity",
  "tenant-running-cap": "sandbox_tenant_running_cap",
  "end-user-cap": "sandbox_end_user_cap",
  "fleet-tenant-cap": "sandbox_fleet_tenant_cap",
}

/** Human wording for the capacity codes that have no per-resource detail. */
const CAPACITY_REFUSAL_LABELS: Partial<Record<ComputerSandboxErrorCode, string>> = {
  sandbox_fleet_capacity: "fleet capacity exhausted",
  sandbox_tenant_running_cap: "tenant running-computer cap reached",
  sandbox_end_user_cap: "end-user computer cap reached",
  sandbox_fleet_tenant_cap: "fleet tenant computer cap reached",
}

/** Unit suffix for a resource's amounts, when the controller named one we
 *  know. Unknown resources stay unitless rather than guessing. */
function amountUnit(resource: string | undefined): string {
  if (resource === "memory") return " MiB"
  if (resource === "cpus") return " cpus"
  return ""
}

/** The tenant's TOTAL budget for the refused resource: the error's own
 *  `budget`/`total` field when present, else `GET /v1/capacity`. Undefined
 *  when neither answer exists (or the capacity probe fails), in which case
 *  the caller keeps the ordinary retryable capacity error. */
async function tenantBudget(client: ComputerControllerClient, err: ComputerApiError): Promise<number | undefined> {
  if (err.budget !== undefined) return err.budget
  if (err.resource !== "memory" && err.resource !== "cpus") return undefined
  try {
    const capacity = await client.getCapacity()
    return err.resource === "memory" ? capacity.memoryMiB.budget : capacity.cpus.budget
  } catch {
    return undefined
  }
}

/** Map a controller's machine error code to the provider's typed error.
 *  Unknown errors are returned unchanged so existing handling/messages stay
 *  intact. Messages are built here from controller status/code and capacity
 *  numbers only — never from the service token (the client already redacts
 *  it from its own message). */
async function mapControllerError(err: unknown, client?: ComputerControllerClient): Promise<unknown> {
  if (!(err instanceof ComputerApiError) || err.code === undefined) return err
  const code = CONTROLLER_ERROR_CODES[err.code]
  if (code === undefined) return err

  if (code === "sandbox_capacity") {
    // The controller's `resource` is not part of the stable contract: only
    // the two values it actually sizes ("memory" and "cpus") are usable in a
    // message; anything else is reported as unknown.
    const resource = err.resource === "memory" || err.resource === "cpus" ? err.resource : "unknown"
    const unit = amountUnit(err.resource)
    // A request ABOVE the tenant's whole budget can never fit, no matter how
    // much frees up: say so instead of handing back a retry hint that is
    // false. Only when both numbers are known; a failed capacity probe
    // (client absent) falls through to the ordinary retryable error.
    if (client !== undefined && err.requested !== undefined) {
      const budget = await tenantBudget(client, err)
      if (budget !== undefined && err.requested > budget) {
        return new ComputerSandboxError(
          "sandbox_capacity_exceeds_budget",
          `computer sandbox: requested ${err.requested}${unit} exceeds the tenant budget ` +
            `${budget}${unit}; this can never fit`,
          {
            status: err.status,
            resource: err.resource,
            requested: err.requested,
            available: err.available,
            budget,
          },
        )
      }
    }
    const amounts =
      err.requested !== undefined || err.available !== undefined
        ? ` (requested ${err.requested ?? "unknown"}, available ${err.available ?? "unknown"})`
        : ""
    const retry =
      err.retryAfterMs !== undefined
        ? `; retry after ${Math.ceil(err.retryAfterMs / 1000)}s`
        : ""
    return new ComputerSandboxError(
      code,
      `computer sandbox: host capacity exhausted for resource "${resource}"${amounts}${retry}`,
      {
        status: err.status,
        resource: err.resource,
        requested: err.requested,
        available: err.available,
        retryAfterMs: err.retryAfterMs,
      },
    )
  }

  const label = CAPACITY_REFUSAL_LABELS[code]
  if (label !== undefined) {
    const cap = err.cap !== undefined ? ` (cap ${err.cap})` : ""
    const retry =
      err.retryAfterMs !== undefined
        ? `; retry after ${Math.ceil(err.retryAfterMs / 1000)}s`
        : ""
    const why = code === "sandbox_fleet_capacity" && err.reason !== undefined ? ` (reason: ${err.reason})` : ""
    return new ComputerSandboxError(
      code,
      `computer sandbox: ${label}${why}${cap}${retry}`,
      {
        status: err.status,
        resource: err.resource,
        requested: err.requested,
        available: err.available,
        budget: err.budget,
        cap: err.cap,
        retryAfterMs: err.retryAfterMs,
      },
    )
  }

  return new ComputerSandboxError(
    code,
    `computer sandbox: controller rejected egress selection (HTTP ${err.status}, "${err.code}")`,
    { status: err.status },
  )
}

/** Build a client from config + environment. The token comes from spec
 *  config, else `COMPUTER_CONTROLLER_TOKEN` (which the runtime's provider
 *  registry fills from the stored credential ref, exactly like e2b/Box). */
function resolveClientConfig(spec: SandboxSpec, config: ComputerSandboxConfig): ComputerClientConfig {
  const baseUrl = config.controllerUrl ?? process.env.COMPUTER_CONTROLLER_URL
  const token = config.token ?? process.env.COMPUTER_CONTROLLER_TOKEN
  if (!baseUrl) throw new Error("computer sandbox: missing controllerUrl (config or COMPUTER_CONTROLLER_URL env)")
  if (!token) throw new Error("computer sandbox: missing controller token (config or COMPUTER_CONTROLLER_TOKEN env)")
  return {
    baseUrl,
    token,
    tenantId: config.tenantId ?? process.env.COMPUTER_TENANT_ID ?? DEFAULT_TENANT_ID,
    ...(config.extraHeaders && Object.keys(config.extraHeaders).length > 0
      ? { extraHeaders: config.extraHeaders }
      : {}),
  }
}

/** In `daemonRoute` mode, point the gateway at the controller's daemon
 *  route and compute the headers every call against it must carry.
 *  `gatewayUrl` is optional here (there is nothing to configure: the route
 *  comes from `controllerUrl`). Supplying both is a contradiction — a
 *  `gatewayUrl` means a direct network path to the box, with no controller
 *  credential on daemon calls — so it is rejected instead of silently
 *  picking one. `routeHeaders` being set is `wrapBox`'s signal to put a
 *  LOCAL loopback proxy in front of that URL instead of handing the real
 *  one — with the controller credential — to the caller; see
 *  `local-daemon-proxy.ts`. Identity otherwise. */
function applyDaemonRoute(config: ComputerSandboxConfig, client: ComputerClientConfig): ComputerSandboxConfig {
  if (!config.daemonRoute) return config
  if (config.gatewayUrl) {
    throw new Error(
      'computer sandbox: config.gatewayUrl and config.daemonRoute are mutually exclusive; ' +
        'remove config.gatewayUrl (or COMPUTER_GATEWAY_URL) when daemonRoute is enabled',
    )
  }
  return {
    ...config,
    gatewayUrl: `${client.baseUrl.replace(/\/+$/, "")}/v1/computers/{id}/daemon`,
    routeHeaders: {
      ...sanitizeExtraHeaders(client.extraHeaders),
      "X-Controller-Authorization": `Bearer ${client.token}`,
      "X-Tenant-Id": client.tenantId,
      // Holder identity on every relayed request: the controller's proxy
      // attributes the activity to this holder's session slot, keeping the
      // slot's lease alive while this daemon talks. Dropped from the map
      // (no header) when no holder resolved.
      ...(config.sessionHolder !== undefined
        ? { "X-Computer-Session-Holder": config.sessionHolder }
        : {}),
    },
  }
}

// ── shell building ────────────────────────────────────────────────────
// The controller's exec endpoint takes an argv array (no shell string), with
// a per-element 8192-char cap and synchronous execution — every long-lived
// process is therefore started detached via `nohup … &` inside one bash -lc.

export { shQuote } from "./quote.js"

/** Computers run as an unprivileged user with no sudo, so a global npm install
 *  must target a user-writable prefix, and the serve script must find the CLI
 *  there (it shadows any CLI baked into the template). */
export const USER_BIN_PATH_EXPORT = `export PATH="$HOME/.local/bin:$PATH"; `

/** Log path for the in-box daemon. Computers run as uid 1000 and /var/log is
 *  root-owned, so the log must live under the user's home. */
export const DAEMON_LOG_PATH = "$HOME/.agentproto-daemon.log"
/** Records the `--allow-origin` the provider started the daemon with, so a
 *  reconnect can tell a stale origin (host port changed) from a current one. */
export const DAEMON_ORIGIN_PATH = "$HOME/.agentproto-daemon.origin"
/** The daemon's auth token, kept (0600) inside the box so a reconnect from
 *  a fresh host process can present it. It never leaves the box except in the
 *  returned `BootedSandbox.token`. */
export const DAEMON_TOKEN_PATH = "$HOME/.agentproto-daemon.token"

/** The `agentproto serve` boot script: a detached (nohup … &) daemon that
 *  outlives the synchronous exec call, logging to DAEMON_LOG_PATH so a failed
 *  boot can be diagnosed in-box. The token lives ONLY in this script. */
export function buildServeCommand(opts: {
  port: number
  workspace: string
  allowOrigin?: string
}): string {
  return serveCommand(opts, {})
}

/** Internal: `buildServeCommand` plus the descriptive join metadata. The
 *  values are placed in the exec command line, so they must never be secrets:
 *  only the names in `DAEMON_ONLY_ENV_KEYS` are exported, anything else is
 *  dropped. Credentials belong in the create env. */
function serveCommand(
  opts: { port: number; workspace: string; allowOrigin?: string },
  daemonEnv: Record<string, string>,
): string {
  const safeEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(daemonEnv)) if (DAEMON_ONLY_ENV_KEYS.has(k)) safeEnv[k] = v
  const origin = opts.allowOrigin ? ` --allow-origin ${shQuote(opts.allowOrigin)}` : ""
  const marker = opts.allowOrigin ? `printf %s ${shQuote(opts.allowOrigin)} > "${DAEMON_ORIGIN_PATH}"; ` : ""
  // The token is made in the box and read back from its file: no command holds it.
  const tokenFile =
    `umask 077; node -e "process.stdout.write(require('crypto').randomUUID())" ` +
    `> "${DAEMON_TOKEN_PATH}" || exit 1; `
  const authConfig =
    `AGENTPROTO_AUTH_TOKEN="$(cat "${DAEMON_TOKEN_PATH}")" ` +
    `${daemonAuthConfigCommand("AGENTPROTO_AUTH_TOKEN")} || exit 1; `
  const envPrefix = inlineEnv(safeEnv)
  return (
    USER_BIN_PATH_EXPORT +
    (envPrefix ? `${envPrefix} ` : "") +
    marker +
    tokenFile +
    authConfig +
    `nohup agentproto serve --port ${opts.port} --bind 0.0.0.0` +
    ` --workspace ${shQuote(opts.workspace)}${origin}` +
    ` </dev/null > "${DAEMON_LOG_PATH}" 2>&1 & echo started`
  )
}

export function buildHealthCommand(port: number): string {
  return `curl -sf -m 4 http://127.0.0.1:${port}/health 2>/dev/null || echo __down__`
}

export function buildWaitHealthyCommand(port: number, attemptSeconds: number): string {
  return (
    `for i in $(seq 1 ${Math.max(1, attemptSeconds)}); do ` +
    `curl -sf -m 2 http://127.0.0.1:${port}/health >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`
  )
}

function inlineEnv(env: Record<string, string> | undefined): string {
  if (!env) return ""
  // Same shape gate the create payload uses (controller-validated): reject
  // malformed keys / overlong or newline-carrying values before they reach
  // the shell.
  const envKeyRe = /^[A-Z_][A-Z0-9_]{0,63}$/
  return Object.entries(env)
    .filter(([k, v]) => envKeyRe.test(k) && v.length <= 4096 && !/[\r\n\0]/.test(v))
    .map(([k, v]) => `export ${k}=${shQuote(v)};`)
    .join(" ")
}

/** Compose one `/bin/bash -lc` argv array from a script, a cwd and per-exec env. */
export function bashArgv(script: string, cwd?: string, env?: Record<string, string>): string[] {
  const cdPrefix = cwd ? `cd ${shQuote(cwd)} || exit 64; ` : ""
  const envPrefix = inlineEnv(env)
  return ["/bin/bash", "-lc", `${envPrefix}${envPrefix ? " " : ""}${cdPrefix}${script}`]
}

// ── shared-session bookkeeping ────────────────────────────────────────

/** Attach a session to `sandboxId`, honouring `maxSessions` (default 1).
 *  Returns false when the box is full — callers surface "attach to the
 *  existing session instead". */
function acquireSessionSlot(sandboxId: string, maxSessions: number): boolean {
  const held = activeSessions.get(sandboxId) ?? 0
  if (held >= maxSessions) return false
  activeSessions.set(sandboxId, held + 1)
  return true
}

function releaseSessionSlot(sandboxId: string): void {
  const held = activeSessions.get(sandboxId) ?? 0
  if (held <= 1) activeSessions.delete(sandboxId)
  else activeSessions.set(sandboxId, held - 1)
}

/** Take a controller-held session slot. A controller without the attach
 *  route (404) is tolerated: the process-local count still applies. The
 *  holder, when resolved, makes a controller that tracks holders treat the
 *  attach as idempotent for that holder (a restarted daemon re-attaches
 *  onto the slot its dead predecessor still held). */
async function attachController(
  client: ComputerControllerClient,
  id: string,
  holder: string | undefined,
): Promise<void> {
  try {
    await client.attach(id, holder !== undefined ? { holder } : {})
    if (holder !== undefined) {
      let holders = controllerHolders.get(id)
      if (!holders) {
        holders = new Set()
        controllerHolders.set(id, holders)
      }
      // A same-holder re-attach is idempotent on the controller: it answers
      // 200 without taking a second slot, so it must not count twice here.
      if (holders.has(holder)) return
      holders.add(holder)
    }
    controllerSlots.set(id, (controllerSlots.get(id) ?? 0) + 1)
  } catch (err) {
    if (err instanceof ComputerApiError && err.status === 404) return
    throw err
  }
}

/** Release one of this process's controller-side slots. Returns the sessions
 *  still attached, 0 when no slot was held, or undefined when the controller
 *  could not answer. The holder scopes the release to that holder's slot on
 *  a controller that tracks holders (an unknown holder is a no-op there). */
async function detachController(
  client: ComputerControllerClient,
  id: string,
  holder: string | undefined,
): Promise<number | undefined> {
  const held = controllerSlots.get(id) ?? 0
  if (held === 0) return 0
  const holders = controllerHolders.get(id)
  // This process no longer holds THIS holder's slot (already detached, or
  // never ours): report what we still track instead of decrementing again,
  // which would misreport another session's slot as released.
  if (holder !== undefined && !holders?.has(holder)) return held
  let remaining: number
  try {
    remaining = (await client.detach(id, holder !== undefined ? { holder } : {})).sessions ?? 0
  } catch {
    // The slot stays counted so a retried stop detaches it again.
    return undefined
  }
  if (holder !== undefined) holders?.delete(holder)
  const now = controllerSlots.get(id) ?? 0
  if (now <= 1) {
    controllerSlots.delete(id)
    controllerHolders.delete(id)
  } else {
    controllerSlots.set(id, now - 1)
  }
  return remaining
}

// ── fork identity bookkeeping ─────────────────────────────────────────
// Resume can rebuild a computer under a NEW generated name (full restore
// into a fresh unit). Map old → new within this process so probe()/exec on
// the originally-known id keep working instead of reading a phantom 404.

const idAliases = new Map<string, string>()

/**
 * Resolved controller creds per live computer id, captured from the spec
 * config at boot/connect. `probe` has no spec surface (contract takes only
 * the sandbox id), so it reuses the config the box was booted with — falling
 * back to `COMPUTER_CONTROLLER_*` env when this process never booted the
 * box (e.g. after an adapter restart).
 */
const probeClientConfigs = new Map<string, ComputerClientConfig>()

export function resolveAlias(sandboxId: string): string {
  let current = sandboxId
  const seen = new Set<string>()
  while (idAliases.has(current) && !seen.has(current)) {
    seen.add(current)
    current = idAliases.get(current) as string
  }
  return current
}

/** Throw when the caller killed the session while this boot is in flight.
 *  Checked between phases, never mid-request: a create already in flight is
 *  allowed to resolve so its box id is known and can be reclaimed. */
function throwIfBootCancelled(signal: AbortSignal | undefined, sandboxId?: string): void {
  if (signal?.aborted) throw new SandboxBootCancelledError("sandbox boot cancelled", sandboxId)
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Sleep that ends early, throwing the boot-cancelled error, when `signal`
 *  aborts. */
async function cancellableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  throwIfBootCancelled(signal)
  if (signal === undefined) return sleep(ms)
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new SandboxBootCancelledError("sandbox boot cancelled"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function formatSeconds(ms: number): string {
  return `${Math.ceil(ms / 1000)}s`
}

/** URL for reaching `port` on a computer: the gateway template with
 *  `{port}`/`{id}`/`{hostPort}` substituted, else the computer's own
 *  generated name — the default assumes the box network is addressable by
 *  name from this process's network; override with `config.gatewayUrl`.
 *  `{hostPort}` needs the controller to have published `port`. */
export function boxUrl(id: string, port: number, gatewayUrl?: string, published: readonly PortPublish[] = []): string {
  if (gatewayUrl) {
    let url = gatewayUrl.replace(/\{port\}/g, String(port)).replace(/\{id\}/g, id)
    if (url.includes("{hostPort}")) {
      const hit = published.find((p) => p.guest === port)
      if (!hit) {
        throw new Error(
          `@agentproto/sandbox-computer: gatewayUrl uses {hostPort} but the controller published no host port ` +
            `for guest port ${port} on computer "${id}" (published: ${JSON.stringify(published)})`,
        )
      }
      url = url.replace(/\{hostPort\}/g, String(hit.host))
    }
    return url
  }
  return `http://${id}:${port}`
}

/** One controller GET — `{alive:false}` on 404, otherwise the state. */
async function probeComputer(sandboxId: string, clientConfig: ComputerClientConfig): Promise<SandboxProbeResult> {
  const status = await new ComputerControllerClient(clientConfig).getComputer(sandboxId)
  if (status === null) return { alive: false, status: "gone" }
  const normalized = COMPUTER_STATUS.get(status.state)
  return { alive: true, ...(normalized ? { status: normalized } : {}), state: status.state }
}

// ── the provider ──────────────────────────────────────────────────────

export const computerSandboxProvider: SandboxProvider = {
  async boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const base = readComputerConfig(spec)
    const clientConfig = resolveClientConfig(spec, base)
    const config = applyDaemonRoute(base, clientConfig)
    const client = new ComputerControllerClient(clientConfig)
    let booted: BootedSandbox
    try {
      booted = await bootOnClient(client, spec, config, opts)
    } catch (err) {
      throw await mapControllerError(err, client)
    }
    probeClientConfigs.set(booted.sandboxId, clientConfig)
    return booted
  },

  async connect(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const base = readComputerConfig(spec)
    const clientConfig = resolveClientConfig(spec, base)
    const config = applyDaemonRoute(base, clientConfig)
    const client = new ComputerControllerClient(clientConfig)
    let booted: BootedSandbox
    try {
      booted = await connectOnClient(client, sandboxId, spec, config, opts)
    } catch (err) {
      throw await mapControllerError(err, client)
    }
    probeClientConfigs.set(booted.sandboxId, clientConfig)
    return booted
  },

  /** Open a running box for a one-shot exec. Unlike `connect()`, this takes
   *  no session slot and never probes, restarts or re-tokens the in-box
   *  daemon, so it is safe while a session holds the box. */
  async connectForExec(sandboxId: string, spec: SandboxSpec, _opts: SandboxBootOpts): Promise<BootedSandbox> {
    const base = readComputerConfig(spec)
    const clientConfig = resolveClientConfig(spec, base)
    const config = applyDaemonRoute(base, clientConfig)
    const client = new ComputerControllerClient(clientConfig)
    let booted: BootedSandbox
    try {
      booted = await connectForExecOnClient(client, sandboxId, config)
    } catch (err) {
      throw await mapControllerError(err, client)
    }
    probeClientConfigs.set(booted.sandboxId, clientConfig)
    return booted
  },

  /** The controller's egress address pool (`GET /v1/egress-pool`): slot ids,
   *  public addresses and load. Read-only, boots nothing. */
  async egressPool(spec: SandboxSpec): Promise<SandboxEgressSlot[]> {
    const base = readComputerConfig(spec)
    const client = new ComputerControllerClient(resolveClientConfig(spec, base))
    try {
      return (await client.getEgressPool()).map(entry => ({
        id: entry.id,
        publicIp: entry.publicIp,
        computers: entry.computers,
      }))
    } catch (err) {
      throw await mapControllerError(err, client)
    }
  },

  /** Liveness against the controller — one cheap GET, no box contact.
   *  404 ⇒ `{alive:false}`; anything else propagates ("check failed",
   *  never "box died"). Uses the spec config captured at boot/connect,
   *  falling back to the `COMPUTER_CONTROLLER_*` env vars. */
  async probe(sandboxId: string): Promise<SandboxProbeResult> {
    const fallbackConfig = () =>
      resolveClientConfig(
        { provider: "computer", config: { controllerUrl: process.env.COMPUTER_CONTROLLER_URL } },
        readComputerConfig({ provider: "computer", config: {} }),
      )
    // Probe the raw id first (its creds captured at boot/connect); when that
    // id is gone behind a resume-rename alias, chase the alias once.
    const first = await probeComputer(sandboxId, probeClientConfigs.get(sandboxId) ?? fallbackConfig())
    if (first.alive) return first
    const aliased = resolveAlias(sandboxId)
    if (aliased === sandboxId) return first
    return probeComputer(aliased, probeClientConfigs.get(aliased) ?? fallbackConfig())
  },

  /**
   * Destroy the computer through the controller WITHOUT resuming it: a
   * suspended box holds a RAM snapshot, and `connect()` (the old gc/rm
   * path) would first need capacity to RESUME it before `remove()` could
   * free that same capacity — on an exhausted host that was a deadlock
   * (`capacity exhausted (available 511)`). The controller's DELETE frees
   * the box as-is. An unknown id (404) is success; the box is gone either
   * way.
   * SHARED-BOX SAFETY (AIP-36): WITHOUT `opts.force` the controller's
   * attached-session guard stands — a `409` ("computer has attached
   * sessions") is a NON-FATAL soft "still in use": the box survives, the
   * caller simply cannot destroy it now. ONLY the gc path passes
   * `force: true`, and only after its candidate check proved every
   * attaché's session is already terminal ("we are deleting it, nothing
   * can outlive that").
   */
  async remove(sandboxId: string, opts: { force?: boolean } = {}): Promise<void> {
    const fallbackConfig = () =>
      resolveClientConfig(
        { provider: "computer", config: { controllerUrl: process.env.COMPUTER_CONTROLLER_URL } },
        readComputerConfig({ provider: "computer", config: {} }),
      )
    for (const id of [sandboxId, resolveAlias(sandboxId)]) {
      const client = new ComputerControllerClient(probeClientConfigs.get(id) ?? fallbackConfig())
      try {
        await client.remove(id, { force: opts.force === true })
        // Also prune this process's bookkeeping — the box is gone.
        for (const [from, to] of idAliases) {
          if (to === id) idAliases.delete(from)
        }
        idAliases.delete(id)
        probeClientConfigs.delete(id)
        return
      } catch (err) {
        if (err instanceof ComputerApiError && err.status === 404) continue
        // 409 without force is the shared-box "still in use" answer, not a
        // teardown failure — surface nothing. WITH force the guard was
        // asked to step aside; a 409 there is a REAL conflict, keep throwing.
        if (err instanceof ComputerApiError && err.status === 409 && opts.force !== true) return
        throw err
      }
    }
  },

  /**
   * Release one holder's controller slot WITHOUT resuming the computer: the
   * gc's way to free the slot of a session that died or vanished without
   * detaching. A holder the controller does not know, or a computer that is
   * gone, is success.
   */
  async releaseSession(sandboxId: string, holder: string): Promise<void> {
    const fallbackConfig = () =>
      resolveClientConfig(
        { provider: "computer", config: { controllerUrl: process.env.COMPUTER_CONTROLLER_URL } },
        readComputerConfig({ provider: "computer", config: {} }),
      )
    for (const id of [sandboxId, resolveAlias(sandboxId)]) {
      const client = new ComputerControllerClient(probeClientConfigs.get(id) ?? fallbackConfig())
      try {
        await client.detach(id, { holder })
        // This process may have taken that very slot: keep its books honest.
        if (controllerHolders.get(id)?.delete(holder)) {
          const now = controllerSlots.get(id) ?? 0
          if (now <= 1) controllerSlots.delete(id)
          else controllerSlots.set(id, now - 1)
        }
        return
      } catch (err) {
        if (err instanceof ComputerApiError && err.status === 404) continue
        throw err
      }
    }
  },

  /**
   * Every computer the controller still holds (`GET /v1/computers`), as the
   * richer inventory shape. Read-only: no box is touched, no session slot is
   * taken. Fields the controller does not report stay absent.
   */
  async list(_opts?: { from?: string; to?: string }): Promise<SandboxBox[]> {
    return listComputerBoxes()
  },

  /** Usage windows from the controller's ledger (`GET /v1/usage`) in the
   *  requested window, optionally restricted to one end user. */
  async usage(opts: { from: string; to: string; endUser?: string }): Promise<SandboxUsageWindow[]> {
    const client = new ComputerControllerClient(fallbackClientConfig())
    const body = await client.getUsage(opts)
    return body.windows
  },

  /**
   * Every computer the controller still holds (`GET /v1/computers`) - the
   * orphan-box gc's view of the provider's control plane. Shares `list()`'s
   * mapping and keeps only the fields `SandboxProviderBox` declares.
   */
  async listBoxes(): Promise<SandboxProviderBox[]> {
    return (await listComputerBoxes()).map(toProviderBox)
  },
}

/** Client for the process-wide bookkeeping paths (`probe`, `remove`,
 *  `list`, `listBoxes`), which have no per-agent spec: config from the
 *  `COMPUTER_CONTROLLER_*` env vars, exactly like the registry fills them. */
function fallbackClientConfig(): ComputerClientConfig {
  return resolveClientConfig(
    { provider: "computer", config: { controllerUrl: process.env.COMPUTER_CONTROLLER_URL } },
    readComputerConfig({ provider: "computer", config: {} }),
  )
}

async function listComputerBoxes(): Promise<SandboxBox[]> {
  const client = new ComputerControllerClient(fallbackClientConfig())
  return (await client.listComputers()).map(toSandboxBox)
}

/** Map one controller list entry onto the unified inventory shape, field by
 *  field: an absent controller field stays absent (never invented). */
function toSandboxBox(entry: ComputerListEntry): SandboxBox {
  return {
    id: entry.name,
    provider: "computer",
    ...(entry.state !== undefined ? { state: entry.state } : {}),
    ...(entry.tenantId !== undefined ? { tenantId: entry.tenantId } : {}),
    ...(entry.endUser !== undefined ? { endUser: entry.endUser } : {}),
    ...(entry.hostId !== undefined ? { host: entry.hostId } : {}),
    ...(entry.cpus !== undefined ? { cpus: entry.cpus } : {}),
    ...(entry.memoryMiB !== undefined ? { memoryMiB: entry.memoryMiB } : {}),
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    ...(entry.lastActivityAt !== undefined ? { lastActivityAt: entry.lastActivityAt } : {}),
    ...(entry.egressIp !== undefined ? { egressIp: entry.egressIp === null ? null : entry.egressIp.publicIp } : {}),
    ...(entry.sessions !== undefined ? { sessions: countSessions(entry.sessions) } : {}),
  }
}

/** Project a rich inventory box back onto the gc's thin shape. */
function toProviderBox(box: SandboxBox): SandboxProviderBox {
  return {
    id: box.id,
    ...(box.state !== undefined ? { state: box.state } : {}),
    ...(box.sessions !== undefined ? { sessions: box.sessions } : {}),
    ...(box.memoryMiB !== undefined ? { memoryMiB: box.memoryMiB } : {}),
    ...(box.createdAt !== undefined ? { createdAt: box.createdAt } : {}),
  }
}

/** The controller reports the session slots of a computer either as a count
 *  or as a list of holders - normalize both to a number. */
function countSessions(sessions: number | readonly unknown[]): number {
  return typeof sessions === "number" ? sessions : sessions.length
}

/** Pool-slot choice for `egressIp: "auto"` once the caller knows which
 *  addresses are cooling down for the model: every healthy slot, least loaded
 *  first (ties by id), or the cooling slots when none is healthy. The
 *  controller's own `auto` cannot exclude an address, so the client names a
 *  slot explicitly. */
export function pickEgressSlot(
  pool: readonly SandboxEgressSlot[],
  health: SandboxEgressHealthView,
): { candidates: string[]; cooling: SandboxEgressCoolingSlot[] } {
  const candidates: SandboxEgressSlot[] = []
  const cooling: SandboxEgressCoolingSlot[] = []
  for (const slot of pool) {
    const cooldown = health.cooling(slot.publicIp)
    if (cooldown === undefined) {
      candidates.push(slot)
    } else {
      cooling.push({
        slot: slot.id,
        publicIp: slot.publicIp,
        until: new Date(cooldown.until).toISOString(),
        errorClass: cooldown.errorClass,
      })
    }
  }
  candidates.sort((a, b) => (a.computers ?? 0) - (b.computers ?? 0) || a.id.localeCompare(b.id))
  return { candidates: candidates.map(slot => slot.id), cooling }
}

/** Fleet reasons a pinned slot's refusal says nothing about other hosts: no
 *  host is awake, so another slot cannot help. */
const FLEET_WIDE_CAPACITY_REASONS = new Set(["no-active-host"])

/** A create naming a pool slot was refused for capacity on that slot's host:
 *  `fleet-capacity` (the fleet's `reason` names the shortfall, e.g. `memory`,
 *  `cpus`, `egress-slot-unavailable`) or the older bare
 *  `egress-slot-unavailable` code. */
function isSlotHostCapacityRefusal(err: ComputerApiError): boolean {
  if (err.code === "egress-slot-unavailable") return true
  return err.code === "fleet-capacity" && !(err.reason !== undefined && FLEET_WIDE_CAPACITY_REASONS.has(err.reason))
}

/** Ordered slot ids to try, plus the host that owns each slot when the pool
 *  said so (a fleet pool does, a single controller's does not). */
interface EgressSlotPlan {
  slots: string[]
  hosts: ReadonlyMap<string, string>
}

/** Slot ids to try, in order, when `auto` should avoid cooling addresses.
 *  `undefined` leaves the selection to the controller (no health view, not
 *  `auto`, or the pool cannot be read: the controller then answers with its
 *  own typed error). Throws when the pool is known and every slot is cooling. */
async function planEgressSlots(
  client: ComputerControllerClient,
  config: ComputerSandboxConfig,
  opts: SandboxBootOpts,
  bootLog: (line: string) => void,
): Promise<EgressSlotPlan | undefined> {
  const health = opts.egressHealth
  if (config.egressIp !== "auto" || health === undefined) return undefined
  let pool: SandboxEgressSlot[]
  const hosts = new Map<string, string>()
  try {
    pool = (await client.getEgressPool()).map(entry => {
      // A fleet adds the owning `hostId` to each slot (the entry schema is
      // passthrough); a single controller does not.
      const hostId = (entry as { hostId?: unknown }).hostId
      if (typeof hostId === "string" && hostId !== "") hosts.set(entry.id, hostId)
      return { id: entry.id, publicIp: entry.publicIp, computers: entry.computers }
    })
  } catch (err) {
    bootLog(`egress pool unreadable (${err instanceof Error ? err.message : String(err)}); leaving slot choice to the controller`)
    return undefined
  }
  if (pool.length === 0) return undefined
  const { candidates, cooling } = pickEgressSlot(pool, health)
  if (candidates.length === 0) throw new SandboxEgressAllCoolingError(health.model, cooling)
  if (cooling.length > 0) {
    bootLog(`egress slots cooling for ${health.model}: ${cooling.map(c => `${c.slot} (${c.publicIp})`).join(", ")}`)
  }
  return { slots: candidates, hosts }
}

/** In-box commands run for {@link collectBootDiagnostics}. Order is the order
 *  the sections appear in the snapshot, even though they execute in parallel. */
const BOOT_DIAGNOSTIC_COMMANDS: ReadonlyArray<{ label: string; script: string }> = [
  { label: "ip -br addr", script: "ip -br addr" },
  { label: "ip route", script: "ip route" },
  { label: "/etc/resolv.conf", script: "cat /etc/resolv.conf" },
  { label: "getent hosts registry.npmjs.org", script: "getent hosts registry.npmjs.org" },
  { label: `agentproto daemon log (last 40 lines of ${DAEMON_LOG_PATH})`, script: `tail -n 40 "${DAEMON_LOG_PATH}" 2>/dev/null` },
  { label: "agentproto processes", script: "ps -eo pid,etime,cmd | grep -i agentproto | head" },
]

/** Strip anything that looks like a credential before the snapshot reaches
 *  the host daemon log / the agent_start error. The in-box daemon log can
 *  echo a start line carrying `--auth-token`. */
function redactBootDiagnostics(text: string): string {
  return text
    .replace(/(--auth-token[=\s]+)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1<redacted>")
    .replace(/(\bprintf\s+%s\s+)(?:"[^"]*"|'[^']*'|\S+)(\s*>\s*"\$HOME\/\.agentproto-daemon\.token")/gi, "$1<redacted>$2")
    .replace(/(authorization\s*:\s*bearer\s+)(\S+)/gi, "$1<redacted>")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<redacted>")
    .replace(
      /((?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z0-9_-]*)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi,
      "$1<redacted>",
    )
}

function truncateBootDiagnostics(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= BOOT_DIAGNOSTICS_MAX_CHARS) return trimmed
  const suffix = "\n... (boot diagnostics truncated)"
  return trimmed.slice(0, BOOT_DIAGNOSTICS_MAX_CHARS - suffix.length) + suffix
}

function formatBootDiagnostic(
  label: string,
  result: { exitCode: number; stdout: string; stderr: string },
): string {
  const lines = [`## ${label}`]
  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  if (stdout !== "") lines.push(stdout)
  if (stderr !== "") lines.push(`[stderr] ${stderr}`)
  if (stdout === "" && stderr === "") lines.push(`(no output; exit ${result.exitCode})`)
  return lines.join("\n")
}

/** Bound a promise by `ms` without touching the underlying request: on timeout
 *  the caller moves on (teardown is never delayed past the cap) and a late
 *  rejection is swallowed by the attached handlers. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error(`${label}: diagnostics time budget exhausted`))
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: timed out after ${ms}ms`)), ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** Best-effort in-box snapshot of a boot that reached `running` but whose
 *  daemon never became healthy (or whose attach failed). Runs the short
 *  commands concurrently, each bounded, and NEVER throws: whatever came back
 *  is what the caller gets. */
async function collectBootDiagnostics(client: ComputerControllerClient, id: string): Promise<string> {
  const deadline = Date.now() + BOOT_DIAGNOSTICS_TOTAL_MS
  const parts = await Promise.all(
    BOOT_DIAGNOSTIC_COMMANDS.map(async ({ label, script }) => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return `## ${label}\n(skipped: diagnostics time budget exhausted)`
      const budgetMs = Math.min(BOOT_DIAGNOSTICS_COMMAND_TIMEOUT_MS, remaining)
      try {
        const result = await withTimeout(
          client.exec(id, bashArgv(script), {
            timeoutSec: Math.max(1, Math.ceil(budgetMs / 1000)),
          }),
          budgetMs,
          label,
        )
        return formatBootDiagnostic(label, result)
      } catch (err) {
        return `## ${label}\n(error: ${err instanceof Error ? err.message : String(err)})`
      }
    }),
  )
  return truncateBootDiagnostics(redactBootDiagnostics(parts.join("\n\n")))
}

/** Attach the snapshot to the error AND the boot log. Mutates the error in
 *  place (a plain Error or a ComputerSandboxError) so the phase message the
 *  caller already has still carries the in-box evidence. */
function attachBootDiagnostics(err: unknown, diagnostics: string, bootLog: (line: string) => void): void {
  const text = diagnostics.trim()
  if (text === "") return
  bootLog(`boot diagnostics:\n${text}`)
  if (typeof err !== "object" || err === null) return
  try {
    ;(err as { bootDiagnostics?: string }).bootDiagnostics = text
  } catch {
    // A frozen error cannot carry the extra property; the message append
    // below is still the useful surface.
  }
  if (err instanceof Error) {
    try {
      err.message = `${err.message}\n\n--- boot diagnostics ---\n${text}`
    } catch {
      // Immutable message: bootDiagnostics is the fallback.
    }
  }
}

async function bootOnClient(
  client: ComputerControllerClient,
  spec: SandboxSpec,
  config: ComputerSandboxConfig,
  opts: SandboxBootOpts,
): Promise<BootedSandbox> {
  const port = config.port ?? DEFAULT_PORT
  const workspace = config.workspace ?? DEFAULT_WORKSPACE
  const bootDeadlineMs = config.bootDeadlineMs ?? DEFAULT_BOOT_DEADLINE_MS
  let deadlineAt = Date.now() + bootDeadlineMs
  const deadlineLeft = (): number => deadlineAt - Date.now()
  let sandboxId: string | undefined

  const timeoutError = (phase: string): ComputerSandboxError =>
    new ComputerSandboxError(
      "sandbox_boot_timeout",
      `computer sandbox: boot timed out after ${bootDeadlineMs}ms while waiting for ${phase}` +
        (sandboxId !== undefined ? ` (computer "${sandboxId}")` : ""),
      { phase, timeoutMs: bootDeadlineMs, ...(sandboxId !== undefined ? { sandboxId } : {}) },
    )

  /** Bound one boot phase by what is LEFT of the single boot deadline. */
  const withinDeadline = async <T>(
    phase: string,
    run: () => Promise<T>,
    opts?: { onTimeout?: () => void },
  ): Promise<T> => {
    const remaining = deadlineLeft()
    if (remaining <= 0) throw timeoutError(phase)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            // Cancel the underlying request where the client supports it, so
            // a controller is less likely to finish provisioning after we
            // stopped waiting for it.
            opts?.onTimeout?.()
            reject(timeoutError(phase))
          }, remaining)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  // Only controller-shapable env vars are forwarded into the create payload
  // (the controller 400s on anything else). Neither the controller token nor
  // the per-box daemon token ever appears in here.
  const { createEnv, daemonEnv } = splitBoxEnv(opts.env)
  withBoxNodeOptions(createEnv, config.memoryMiB)

  throwIfBootCancelled(opts.signal)
  let created: CreateComputerResponse
  const template = config.template ?? DEFAULT_TEMPLATE
  // No direct logging: the provider stays silent unless the daemon passes
  // `opts.log` (see `SandboxBootOpts.log`). One helper keeps every phase line
  // the same shape.
  const bootLog = (line: string): void => opts.log?.(`[sandbox-computer] boot: ${line}`)
  bootLog(
    `create requested (${template}` +
      `${config.memoryMiB !== undefined ? `, ${config.memoryMiB} MiB` : ""})`,
  )
  // One key for every attempt of this boot: a retry after a fleet-capacity
  // refusal (or a replay of a create that did land) gets the same box back.
  const bootKey = `boot-${randomUUID()}`
  const plan = await planEgressSlots(client, config, opts, bootLog)
  const slotPlan = plan?.slots
  let slotIndex = 0
  // Set once every planned slot was refused for capacity: the create then
  // sends plain `auto`, which the fleet places host-first.
  let sendAuto = false
  // Hosts a slot create was refused on for capacity; their other slots are skipped.
  const fullHosts = new Set<string>()
  // A different slot is a different create body, so it gets its own key.
  const currentIdempotencyKey = (): string =>
    sendAuto ? `${bootKey}-auto` : slotPlan !== undefined && slotIndex > 0 ? `${bootKey}-${slotPlan[slotIndex]}` : bootKey
  const fleetCapacityWaitMs = Math.max(0, config.fleetCapacityWaitMs ?? DEFAULT_FLEET_CAPACITY_WAIT_MS)
  const fleetCapacityRetryMs = Math.max(0, config.fleetCapacityRetryMs ?? DEFAULT_FLEET_CAPACITY_RETRY_MS)
  const capacityWaitBudgetMs = opts.capacityWaitBudgetMs !== undefined ? Math.max(0, opts.capacityWaitBudgetMs) : undefined
  let capacityGiveUp: string | undefined
  const fleetWaitStartedAt = Date.now()
  let fleetAttempt = 1
  const attemptCreate = async (): Promise<CreateComputerResponse> => {
    const createAbort = new AbortController()
    return withinDeadline(
      "create",
      () =>
        client.createComputer(
          {
            template,
            tenantId: resolveClientConfig(spec, config).tenantId,
            ...(config.cpus !== undefined ? { cpus: config.cpus } : {}),
            ...(config.memoryMiB !== undefined ? { memoryMiB: config.memoryMiB } : {}),
            ...(config.rootDiskMiB !== undefined ? { rootDiskMiB: config.rootDiskMiB } : {}),
            ...(config.ttlSeconds !== undefined ? { ttl: config.ttlSeconds } : {}),
            ...(config.maxSessions !== undefined ? { maxSessions: config.maxSessions } : {}),
            ...(config.egress ? { egress: { allow: config.egress } } : {}),
            ...(slotPlan !== undefined
              ? { egressIp: sendAuto ? "auto" : (slotPlan[slotIndex] as string) }
              : config.egressIp !== undefined && config.egressIp !== "shared"
                ? { egressIp: config.egressIp }
                : {}),
            env: createEnv,
          },
          { signal: createAbort.signal, idempotencyKey: currentIdempotencyKey() },
        ),
      { onTimeout: () => createAbort.abort() },
    )
  }
  try {
    for (;;) {
      try {
        created = await attemptCreate()
        break
      } catch (err) {
        // A slot the controller refuses to hand out (pinned to a dedicated
        // box, or full) is skipped for the next healthy one.
        if (
          slotPlan !== undefined &&
          err instanceof ComputerApiError &&
          (err.code === "egress-slot-dedicated" || err.code === "egress-pool-exhausted") &&
          slotIndex + 1 < slotPlan.length
        ) {
          bootLog(`egress slot ${slotPlan[slotIndex]} refused (${err.code}); trying ${slotPlan[slotIndex + 1]}`)
          slotIndex++
          continue
        }
        // A concrete slot id pins the host that owns it, so a capacity
        // refusal on it says that host is full, not the fleet. Try a slot on
        // another host, then plain `auto`, before waiting on the fleet.
        if (
          plan !== undefined &&
          !sendAuto &&
          err instanceof ComputerApiError &&
          isSlotHostCapacityRefusal(err)
        ) {
          const refused = plan.slots[slotIndex] as string
          const why = err.reason ?? err.code ?? "capacity"
          const refusedHost = plan.hosts.get(refused)
          if (refusedHost !== undefined) fullHosts.add(refusedHost)
          const skipped: string[] = []
          let next = slotIndex + 1
          for (; next < plan.slots.length; next++) {
            const host = plan.hosts.get(plan.slots[next] as string)
            if (host === undefined || !fullHosts.has(host)) break
            skipped.push(plan.slots[next] as string)
          }
          const skippedNote =
            skipped.length > 0 ? `, skipping ${skipped.join(", ")} on a host already refused (${plan.hosts.get(skipped[0] as string)})` : ""
          if (next < plan.slots.length) {
            bootLog(`egress slot ${refused} refused for capacity (${why})${skippedNote}; trying ${plan.slots[next]}`)
            slotIndex = next
          } else {
            bootLog(
              `egress slot ${refused} refused for capacity (${why})${skippedNote}; ` +
                "no slot left on another host, sending auto",
            )
            sendAuto = true
          }
          continue
        }
        if (!(err instanceof ComputerApiError) || err.code !== "fleet-capacity") throw err
        const waited = Date.now() - fleetWaitStartedAt
        let left = fleetCapacityWaitMs - waited
        // A Retry-After of 0 must not spin for the whole window; a long one
        // still gets a last attempt when the window closes.
        const asked =
          err.retryAfterMs !== undefined ? Math.max(MIN_FLEET_CAPACITY_RETRY_AFTER_MS, err.retryAfterMs) : fleetCapacityRetryMs
        // The caller has another placement to try: no Retry-After means no
        // host is waking, so fail the rung now; with one, wait once, within
        // the caller's budget, then let the caller move on.
        if (capacityWaitBudgetMs !== undefined) {
          if (err.retryAfterMs === undefined || fleetAttempt > 1) {
            bootLog(
              `create refused (HTTP ${err.status}, "fleet-capacity"${err.reason ? `, ${err.reason}` : ""}): ` +
                (err.retryAfterMs === undefined
                  ? "no Retry-After, no host is waking; "
                  : `still refused after waiting ${formatSeconds(waited)}; `) +
                "giving up so the caller can try its next placement",
            )
            capacityGiveUp = err.retryAfterMs === undefined ? "no host is waking" : "still full after one wait"
            throw err
          }
          left = Math.min(left, capacityWaitBudgetMs)
        }
        const delay = Math.min(asked, left)
        if (left <= 0) {
          if (fleetAttempt > 1) {
            bootLog(
              `fleet capacity still exhausted after ${fleetAttempt} attempts over ${formatSeconds(waited)}; giving up`,
            )
          }
          throw err
        }
        bootLog(
          `create refused (HTTP ${err.status}, "fleet-capacity"), attempt ${fleetAttempt}: ` +
            `waiting ${formatSeconds(delay)} for the fleet to free or wake a host ` +
            `(${formatSeconds(left)} left of ${formatSeconds(fleetCapacityWaitMs)})`,
        )
        const sleptFrom = Date.now()
        await cancellableSleep(delay, opts.signal)
        // Waiting on the fleet is not boot time: the deadline covers create
        // through attach, so push it out by the time spent asleep.
        deadlineAt += Date.now() - sleptFrom
        fleetAttempt++
      }
    }
  } catch (err) {
    // A create with NO answer used to hang the whole spawn with no provider
    // line once the outer request timed out. Surface the phase deadline here
    // so the daemon log names the create (and whether a box exists). The
    // deadline is still enforced by `withinDeadline`, which aborts the
    // in-flight create request so the controller does not keep provisioning.
    if (err instanceof ComputerSandboxError && err.code === "sandbox_boot_timeout") {
      bootLog(
        `create timed out after ${bootDeadlineMs}ms (phase "${err.phase ?? "create"}") — no computer was created; ` +
          "the controller may be refusing capacity or stuck provisioning",
      )
    }
    if (err instanceof ComputerApiError) {
      const mapped = await mapControllerError(err, client)
      if (mapped instanceof ComputerSandboxError && mapped.code === "sandbox_fleet_capacity") {
        if (capacityGiveUp !== undefined) {
          mapped.message += ` (not waiting for the fleet: ${capacityGiveUp}, another placement is available)`
        } else if (fleetAttempt > 1) {
          mapped.message += ` (still refused after ${fleetAttempt} attempts over ${formatSeconds(Date.now() - fleetWaitStartedAt)})`
        }
      }
      if (mapped !== err) {
        bootLog(
          `create rejected (HTTP ${err.status}${err.code ? `, "${err.code}"` : ""}): ` +
            `${mapped instanceof Error ? mapped.message : String(mapped)}`,
        )
        throw mapped
      }
      bootLog(`create rejected (HTTP ${err.status}${err.code ? `, "${err.code}"` : ""}): ${err.message}`)
      throw new Error(
        `computer sandbox: create rejected (HTTP ${err.status}${err.code ? `, "${err.code}"` : ""})` +
          (err.code === "unknown template" || err.code === "invalid body"
            ? ` — check that config.template (default "${DEFAULT_TEMPLATE}") is registered on this controller; see the README's config.template note`
            : ""),
      )
    }
    throw err
  }
  sandboxId = created.id
  let daemonToken: string | undefined
  let published: readonly PortPublish[] = []
  let status: ComputerStatus
  // Set once the box is running: a failure after this point (daemon healthy /
  // attach) means the box exists and is about to be destroyed, so it is the
  // only chance to see WHY from inside.
  let boxRunning = false

  try {
    // Post-create cancellation MUST stay inside this try: the box id is now
    // known, so the catch below can reclaim it.
    throwIfBootCancelled(opts.signal, sandboxId)
    // An explicit `waitReadyTimeoutMs` still caps the running phase; when it
    // is left at its default, the single boot deadline is the only bound.
    const runningTimeout =
      config.waitReadyTimeoutMs !== undefined
        ? Math.min(config.waitReadyTimeoutMs, Math.max(1, deadlineLeft()))
        : Math.max(1, deadlineLeft())
    status = await waitRunning(client, sandboxId, runningTimeout, opts.signal)
    boxRunning = true
    bootLog(`computer ${sandboxId} running`)
    published = created.ports?.length ? created.ports : (status.ports ?? [])
    // In daemonRoute mode the controller relays to the host port it published
    // for the daemon's guest port. A template that publishes none answers
    // every relayed request with a 404 once the box is up, long after the
    // install: fail now, before spending the boot, and name the cause.
    if (config.routeHeaders !== undefined && !published.some((p) => p.guest === port)) {
      throw new Error(
        `@agentproto/sandbox-computer: daemonRoute needs the controller to publish guest port ${port}, but ` +
          `it published none on computer "${sandboxId}" (published: ${JSON.stringify(published)}). ` +
          "Use a template that publishes the daemon port (the default workstation template does).",
      )
    }
    const mcpOrigin = new URL(boxUrl(sandboxId, port, config.gatewayUrl, published)).origin
    throwIfBootCancelled(opts.signal, sandboxId)
    daemonToken = await withinDeadline("daemon healthy", () =>
      daemonHealthyOrThrow(client, sandboxId as string, config, port, workspace, mcpOrigin, daemonEnv, bootLog),
    )
    bootLog(`computer ${sandboxId} daemon healthy`)
    throwIfBootCancelled(opts.signal, sandboxId)
    await withinDeadline("attach", () => attachController(client, sandboxId as string, config.sessionHolder))
  } catch (err) {
    // A failed boot must never leak a computer (same never-leak contract as
    // sandbox-e2b): propagate the original error but reclaim the box. The
    // box was created here and no session has attached to it, so force is
    // safe and keeps a stray controller-held slot from blocking the cleanup.
    //
    // When the box already reached running, grab a bounded in-box snapshot
    // BEFORE destroying it: that is the only window in which the real cause
    // (no route, DNS, a daemon that crashed on start) is still observable.
    if (boxRunning && sandboxId !== undefined) {
      try {
        const diagnostics = await collectBootDiagnostics(client, sandboxId)
        attachBootDiagnostics(err, diagnostics, bootLog)
      } catch {
        // Diagnostics are best-effort and must never change the failure.
      }
    }
    await client.remove(sandboxId, { force: true }).catch(() => undefined)
    throw err
  }

  const egressIp = created.egressIp !== undefined ? created.egressIp : status.egressIp

  acquireSessionSlot(sandboxId, config.maxSessions ?? 1)
  try {
    return await wrapBox(client, sandboxId, spec, config, port, published, daemonToken, egressIp)
  } catch (err) {
    // The box exists and holds our slots, but no handle will ever be
    // returned to stop it: reclaim it like any other failed boot.
    releaseSessionSlot(sandboxId)
    await client.remove(sandboxId, { force: true }).catch(() => undefined)
    controllerSlots.delete(sandboxId)
    controllerHolders.delete(sandboxId)
    throw err
  }
}

/** Resolve an existing computer to a running id (resuming when suspended and
 *  following a resume-rename alias) plus its published ports and egress IP. */
async function resolveRunningComputer(
  client: ComputerControllerClient,
  sandboxId: string,
  config: ComputerSandboxConfig,
): Promise<{ currentId: string; published: readonly PortPublish[]; egressIp: { id: string; publicIp: string } | null | undefined }> {
  const port = config.port ?? DEFAULT_PORT
  const status = await client.getComputer(sandboxId)
  if (status === null) throw new SandboxBoxGoneError(sandboxId)

  // A suspended/stopped computer is resumed first. The controller may
  // rebuild it under a NEW id — adopt it, remember the alias.
  let currentId = sandboxId
  let published: readonly PortPublish[] = status.ports ?? []
  let egressIp = status.egressIp
  if (status.state !== "running") {
    const resumeResult = await client.resume(sandboxId)
    const targetId = resumeResult.id ?? sandboxId
    if (targetId !== sandboxId) idAliases.set(sandboxId, targetId)
    currentId = targetId
    const running = await waitRunning(client, currentId, config.waitReadyTimeoutMs ?? DEFAULT_WAIT_READY_TIMEOUT_MS)
    published = running.ports ?? []
    if (running.egressIp !== undefined) egressIp = running.egressIp
  }
  if (config.gatewayUrl?.includes("{hostPort}") && !published.some((p) => p.guest === port)) {
    published = await recoverPublishedPort(client, currentId, port, published)
  }
  return { currentId, published, egressIp }
}

async function connectOnClient(
  client: ComputerControllerClient,
  sandboxId: string,
  spec: SandboxSpec,
  config: ComputerSandboxConfig,
  opts: SandboxBootOpts,
): Promise<BootedSandbox> {
  const port = config.port ?? DEFAULT_PORT
  const workspace = config.workspace ?? DEFAULT_WORKSPACE

  const { currentId, published, egressIp } = await resolveRunningComputer(client, sandboxId, config)

  // A restored computer keeps its disk but its daemon may be gone: same
  // ensure-healthy dance as a fresh boot (skips the install when up).
  const mcpOrigin = new URL(boxUrl(currentId, port, config.gatewayUrl, published)).origin
  const daemonToken = await daemonHealthyOrThrow(
    client,
    currentId,
    config,
    port,
    workspace,
    mcpOrigin,
    splitBoxEnv(opts.env).daemonEnv,
    (line) => opts.log?.(`[sandbox-computer] boot: ${line}`),
  )

  // `expose: "private"` is the `sandbox_attach` rendezvous: it hands an
  // external client a connection descriptor and nobody ever closes this
  // handle, so a slot taken here could never be released and would count
  // against `maxSessions` forever.
  if (opts.expose === "private") {
    return wrapBox(client, currentId, spec, config, port, published, daemonToken, egressIp)
  }

  const maxSessions = config.maxSessions ?? 1
  if (!acquireSessionSlot(currentId, maxSessions)) {
    throw new Error(
      `computer "${currentId}" already hosts the maximum number of sessions this process tracks ` +
        `(${maxSessions}); attach to the existing session instead of opening a new one`,
    )
  }
  try {
    await attachController(client, currentId, config.sessionHolder)
  } catch (err) {
    releaseSessionSlot(currentId)
    if (err instanceof ComputerApiError && err.status === 409) {
      throw new Error(
        `computer "${currentId}" already hosts the maximum number of sessions the controller allows; ` +
          "attach to the existing session instead of opening a new one",
      )
    }
    throw err
  }
  try {
    return await wrapBox(client, currentId, spec, config, port, published, daemonToken, egressIp)
  } catch (err) {
    // No handle was returned, so nobody can ever detach the slots taken above.
    releaseSessionSlot(currentId)
    await detachController(client, currentId, config.sessionHolder)
    throw err
  }
}

/** Exec-only attach: same running-box resolution as `connect()`, then a
 *  handle that shells in directly. No session slot, no daemon probe, no
 *  token read, no attach request. */
async function connectForExecOnClient(
  client: ComputerControllerClient,
  sandboxId: string,
  config: ComputerSandboxConfig,
): Promise<BootedSandbox> {
  const port = config.port ?? DEFAULT_PORT
  const { currentId, published, egressIp } = await resolveRunningComputer(client, sandboxId, config)
  const mcpUrl = `${boxUrl(currentId, port, config.gatewayUrl, published).replace(/\/+$/, "")}/mcp`
  return {
    mcpUrl,
    sandboxId: currentId,
    ...(egressIp !== undefined ? { egressIp } : {}),
    ...boxIo(client, currentId),
    async stop(): Promise<void> {
      throw new Error(
        `computer "${currentId}": an exec-only handle does not own the box; use connect() to manage its lifecycle`,
      )
    },
  }
}

/** The controller's GET may omit `ports` (the create response is the only
 *  place some deployments report them). The daemon this provider started
 *  recorded its `--allow-origin`, which for a `{hostPort}` gateway carries the
 *  host port: read it back so a reconnect from a fresh process still resolves
 *  the same URL. Returns `published` unchanged when nothing can be recovered. */
async function recoverPublishedPort(
  client: ComputerControllerClient,
  id: string,
  port: number,
  published: readonly PortPublish[],
): Promise<readonly PortPublish[]> {
  const recorded = await hardExec(client, id, bashArgv(`cat "${DAEMON_ORIGIN_PATH}" 2>/dev/null`), 10)
  if (recorded.exitCode !== 0) return published
  try {
    const hostPort = Number(new URL(recorded.stdout.trim()).port)
    return Number.isInteger(hostPort) && hostPort > 0 ? [...published, { host: hostPort, guest: port }] : published
  } catch {
    return published
  }
}

/** Poll until the computer reports `running`, or throw with the last state.
 *  The timeout is part of the caller's boot deadline, so it raises the same
 *  typed phase error rather than a bare Error. */
async function waitRunning(
  client: ComputerControllerClient,
  id: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ComputerStatus> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    throwIfBootCancelled(signal, id)
    const status = await client.getComputer(id)
    if (status === null) throw new SandboxBoxGoneError(id)
    if (status.state === "running") return status
    if (Date.now() >= deadline) {
      throw new ComputerSandboxError(
        "sandbox_boot_timeout",
        `computer "${id}" did not reach running within ${timeoutMs}ms (last state: ${status.state})`,
        { phase: "running", timeoutMs, sandboxId: id },
      )
    }
    await sleep(500)
  }
}

/** Probe the daemon in-box (loopback works regardless of outside routing);
 *  when it's down, run the CLI install + start + re-probe-and-wait. */
async function daemonHealthyOrThrow(
  client: ComputerControllerClient,
  id: string,
  config: ComputerSandboxConfig,
  port: number,
  workspace: string,
  mcpOrigin: string,
  daemonEnv: Record<string, string>,
  log: (line: string) => void = () => {},
): Promise<string | undefined> {
  // A daemon that is already up (template-autostarted, or started by an older
  // provider) is left as is, so `daemonEnv` only reaches daemons started here.
  const probe = await hardExec(client, id, bashArgv(buildHealthCommand(port)), 10)
  const alreadyUp = probe.exitCode === 0 && !probe.stdout.includes("__down__")
  if (alreadyUp) {
    // The daemon only accepts the --allow-origin it was started with; with a
    // {hostPort} gatewayUrl the origin changes when the controller republishes
    // the port, so restart it when the recorded origin is stale. No marker
    // (a template-autostarted daemon) means the origin is unknown: leave it.
    const recorded = await hardExec(client, id, bashArgv(`cat "${DAEMON_ORIGIN_PATH}" 2>/dev/null`), 10)
    const current = recorded.exitCode === 0 ? recorded.stdout.trim() : ""
    if (current !== "" && current !== mcpOrigin) {
      await hardExec(client, id, bashArgv(`pkill -f '[a]gentproto serve' || true`), 10)
      return startDaemonAndWait(client, id, config, port, workspace, mcpOrigin, daemonEnv)
    }
    // The running daemon keeps the token it was started with: read it back.
    return readDaemonToken(client, id)
  }

  const detachedIo = createDetachedExecIo(client, id)
  if (config.updateCliOnBoot !== false) {
    const baked = await bakedToolchainSatisfies(client, id, config)
    if (baked.satisfied) {
      log(`npm install skipped: ${baked.reason}`)
    } else {
      log(`npm install needed: ${baked.reason}`)
      const extras = (config.installPackages ?? []).map((p) => ` ${shQuote(p)}`).join("")
      const install = await detachedExec(
        detachedIo,
        `${USER_BIN_PATH_EXPORT}npm i -g --prefix "$HOME/.local" @agentproto/cli@${shQuote(config.cliVersion ?? "latest")}${extras}`,
        { timeoutMs: UPDATE_CLI_TIMEOUT_MS },
      )
      if (install.exitCode !== 0) throw bootStepError("CLI install", id, install)
    }
  }
  for (const command of config.setupCommands ?? []) {
    const setup = await detachedExec(detachedIo, command, { timeoutMs: EXEC_TIMEOUT_MAX_SEC * 1000 })
    if (setup.exitCode !== 0) throw bootStepError("setup command", id, setup)
  }

  return startDaemonAndWait(client, id, config, port, workspace, mcpOrigin, daemonEnv)
}

async function readDaemonToken(client: ComputerControllerClient, id: string): Promise<string | undefined> {
  const stored = await hardExec(client, id, bashArgv(`cat "${DAEMON_TOKEN_PATH}" 2>/dev/null`), 10)
  return stored.exitCode === 0 && stored.stdout.trim() !== "" ? stored.stdout.trim() : undefined
}

async function startDaemonAndWait(
  client: ComputerControllerClient,
  id: string,
  config: ComputerSandboxConfig,
  port: number,
  workspace: string,
  mcpOrigin: string,
  daemonEnv: Record<string, string>,
): Promise<string> {
  await hardExec(
    client,
    id,
    bashArgv(serveCommand({ port, workspace, allowOrigin: mcpOrigin }, daemonEnv)),
    15,
  )

  const readyMs = config.daemonReadyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS
  const waitSeconds = Math.ceil(readyMs / 1000)
  const waited = await hardExec(
    client,
    id,
    bashArgv(buildWaitHealthyCommand(port, waitSeconds)),
    waitSeconds + 20,
  )
  if (waited.exitCode !== 0) {
    throw new Error(
      `@agentproto/sandbox-computer: agentproto daemon did not become healthy on computer "${id}" ` +
        `within ${waitSeconds}s (see ~/.agentproto-daemon.log in the box)`,
    )
  }
  const token = await readDaemonToken(client, id)
  if (!token) throw new Error(`@agentproto/sandbox-computer: no daemon token file on computer "${id}"`)
  return token
}

/** Marker the in-box package-version probe carries (test controllers key on it). */
export const BAKED_PACKAGES_MARKER = "# agentproto-baked-packages"

/**
 * Whether the image already carries what the boot install would put there, so
 * the `npm i -g` (20 s to minutes, and a hard failure on a bad egress path) is
 * pure boot latency. Decided from the box itself, with cheap execs:
 *
 *  - the CLI is on PATH and its version satisfies `cliVersion`: `latest` (or
 *    unset) accepts whatever is baked (the image refresh pipeline owns
 *    freshness), an exact `x.y.z` must equal the baked version, anything else
 *    installs;
 *  - every `installPackages` entry is present in the SAME global tree as that
 *    CLI (an adapter only loads from there) and satisfies its own tag by the
 *    same rule: no tag or `@latest` accepts the baked version, an exact version
 *    must match, a range or another dist-tag installs.
 *
 * Any doubt (probe fails, output unreadable, `forceInstall`) installs, which
 * is the previous behavior. One install covers the CLI and all extras together
 * so a partial refresh never splits them across two npm prefixes.
 */
async function bakedToolchainSatisfies(
  client: ComputerControllerClient,
  id: string,
  config: ComputerSandboxConfig,
): Promise<{ satisfied: boolean; reason: string }> {
  if (config.forceInstall === true) return { satisfied: false, reason: "forceInstall is set" }
  const probe = await hardExec(client, id, bashArgv(`${USER_BIN_PATH_EXPORT}agentproto --version`), 20)
  if (probe.exitCode !== 0) return { satisfied: false, reason: "no agentproto CLI in the image" }
  const haveCli = semverCore(probe.stdout)
  const pin = config.cliVersion
  if (pin && pin !== "latest") {
    const want = semverCore(pin)
    if (want === null || want !== haveCli) {
      return { satisfied: false, reason: `baked CLI ${haveCli ?? "?"} does not match cliVersion ${pin}` }
    }
  }
  const wanted = (config.installPackages ?? []).map(parseNpmSpec)
  if (wanted.length === 0) return { satisfied: true, reason: `baked CLI ${haveCli ?? "?"} satisfies ${pin ?? "latest"}` }

  const names = [...new Set(wanted.map((w) => w.name))]
  const versions = await readBakedVersions(client, id, names)
  if (versions === null) return { satisfied: false, reason: "baked package versions could not be read" }
  for (const w of wanted) {
    const have = versions.get(w.name)
    if (have === undefined) return { satisfied: false, reason: `${w.name} is not baked next to the CLI` }
    if (w.tag !== "" && w.tag !== "latest") {
      const want = exactVersion(w.tag)
      if (want === null) return { satisfied: false, reason: `${w.name}@${w.tag} is not an exact version` }
      if (semverCore(have) !== want) {
        return { satisfied: false, reason: `baked ${w.name} ${have} does not match ${w.tag}` }
      }
    }
  }
  const list = wanted.map((w) => `${w.name} ${versions.get(w.name)}`).join(", ")
  return { satisfied: true, reason: `baked CLI ${haveCli ?? "?"} and ${list} satisfy the request` }
}

/** `name@tag` split on the last `@` past position 0 (a scope's own `@` stays in the name). */
function parseNpmSpec(spec: string): { name: string; tag: string } {
  const at = spec.lastIndexOf("@")
  return at > 0 ? { name: spec.slice(0, at), tag: spec.slice(at + 1) } : { name: spec, tag: "" }
}

/** `x.y.z[-pre]` when the whole tag is one (leading `v` allowed), else null. */
function exactVersion(tag: string): string | null {
  const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag)
  return match ? (match[1] as string) : null
}

/** Versions of the named packages in the global tree the PATH's `agentproto`
 *  lives in (null when that tree cannot be determined or the exec fails). */
async function readBakedVersions(
  client: ComputerControllerClient,
  id: string,
  names: string[],
): Promise<Map<string, string> | null> {
  const js =
    'const fs=require("fs");const[root,...names]=process.argv.slice(1);' +
    'for(const n of names){try{console.log(n+"\\t"+JSON.parse(fs.readFileSync(root+"/"+n+"/package.json","utf8")).version)}catch{}}'
  const script =
    `${USER_BIN_PATH_EXPORT}${BAKED_PACKAGES_MARKER}\n` +
    'bin="$(readlink -f "$(command -v agentproto)")" || exit 3\n' +
    'case "$bin" in */node_modules/*) ;; *) exit 4 ;; esac\n' +
    'root="${bin%%/node_modules/*}/node_modules"\n' +
    `node -e ${shQuote(js)} "$root" ${names.map(shQuote).join(" ")}`
  const out = await hardExec(client, id, bashArgv(script), 20)
  if (out.exitCode !== 0) return null
  const versions = new Map<string, string>()
  for (const line of out.stdout.split("\n")) {
    const [name, version] = line.trim().split("\t")
    if (name && version) versions.set(name, version)
  }
  return versions
}

/** `major.minor.patch[-prerelease]` of the first version-looking token,
 *  ignoring a leading `v`/range operator and build metadata. A partial pin
 *  such as "1.2" yields null, so it never matches `1.26.0`. */
function semverCore(text: string): string | null {
  const match = /(?:^|[^0-9.])(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?(?![.\d])/.exec(text)
  return match ? (match[1] as string) + (match[2] ?? "") : null
}

function bootStepError(
  step: string,
  id: string,
  result: { exitCode: number; stdout: string; stderr: string },
): Error {
  const tail = (result.stderr.trim() || result.stdout.trim()).slice(-400)
  return new Error(
    `@agentproto/sandbox-computer: ${step} failed on computer "${id}" (exit ${result.exitCode})` +
      (tail ? `: ${tail}` : ""),
  )
}

/** Exec clamped into the controller's `timeoutSec ≤ 600` window. */
async function hardExec(
  client: ComputerControllerClient,
  id: string,
  argv: string[],
  timeoutSec: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return client.exec(id, argv, { timeoutSec: Math.max(1, Math.min(EXEC_TIMEOUT_MAX_SEC, Math.ceil(timeoutSec))) })
}

/** The primitive surface `detachedExec` runs on: short synchronous execs plus
 *  the box's own chunked file helpers. Exported for the transport tests. */
export function createDetachedExecIo(client: ComputerControllerClient, id: string): DetachedExecIo {
  return {
    id,
    exec: (script, opts) =>
      hardExec(client, id, bashArgv(script, opts?.cwd, opts?.env), Math.ceil((opts?.timeoutMs ?? 30_000) / 1000)),
    writeFile: (path, data) => writeBoxFile(client, id, path, data),
    readFile: (path) => readBoxFile(client, id, path),
  }
}

// ── handle wrapping ───────────────────────────────────────────────────

async function wrapBox(
  client: ComputerControllerClient,
  id: string,
  spec: SandboxSpec,
  config: ComputerSandboxConfig,
  port: number,
  published: readonly PortPublish[],
  daemonToken?: string,
  egressIp?: { id: string; publicIp: string } | null,
): Promise<BootedSandbox> {
  // `routeHeaders` is only set in daemonRoute mode — see
  // `applyDaemonRoute`. The controller's daemon-proxy route reaches exactly
  // one guest port (the daemon's), so any other port is simply unreachable
  // through it: reject rather than hand back a URL that silently points at
  // the wrong place.
  const trueRouteMode = config.routeHeaders !== undefined
  if (trueRouteMode && (spec.extraPorts ?? []).length > 0) {
    throw new Error(
      `computer "${id}": daemonRoute mode can only reach the daemon's own port (the controller's ` +
        `daemon-proxy route proxies guest port ${port} only) — extraPorts are not reachable this way. ` +
        "Disable daemonRoute and set an explicit config.gatewayUrl with a {port} placeholder instead.",
    )
  }
  const extraPorts: Record<number, string> = {}
  if (!trueRouteMode) {
    for (const extra of spec.extraPorts ?? []) {
      extraPorts[extra] = boxUrl(id, extra, config.gatewayUrl, published)
    }
  }

  // In true daemonRoute mode, a LOCAL loopback proxy stands in for the real
  // controller URL: it is the one place `routeHeaders` (the tenant-wide
  // controller bearer, and any edge Access secret) gets attached, so
  // `mcpUrl`/`authHeaders` below — which a caller may persist into a
  // session descriptor or a paste-ready `.mcp.json` — only ever carry the
  // box's own per-box daemon token. See `local-daemon-proxy.ts`.
  let localProxy: LocalDaemonProxy | undefined
  let mcpUrl: string
  if (trueRouteMode) {
    const remoteDaemonUrl = boxUrl(id, port, config.gatewayUrl, published)
    localProxy = await startLocalDaemonProxy(remoteDaemonUrl, config.routeHeaders as Record<string, string>)
    mcpUrl = `${localProxy.url}/mcp`
  } else {
    mcpUrl = `${boxUrl(id, port, config.gatewayUrl, published).replace(/\/+$/, "")}/mcp`
  }
  const closeProxy = (): void => localProxy?.close()

  return {
    mcpUrl,
    sandboxId: id,
    ...(egressIp !== undefined ? { egressIp } : {}),
    // The daemon is gated by its per-box auth token regardless of
    // `opts.expose` (the controller's port publish, or the daemon-proxy
    // route, is never a loopback hop inside the guest, so an open daemon
    // would answer `tunnel_unauthorized`). The host presents it via
    // `authHeaders`; a reconnect reads it back from the box. Absent only for
    // a template-autostarted daemon that was never given one — in which
    // case there is nothing for a caller to present either.
    ...(daemonToken ? { token: daemonToken, authHeaders: { Authorization: `Bearer ${daemonToken}` } } : {}),
    ...(Object.keys(extraPorts).length > 0 ? { ports: extraPorts } : {}),
    expose(exposePort: number): Promise<{ url: string }> {
      if (trueRouteMode) {
        return Promise.reject(
          new Error(
            `computer "${id}": daemonRoute mode cannot expose arbitrary ports (only the daemon's own ` +
              "port is reachable through the controller's daemon-proxy route). Disable daemonRoute " +
              "and set an explicit config.gatewayUrl to expose ports.",
          ),
        )
      }
      return Promise.resolve({ url: boxUrl(id, exposePort, config.gatewayUrl, published) })
    },
    async stop(): Promise<void> {
      closeProxy()
      releaseSessionSlot(id)
      const remaining = await detachController(client, id, config.sessionHolder)
      // Other sessions still attached keep the computer; the last one out
      // removes it.
      if (remaining !== undefined && remaining > 0) return
      // An unanswered detach leaves the count unknown: keep the computer
      // (another session may still use it) and report it; a retried stop
      // removes it once the controller answers, and its TTL reclaims it
      // otherwise.
      if (remaining === undefined) {
        throw new Error(`computer ${id}: could not release the controller session slot, computer left in place`)
      }
      if (config.retainOnLastStop === true) {
        // Keep the box: suspend (snapshot + stop) so connect() resumes it.
        // Aliases and the probe config stay, the id remains addressable.
        try {
          await client.suspend(id)
        } catch (err) {
          // A box that already vanished (TTL, external delete) has nothing
          // left to suspend: not an error at stop time.
          if (!(err instanceof ComputerApiError && err.status === 404)) throw err
        }
        return
      }
      await client.remove(id)
      // Free the per-process bookkeeping: session slot (done above), any
      // alias pointing at this id, and the probe config captured at
      // boot/connect — the box is gone, nothing should route here anymore.
      for (const [from, to] of idAliases) {
        if (to === id) idAliases.delete(from)
      }
      idAliases.delete(id)
      activeSessions.delete(id)
      controllerHolders.delete(id)
      probeClientConfigs.delete(id)
    },
    async pause(): Promise<void> {
      closeProxy()
      releaseSessionSlot(id)
      await detachController(client, id, config.sessionHolder)
      await client.suspend(id)
    },
    /** Release this session's controller slot without stopping or suspending
     *  the computer — the survivor half of a shared-box teardown. The box
     *  keeps running for the sessions still attached. Idempotent: once this
     *  process's slot count reaches zero no further detach is sent. */
    async detach(): Promise<void> {
      closeProxy()
      releaseSessionSlot(id)
      await detachController(client, id, config.sessionHolder)
    },
    async extendTimeout(): Promise<void> {
      // The controller sets a computer TTL at create time and has no
      // extend-timeout endpoint — nothing to renew. Kept as a no-op so a
      // host that re-arms on detach/activity still succeeds.
    },
    ...boxIo(client, id),
  }
}

/** In-box command/file I/O shared by session-owning and exec-only handles. */
function boxIo(
  client: ComputerControllerClient,
  id: string,
): Pick<BootedSandbox, "exec" | "readFile" | "writeFile"> {
  return {
    async exec(execOpts: SandboxExecOpts): Promise<SandboxExecResult> {
      // Resolve the default before the threshold check: an omitted timeout is
      // still a real 120s budget, and must not fall through to a single
      // synchronous request that the edge cuts at 100s.
      const effectiveTimeoutMs = execOpts.timeoutMs ?? 120_000
      if (effectiveTimeoutMs > DETACHED_EXEC_THRESHOLD_MS) {
        return detachedExec(createDetachedExecIo(client, id), execOpts.command, {
          timeoutMs: effectiveTimeoutMs,
          ...(execOpts.cwd !== undefined ? { cwd: execOpts.cwd } : {}),
          ...(execOpts.env !== undefined ? { env: execOpts.env } : {}),
        })
      }
      const startedAt = Date.now()
      const timeoutSec = Math.max(
        1,
        Math.min(EXEC_TIMEOUT_MAX_SEC, Math.ceil(effectiveTimeoutMs / 1000)),
      )
      const result = await hardExec(client, id, bashArgv(execOpts.command, execOpts.cwd, execOpts.env), timeoutSec)
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: Date.now() - startedAt,
      }
    },
    async readFile(path: string): Promise<Uint8Array> {
      return readBoxFile(client, id, path)
    },
    async writeFile(path: string, data: Uint8Array): Promise<void> {
      return writeBoxFile(client, id, path, data)
    },
  }
}

/** Read one file out of the box in controller-sized base64 chunks. */
async function readBoxFile(client: ComputerControllerClient, id: string, path: string): Promise<Uint8Array> {
  const exists = await hardExec(
    client,
    id,
    bashArgv(`test -f ${shQuote(path)} && exit 0 || exit 65`),
    15,
  )
  if (exists.exitCode !== 0) throw new Error(`computer "${id}": no file at ${JSON.stringify(path)}`)
  const chunks: Uint8Array[] = []
  for (let offset = 0; ; offset += READ_CHUNK_RAW) {
    const out = await hardExec(
      client,
      id,
      bashArgv(
        `dd if=${shQuote(path)} bs=${READ_CHUNK_RAW} skip=${offset / READ_CHUNK_RAW} 2>/dev/null | base64; exit 0`,
      ),
      60,
    )
    if (out.exitCode !== 0) {
      throw new Error(`computer "${id}": cannot read ${JSON.stringify(path)} (exit ${out.exitCode})`)
    }
    const decoded = Buffer.from(out.stdout.trim(), "base64")
    if (decoded.length === 0) break
    chunks.push(new Uint8Array(decoded))
    if (decoded.length < READ_CHUNK_RAW) break
  }
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const merged = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) {
    merged.set(chunk, cursor)
    cursor += chunk.length
  }
  return merged
}

/** Write one file into the box in controller-sized base64 chunks. */
async function writeBoxFile(
  client: ComputerControllerClient,
  id: string,
  path: string,
  data: Uint8Array,
): Promise<void> {
  const dir = path.replace(/\/[^/]*$/, "") || "/"
  await hardExec(client, id, bashArgv(`mkdir -p ${shQuote(dir)}`), 15)
  const b64 = Buffer.from(data).toString("base64")
  if (b64.length > 0) {
    await hardExec(client, id, bashArgv(`: > ${shQuote(path)}; exit 0`), 15)
  }
  for (let offset = 0; offset < b64.length; offset += WRITE_CHUNK_BASE64) {
    const chunk = b64.slice(offset, offset + WRITE_CHUNK_BASE64)
    const result = await hardExec(
      client,
      id,
      bashArgv(`printf %s ${shQuote(chunk)} | base64 -d >> ${shQuote(path)} && exit 0 || exit 65`),
      30,
    )
    if (result.exitCode !== 0) {
      throw new Error(`computer "${id}": cannot write ${JSON.stringify(path)} (exit ${result.exitCode})`)
    }
  }
}
