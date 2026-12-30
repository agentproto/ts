/**
 * TunnelRegistry — multi-tunnel public-URL manager.
 *
 * Manages a named set of cloudflared (or future provider) tunnels,
 * each forwarding a local port to a public URL. Independent from
 * RemoteController which handles the single "expose this gateway"
 * use-case with bearer-token gating. This registry is for the general
 * "create a public endpoint for any local port" surface.
 *
 * Lifecycle:
 *   create(input) → spawns provider, waits for URL, stores descriptor
 *   list()        → TunnelDescriptor[]
 *   get(id)       → TunnelDescriptor | undefined
 *   stop(id)      → SIGTERM provider, mark stopped
 *   shutdown()    → stop all active tunnels (called on daemon exit)
 *
 * Persistence: `~/.agentproto/tunnels.json` — descriptors survive
 * daemon restarts; active entries are marked "stopped" on next boot
 * since their child processes are gone (same GHOST pattern as
 * sessions.ts).
 */

import { agentprotoHome } from "../agentproto-home.js"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { homedir } from "node:os"
import { CLOUDFLARE_QUICK_SLUG } from "../remote-providers/quick.js"
import { CLOUDFLARE_NAMED_SLUG } from "../remote-providers/named.js"
import { CLOUDFLARE_MANAGED_SLUG } from "../remote-providers/cloudflare-managed.js"
import { CLOUDFLARE_PROVISIONED_SLUG } from "../remote-providers/cloudflare-provisioned.js"
import {
  CLOUDFLARE_TOKEN_SLUG,
  parseCloudflareTokenConfig,
  readConnectorTokenFile,
  validateCloudflareTokenHostname,
  type CloudflareTokenConfig,
} from "../remote-providers/cloudflare-token.js"
import { currentCallerProof } from "../operator-proof/context.js"
import { NGROK_SLUG } from "../remote-providers/ngrok.js"
import {
  fingerprintProcess,
  isPidAlive,
  killPid,
  type IdentityRetryHandle,
  type ProcessInfoReader,
} from "./process-identity.js"

import {
  resolveTunnelProvider,
  normalizeProviderSlug,
  builtinProviderCapabilities,
  type TunnelCreds,
} from "../remote-providers/registry.js"
import {
  TunnelStartAbortedError,
  type RemoteProvider,
  type TunnelHealth,
  type TunnelConnector,
} from "../remote-providers/types.js"
import { createLinkGuard, parseTtlMs, type LinkGuard } from "../remote-providers/link-guard.js"
import {
  classifyBootStartError,
  resolveBootRetryOptions,
  BootRetryManager,
  ProvisionedStartSpacer,
  TunnelStartFailure,
  type BootRetryOptions,
} from "./boot-retry.js"
import {
  appendToken,
  assertGatewayNotExposed,
  assertTokenTunnelFixedTarget,
  assertTokenTunnelNeedsFixedBearer,
  credentialSecretsFor,
  defaultAutostartForProvider,
  HOSTNAME_LIST_SLUGS,
  hostnamesOf,
  identityOf,
  makeAdoptedProvider,
  makeStubProvider,
  mergeCredsForDescriptor,
  normalizeHostname,
  PUBLIC_ACCESS_WARNING,
  redactSecrets,
  rootRequestOf,
  settleUnanswered,
  unidentifiedPidWarning,
  watchStartedProcessIdentity,
  withHost,
} from "./registry-support.js"

export type TunnelStatus = "starting" | "active" | "stopped" | "error"

/**
 * Provider identifier — an open set of slugs (built-in `cloudflare-quick` /
 * `cloudflare-named` / `ngrok`, legacy short names `quick` / `named`, or any
 * third-party `@scope/agentproto-adapter-<slug>`). Normalized to a canonical
 * slug only at resolve time, so persisted descriptors keep their original
 * value and need no migration.
 */
export type TunnelProvider = string

export interface TunnelDescriptor {
  id: string
  /** Optional user-friendly slug. Accepts id-or-name in stop/status calls. */
  name?: string
  /** Free-text label surfaced in list / CLI table. */
  label?: string
  provider: TunnelProvider
  targetHost: string
  targetPort: number
  publicUrl: string
  status: TunnelStatus
  pid: number | null
  /**
   * Opaque hash of the active connector's command line and OS start time,
   * persisted so boot verifies a reused pid still belongs to this tunnel
   * before adopting or signalling it. Never carries the raw command line.
   */
  pidIdentity?: string
  createdAt: string
  stoppedAt?: string
  lastError?: string
  /**
   * ISO time of the next scheduled autostart retry after a transient boot
   * failure (`status` stays `"error"` while a retry is pending). Cleared
   * when the retry succeeds, is cancelled (stop/delete/manual start/shutdown)
   * or exhausts its attempts.
   */
  retryAt?: string
  /** Consecutive failed autostart attempts so far while a retry is pending. */
  retryAttempt?: number
  /**
   * Whether the tunnel is relaunched on daemon boot (see `restoreOnBoot`).
   * Unset defaults to the provider's `capabilities.autostart` for keyed-off
   * stable providers (so stable named/provisioned/managed tunnels come back
   * by default); explicit `false` opts out. Quick/ephemeral-URL tunnels are
   * never default-autostarted (a relaunch gets a fresh random URL).
   */
  autostart?: boolean
  /**
   * `cloudflare-token` only: set when the owner stopped the tunnel through
   * `stop`, so a later boot keeps it stopped until it is explicitly started
   * again. Other providers never carry it.
   */
  stoppedByOwner?: boolean
  // ── named-provider fields (unset for quick) ──────────────────────
  /** Stable public hostname routed to this tunnel. */
  hostname?: string
  /** Cloudflare tunnel id or name (the `run` target). */
  tunnelId?: string
  /** Path to the tunnel credentials JSON (defaults under ~/.cloudflared). */
  credentialsFile?: string
  // ── managed-provider fields (cloudflare-managed) ─────────────────
  /**
   * Every hostname routed to the tunnel, primary (`hostname`) first. More
   * than one only during a hostname swap's overlap window — the old one
   * stays live until `removeHostname` retires it.
   */
  hostnames?: string[]
  /**
   * Live health from a self-monitoring provider: `active` (public hostname
   * answers from the app), `degraded` (edge 5xx / unreachable / cloudflared
   * restarting) or `error` (cloudflared crash-looping), with a `reason`.
   * Unset while stopped and for providers that don't monitor themselves.
   */
  health?: TunnelHealth
  /**
   * `ingress` designates this tunnel as the public address of the daemon's
   * push entry: webhooks are pointed at it, and only at it. With no tunnel
   * carrying the role, the active tunnels to the daemon's port are the
   * candidates, and several of them is an ambiguity (readiness says so).
   */
  role?: "ingress"
  // ── access guard fields (see link-guard.ts) ──────────────────────
  /**
   * `"private"` (default, including on descriptors persisted before this
   * field existed) puts a signed-link guard in front of the target before
   * handing it to the provider — `publicUrl` alone is a dead end without a
   * valid `?t=` token or cookie. `"public"` is the explicit opt-out: the
   * provider forwards straight to the target, exactly like every tunnel
   * before this field existed.
   */
  access?: "private" | "public"
  /** The raw `ttl` the tunnel was created with (e.g. "24h"), echoed back —
   *  informational only; `expiresAt` is the enforced value. Unset for
   *  `access: "public"` (no guard, no expiry). */
  ttl?: string
  /** ISO timestamp the current signed link stops working at. Unset for
   *  `access: "public"`. Refreshed by `revoke()`. */
  expiresAt?: string
  /**
   * The link to actually hand to a human: `publicUrl` with the current
   * guard token baked in (`?t=…`) for `access: "private"`, or identical to
   * `publicUrl` for `access: "public"`. Always read this, never
   * `publicUrl` alone, when you need something a browser can open.
   */
  url?: string
  /**
   * Caller-chosen stable identity (the provider contract's `key`), set only through
   * {@link TunnelRegistry.ensureKeyed}. When present it is the key handed to
   * stateful providers instead of `name-<id prefix>`, so a re-ensure or a
   * daemon boot reuses the SAME remote tunnel. At most one descriptor per key.
   */
  key?: string
  /** Keyed tunnels only: who the tunnel belongs to, so its owner finds it
   *  again without parsing the (derived, lossy) key. */
  owner?: TunnelOwner
  /** Keyed tunnels only: the hostname the caller requested (normalized), kept
   *  apart from `hostname` because a provider may assign another name. */
  hostnameRequest?: string
  /**
   * `cloudflare-provisioned` only: the hostname root asked of the
   * provisioning service (e.g. `agentproto.cloud`), normalized. Unset = the
   * service picks (the API key's root, else its default). Replayed on every
   * start so a restart stays on the same root.
   */
  root?: string
  /** Set only for `access: "public"` — surfaced back to the caller (and
   *  logged) since skipping the guard is the one choice here with real
   *  blast radius if picked by habit instead of intent. */
  warning?: string
}

/** The app service a keyed tunnel was created for (AIP-53 `expose`). */
export interface TunnelOwner {
  appId: string
  service: string
}

interface TunnelEntry {
  desc: TunnelDescriptor
  provider: RemoteProvider
  guard?: LinkGuard
  /**
   * PID read from a persisted `active`/`starting` descriptor before
   * `loadFromDisk` ghosts it. If the process is still alive at boot (the
   * daemon crashed or was killed without stopping its child), restore/start
   * adopts it instead of spawning a second cloudflared.
   */
  orphanPid?: number
  /** Persisted process fingerprint belonging to `orphanPid`. */
  orphanIdentity?: string
  /** Credential values scrubbed from provider log lines / errors. */
  secrets?: string[]
  /** Pending boot autostart retry timer (if any) and its identity token. */
  bootRetry?: ReturnType<typeof setTimeout>
  generation?: number
  deleting?: boolean
  /** Pending retry for this start's process identity. */
  identityRetry?: IdentityRetryHandle
  /** Live pid from a previous run that could not be identified (may still be up). */
  unidentifiedLivePid?: number
  /** cloudflare-token: descriptor state was moved to error by a health report. */
  healthError?: boolean
  /** cloudflare-token: the last stop was not confirmed; verify exit before clearing pid. */
  tokenStopUnconfirmed?: boolean
}

export interface CreateTunnelInput {
  targetPort: number
  /** See `TunnelDescriptor.role`. */
  role?: "ingress"
  provider?: TunnelProvider
  name?: string
  label?: string
  targetHost?: string
  /** Relaunch this tunnel on daemon boot. Defaults to the provider's
   *  `capabilities.autostart` for stable providers; `false` opts out. */
  autostart?: boolean
  // ── required when provider === "named" ───────────────────────────
  /** Stable public hostname (e.g. app.example.com). */
  hostname?: string
  /** Cloudflare tunnel id or name to `run`. */
  tunnelId?: string
  /** Path to the credentials JSON (defaults to ~/.cloudflared/<tunnelId>.json). */
  credentialsFile?: string
  /**
   * Explicit opt-out of the access guard — the tunnel forwards straight to
   * the target, exactly like every tunnel before the guard existed. Default
   * false: every tunnel is private-by-default (signed link, TTL, instant
   * revoke) unless this is set.
   */
  public?: boolean
  /** TTL for the signed link, e.g. "1h" / "24h" / "7d" (default "24h", see
   *  `parseTtlMs`). Ignored when `public` is set — a public tunnel has no
   *  guard and so no expiry of its own. */
  ttl?: string
  /** Stable identity, see {@link TunnelDescriptor.key}. Use `ensureKeyed`;
   *  `create` refuses a key that is already registered. */
  key?: string
  /** Keyed tunnels only, see {@link TunnelDescriptor.owner}. */
  owner?: TunnelOwner
  /** `cloudflare-provisioned` only, see {@link TunnelDescriptor.root}. */
  root?: string
}

export interface TunnelRegistryOptions {
  /** Absolute path for persistence file. Defaults to ~/.agentproto/tunnels.json */
  persistPath?: string
  /** Absolute path to workspace — used as scratch dir for provider config files. */
  workspace?: string
  /** Hook for surfacing provider log lines. */
  onLog?: (line: string) => void
  /**
   * Read stored credentials for a provider slug. Lets the lifecycle build a
   * provider that keeps its secrets in the creds store (e.g. ngrok's authtoken,
   * or any third-party provider) rather than on the descriptor. Injected by the
   * daemon (index.ts); descriptor-carried config (named's hostname/tunnelId)
   * still takes precedence.
   */
  readCreds?: (slug: string) => Promise<TunnelCreds | null>
  /**
   * The daemon's own gateway. A `public` tunnel (no access guard) to this
   * port is refused while `isProtected()` is false: the gateway only
   * demands its bearer on non-local requests in bearer mode
   * (`remote_enable` / static `auth`), so such a tunnel would publish
   * sessions, MCP and commands to anyone with the URL.
   */
  gatewayGuard?: { port: number; isProtected: () => boolean; fixedBearerActive?: () => boolean }
  /** Process liveness probe (tests). Defaults to `process.kill(pid, 0)`. */
  isProcessAlive?: (pid: number) => boolean
  /** Process-identity probe (tests only); overrides the fingerprint check. */
  isConnectorProcess?: (pid: number, provider: string) => boolean
  /** Process fingerprint reader (tests); defaults to cmdline+start-time hash. */
  readProcessFingerprint?: (pid: number) => string | null
  /** Process-info reader (tests) feeding the process fingerprint. */
  readProcessInfo?: ProcessInfoReader
  /** Retry timer seam (tests). Defaults to an unref'd timer. */
  after?: (ms: number, fn: () => void) => () => void
  /** Clock seam for the identity retry window (tests). Defaults to `Date.now`. */
  now?: () => number
  /** Signal seam (tests). Defaults to `process.kill(pid, signal)`. */
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void
  /** Boot autostart retry policy (delays, attempts, provisioned spacing). */
  bootRetry?: BootRetryOptions
  /**
   * Upper bound for a cloudflare-token stop/orphan-exit wait (default 5 s,
   * above the provider's 3 s SIGTERM→SIGKILL grace). Past it the stop is not
   * confirmed, the pid is kept and the queue is freed.
   */
  transitionTimeoutMs?: number
  /**
   * Upper bound for a cloudflare-token provider start (default 8 s, above
   * the 3 s cloudflared --version preflight). A start that resolves after
   * this bound is still tracked and stopped.
   */
  startTimeoutMs?: number
}

const TUNNELS_FILE_PATH = (): string =>
  resolve(agentprotoHome(), "tunnels.json")

const HISTORY_CAP = 50

interface PersistedTunnels {
  savedAt: string
  tunnels: TunnelDescriptor[]
}

export class TunnelRegistry {
  private readonly tunnels = new Map<string, TunnelEntry>()
  private readonly persistPath: string
  private readonly workspace: string
  private readonly onLog: ((line: string) => void) | undefined
  private readonly readCreds:
    | ((slug: string) => Promise<TunnelCreds | null>)
    | undefined
  private readonly gatewayGuard: TunnelRegistryOptions["gatewayGuard"]
  private readonly isProcessAlive: (pid: number) => boolean
  private readonly isConnectorProcess?: TunnelRegistryOptions["isConnectorProcess"]
  private readonly readProcessInfo?: ProcessInfoReader
  private readonly readProcessFingerprint: (pid: number) => string | null
  private readonly after?: (ms: number, fn: () => void) => () => void
  private readonly now?: () => number
  private readonly killProcess: (pid: number, signal?: NodeJS.Signals) => void
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private readonly changeListeners = new Set<() => void>()
  private closed = false
  /** Per-key in-flight chain for `ensureKeyed`: two concurrent ensures of the
   *  same key must never both miss and create two tunnels. */
  private readonly keyLocks = new Map<string, Promise<unknown>>()
  /** One transition queue per cloudflare-token tunnel (start, stop, shutdown). */
  private readonly tokenTransitions = new Map<string, Promise<unknown>>()
  /**
   * In-flight cloudflare-token stops: a simultaneous second stop shares the
   * first promise. Once that attempt settles (even rejected as unconfirmed),
   * a later stop launches a fresh attempt in the same queue.
   */
  private readonly tokenStops = new Map<string, Promise<boolean>>()
  private readonly transitionTimeoutMs: number
  private readonly startTimeoutMs: number
  private readonly bootRetry: BootRetryManager<TunnelEntry>
  private readonly provisionedSpacer: ProvisionedStartSpacer

  constructor(opts: TunnelRegistryOptions = {}) {
    this.persistPath = opts.persistPath ?? TUNNELS_FILE_PATH()
    this.workspace = opts.workspace ?? homedir()
    this.onLog = opts.onLog
    this.readCreds = opts.readCreds
    this.gatewayGuard = opts.gatewayGuard
    this.isProcessAlive = opts.isProcessAlive ?? isPidAlive
    this.isConnectorProcess = opts.isConnectorProcess
    this.readProcessInfo = opts.readProcessInfo
    this.readProcessFingerprint =
      opts.readProcessFingerprint ??
      (opts.readProcessInfo ? pid => fingerprintProcess(pid, opts.readProcessInfo) : fingerprintProcess)
    this.after = opts.after
    this.now = opts.now
    this.transitionTimeoutMs = opts.transitionTimeoutMs ?? 5_000
    // Tests that shorten the stop bound also shorten the start bound unless
    // they set it explicitly; production keeps the start bound above the 3 s
    // cloudflared preflight.
    this.startTimeoutMs =
      opts.startTimeoutMs ??
      (opts.transitionTimeoutMs !== undefined ? this.transitionTimeoutMs : 8_000)
    this.killProcess = opts.killProcess ?? killPid
    const bootRetryConfig = resolveBootRetryOptions(opts.bootRetry)
    this.bootRetry = new BootRetryManager<TunnelEntry>({
      config: bootRetryConfig,
      onLog: line => this.onLog?.(line),
      onChange: () => this.schedulePersist(),
      run: async (entry, attempt, generation) => {
        if (this.ownsAttempt(entry, generation)) await this.bootStartEntry(entry, attempt)
      },
    })
    this.provisionedSpacer = new ProvisionedStartSpacer(bootRetryConfig.provisionedSpacingMs)

    this.loadFromDisk()
  }

  /**
   * A hostname served by two live tunnels with different targets is load
   * balanced by the edge across both connectors: roughly every other request
   * lands on the wrong service (webhook deliveries answered 403 by a link
   * guard, 502 by a stopped app). Refuse it up front and name the tunnel in
   * the way. Same hostname, same target AND same access is a harmless replica;
   * a guarded and an unguarded connector on one hostname would let about half
   * of the requests skip the link guard.
   */
  private assertHostnameNotSplit(
    hostname: string | undefined,
    targetHost: string,
    targetPort: number,
    access: "public" | "private",
    exceptId?: string,
  ): void {
    if (!hostname) return
    const wanted = normalizeHostname(hostname)
    for (const { desc } of this.tunnels.values()) {
      if (desc.id === exceptId) continue
      if (desc.status !== "starting" && desc.status !== "active") continue
      const served = [...(desc.hostnames ?? []), ...(desc.hostname ? [desc.hostname] : [])].map(normalizeHostname)
      if (!served.includes(wanted)) continue
      if (desc.targetPort === targetPort && desc.targetHost === targetHost && (desc.access ?? "private") === access) continue
      throw new Error(
        `hostname "${wanted}" is already served by active tunnel ${desc.id}${desc.name ? ` ("${desc.name}")` : ""} on ${desc.targetHost}:${desc.targetPort}; ` +
          `a second tunnel on ${targetHost}:${targetPort} (${access}) would split its traffic between two services. ` +
          "Stop the other tunnel or use a different hostname.",
      )
    }
  }

  async create(input: CreateTunnelInput): Promise<TunnelDescriptor> {
    const id = randomUUID()
    const provider = input.provider ?? "quick"
    const slug = normalizeProviderSlug(provider)
    const targetHost = input.targetHost ?? "127.0.0.1"
    const isToken = slug === CLOUDFLARE_TOKEN_SLUG
    if (isToken) this.assertTokenOperatorProof(provider, "created")

    // Named tunnels need a stable hostname + a tunnel id to `run`. Fail
    // fast here rather than letting cloudflared error out cryptically.
    if (slug === CLOUDFLARE_NAMED_SLUG) {
      if (!input.hostname || !input.tunnelId) {
        throw new Error(
          'named tunnel requires both "hostname" and "tunnelId" ' +
            "(the cloudflared tunnel you provisioned with `cloudflared tunnel create`).",
        )
      }
    }

    let hostname = input.hostname
    // Provisioned: the hostname is an optional request — the provisioner
    // assigns one when it's omitted.
    if (hostname && slug === CLOUDFLARE_PROVISIONED_SLUG) {
      hostname = normalizeHostname(hostname)
    }
    if (slug === CLOUDFLARE_MANAGED_SLUG) {
      if (!hostname) {
        throw new Error(
          'cloudflare-managed tunnel requires "hostname" (e.g. app.example.com on a zone ' +
            "configured via setup_tunnel_provider).",
        )
      }
      hostname = normalizeHostname(hostname)
    }
    if (isToken) {
      // The hostname configured at setup is authoritative: the requested one
      // must match it (compared here, never trusted over the stored value).
      const configured = await this.tokenConfig(provider)
      if (!input.hostname) {
        throw new Error(
          'cloudflare-token tunnel requires "hostname" (the hostname configured with ' +
            "setup_tunnel_provider).",
        )
      }
      const wanted = validateCloudflareTokenHostname(input.hostname)
      if (wanted !== configured.hostname) {
        throw new Error(
          `cloudflare-token: hostname "${wanted}" does not match the hostname configured with ` +
            `setup_tunnel_provider ("${configured.hostname}")`,
        )
      }
      hostname = configured.hostname
      assertTokenTunnelFixedTarget(this.gatewayGuard, {
        provider,
        targetHost,
        targetPort: input.targetPort,
        access: input.public === true ? "public" : "private",
      })
    }
    const root = rootRequestOf(provider, input.root)

    this.assertHostnameNotSplit(hostname, targetHost, input.targetPort, input.public ? "public" : "private")

    assertTokenTunnelNeedsFixedBearer(this.gatewayGuard, { provider })
    assertGatewayNotExposed(this.gatewayGuard, {
      access: input.public ? "public" : "private",
      targetHost,
      targetPort: input.targetPort,
    })

    if (input.key !== undefined && this.findEntryByKey(input.key)) {
      throw new Error(`tunnel key "${input.key}" is already registered (use ensureKeyed)`)
    }

    if (input.name) {
      const conflict = this.findByIdOrName(input.name)
      if (conflict && (conflict.status === "starting" || conflict.status === "active")) {
        throw new Error(
          `tunnel name "${input.name}" already in use by active tunnel ${conflict.id}`,
        )
      }
    }

    const autostart =
      input.key !== undefined
        ? undefined
        : input.autostart ?? defaultAutostartForProvider(provider)
    const desc: TunnelDescriptor = {
      id,
      provider,
      targetHost,
      targetPort: input.targetPort,
      publicUrl: "",
      status: "starting",
      pid: null,
      createdAt: new Date().toISOString(),
      ...(input.name ? { name: input.name } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...(autostart === true ? { autostart: true } : {}),
      ...(autostart === false ? { autostart: false } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(hostname ? { hostname } : {}),
      ...(hostname && HOSTNAME_LIST_SLUGS.has(normalizeProviderSlug(provider))
        ? { hostnames: [hostname] }
        : {}),
      ...(input.tunnelId ? { tunnelId: input.tunnelId } : {}),
      ...(input.credentialsFile ? { credentialsFile: input.credentialsFile } : {}),
      ...(root ? { root } : {}),
      ...(input.key !== undefined
        ? {
            key: input.key,
            ...(input.owner ? { owner: { ...input.owner } } : {}),
            ...(input.hostname ? { hostnameRequest: normalizeHostname(input.hostname) } : {}),
          }
        : {}),
      access: input.public ? "public" : "private",
      ...(input.public
        ? { warning: PUBLIC_ACCESS_WARNING }
        : { ttl: input.ttl ?? "24h" }),
    }
    if (input.public) this.onLog?.(`[tunnel] ${id}: ${PUBLIC_ACCESS_WARNING}`)

    const prov = await this.pickProviderForTest(provider, desc)
    const entry: TunnelEntry = { desc, provider: prov }
    this.tunnels.set(id, entry)
    this.schedulePersist()

    try {
      await this.startEntry(entry)
    } catch (err) {
      this.advanceGeneration(entry)
      this.bootRetry.cancel(entry, false)
      // A failed start leaves no ghost descriptor — except for providers that
      // may already own remote state (managed/provisioned): keep their error
      // descriptor so `purge`/`delete` can still clean it up remotely.
      if (!HOSTNAME_LIST_SLUGS.has(normalizeProviderSlug(desc.provider)) && this.tunnels.get(id) === entry) {
        this.tunnels.delete(id)
        this.schedulePersist()
        if (this.persistTimer !== null) {
          clearTimeout(this.persistTimer)
          this.persistTimer = null
        }
        this.persistNow()
      }
      throw err
    }
    return { ...desc }
  }

  /**
   * Idempotent create on a stable `key` (the provider contract's `create` semantics): returns
   * the descriptor already registered under `key` when it is running with the
   * same target, access and hostname request; restarts it in place (same
   * descriptor, same provider key, so the same remote tunnel) when it is
   * stopped, errored or its config changed; and only creates a new one when
   * no descriptor holds the key. A provider change deletes the old tunnel
   * first. Never leaves two descriptors with one key. Not autostart: the
   * owner of the key re-ensures it on boot.
   */
  async ensureKeyed(input: CreateTunnelInput & { key: string }): Promise<TunnelDescriptor> {
    if (this.isTokenProvider(input.provider ?? "quick")) {
      this.assertTokenOperatorProof(input.provider ?? "quick", "created or started")
    }
    const prev = this.keyLocks.get(input.key) ?? Promise.resolve()
    const run = prev.then(
      () => this.ensureKeyedNow(input),
      () => this.ensureKeyedNow(input),
    )
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.keyLocks.set(input.key, tail)
    void tail.then(() => {
      if (this.keyLocks.get(input.key) === tail) this.keyLocks.delete(input.key)
    })
    return run
  }

  private async ensureKeyedNow(input: CreateTunnelInput & { key: string }): Promise<TunnelDescriptor> {
    const { autostart: _autostart, ...rest } = input
    const provider = input.provider ?? "quick"
    if (this.isTokenProvider(provider)) {
      const configured = await this.tokenConfig(provider)
      if (!input.hostname) {
        throw new Error(
          'cloudflare-token tunnel requires "hostname" (the hostname configured with setup_tunnel_provider).',
        )
      }
      const wanted = validateCloudflareTokenHostname(input.hostname)
      if (wanted !== configured.hostname) {
        throw new Error(
          `cloudflare-token: hostname "${wanted}" does not match the hostname configured with setup_tunnel_provider`,
        )
      }
      assertTokenTunnelFixedTarget(this.gatewayGuard, {
        provider,
        targetHost: input.targetHost ?? "127.0.0.1",
        targetPort: input.targetPort,
        access: input.public === true ? "public" : "private",
      })
    }
    const entry = this.findEntryByKey(input.key)
    if (!entry) return this.create(rest)
    if (entry.deleting) throw new Error(`tunnel "${entry.desc.id}" is being deleted`)
    const desc = entry.desc
    if (normalizeProviderSlug(desc.provider) !== normalizeProviderSlug(provider)) {
      await this.delete(desc.id)
      return this.create(rest)
    }
    const access = input.public ? "public" : "private"
    const targetHost = input.targetHost ?? "127.0.0.1"
    const request = input.hostname ? normalizeHostname(input.hostname) : undefined
    const root = rootRequestOf(provider, input.root)
    const live = desc.status === "active" || desc.status === "starting"
    const changed =
      desc.targetPort !== input.targetPort ||
      desc.targetHost !== targetHost ||
      (desc.access ?? "private") !== access ||
      desc.hostnameRequest !== request ||
      desc.root !== root
    if (live && !changed) return { ...desc }
    this.assertHostnameNotSplit(request, targetHost, input.targetPort, access, desc.id)
    if (live) await this.stop(desc.id)
    else if (changed) await this.stop(desc.id)
    const generation = this.advanceGeneration(entry)
    if (!changed) {
      const prep = this.prepareOrphanToken(entry)
      if (prep) await prep
      if (
        !this.ownsAttempt(entry, generation) ||
        this.closed ||
        entry.deleting ||
        (this.isTokenProvider(provider) && desc.stoppedByOwner)
      ) {
        return { ...desc }
      }
      if (this.adoptExistingProcess(entry)) return { ...desc }
    }

    desc.targetPort = input.targetPort
    desc.targetHost = targetHost
    desc.access = access
    if (input.public) {
      desc.warning = PUBLIC_ACCESS_WARNING
      delete desc.ttl
      delete desc.expiresAt
    } else {
      desc.ttl = input.ttl ?? desc.ttl ?? "24h"
      delete desc.warning
    }
    if (request !== desc.hostnameRequest) {
      if (request !== undefined) {
        desc.hostname = request
        if (HOSTNAME_LIST_SLUGS.has(normalizeProviderSlug(provider))) desc.hostnames = [request]
        desc.hostnameRequest = request
      } else {
        // The request was dropped: forget the old name too, or the restart
        // would hand it to the provider again. The provider assigns one.
        delete desc.hostnameRequest
        delete desc.hostname
        delete desc.hostnames
      }
    }
    if (root !== desc.root) {
      if (root !== undefined) desc.root = root
      else delete desc.root
      // The routed names belong to the old root: without an explicit
      // request, let the service assign one under the new root.
      if (request === undefined) {
        delete desc.hostname
        delete desc.hostnames
      }
    }
    if (input.tunnelId) desc.tunnelId = input.tunnelId
    if (input.credentialsFile) desc.credentialsFile = input.credentialsFile
    if (input.label) desc.label = input.label
    if (input.owner) desc.owner = { ...input.owner }
    desc.publicUrl = ""
    delete desc.url
    this.schedulePersist()
    const built = await this.pickProviderForTest(desc.provider, desc)
    if (!this.ownsAttempt(entry, generation)) return { ...desc }
    entry.provider = built
    await this.startEntry(entry, generation)
    return { ...desc }
  }

  /** The descriptor registered under a stable `key`, if any. */
  findByKey(key: string): TunnelDescriptor | undefined {
    const entry = this.findEntryByKey(key)
    return entry ? { ...entry.desc } : undefined
  }

  /**
   * Drive an entry's provider through start and fold the result back into
   * its descriptor. On failure the descriptor is marked `error` and the
   * error re-thrown (callers that want best-effort — e.g. boot restore —
   * catch it). Shared by `create` and `restoreOnBoot`.
   */
  private ownsAttempt(entry: TunnelEntry, generation: number): boolean {
    return !this.closed && entry.generation === generation && this.tunnels.get(entry.desc.id) === entry
  }

  private advanceGeneration(entry: TunnelEntry): number {
    entry.identityRetry?.cancel()
    entry.identityRetry = undefined
    entry.generation = (entry.generation ?? 0) + 1
    return entry.generation
  }

  private async startEntry(entry: TunnelEntry, generation = this.advanceGeneration(entry)): Promise<void> {
    const { desc, provider } = entry
    const isActive = () => this.ownsAttempt(entry, generation)
    if (!isActive()) return
    // Re-checked on every start: an autostart tunnel restored at boot must
    // not come back unguarded if bearer mode was turned off since.
    try {
      assertTokenTunnelNeedsFixedBearer(this.gatewayGuard, desc)
      assertGatewayNotExposed(this.gatewayGuard, desc)
      if (this.isTokenProvider(desc.provider)) {
        const livePid = this.liveTokenProcessPid(entry)
        if (livePid !== undefined) {
          throw new Error(
            `tunnel "${desc.name ?? desc.id}" still has a live connector process (pid ${livePid}); stop not confirmed`,
          )
        }
        assertTokenTunnelFixedTarget(this.gatewayGuard, desc)
        const configured = await this.tokenConfig(desc.provider)
        const descHost = desc.hostname ? validateCloudflareTokenHostname(desc.hostname) : ""
        if (descHost !== configured.hostname) {
          throw new Error(
            "cloudflare-token: the tunnel hostname does not match the hostname configured with setup_tunnel_provider",
          )
        }
      }
      if (!isActive()) return
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err)
      const stuck = entry.unidentifiedLivePid
      const message =
        stuck !== undefined
          ? `${base} WARNING: connector process ${stuck} from a previous run could not be identified and may still be up; stop it manually.`
          : base
      desc.status = "error"
      desc.lastError = message
      this.schedulePersist()
      throw new Error(message)
    }
    // A tunnel restored at boot (or restarted) must not take back a hostname
    // another live tunnel owns for a different target in the meantime.
    try {
      const access = desc.access ?? "private"
      for (const hostname of [...(desc.hostnames ?? []), ...(desc.hostname ? [desc.hostname] : [])]) {
        this.assertHostnameNotSplit(hostname, desc.targetHost, desc.targetPort, access, desc.id)
      }
    } catch (err) {
      desc.status = "error"
      desc.lastError = err instanceof Error ? err.message : String(err)
      this.schedulePersist()
      throw err
    }
    desc.status = "starting"
    delete desc.lastError
    delete desc.health
    delete desc.retryAt
    delete desc.retryAttempt
    entry.healthError = undefined
    const secrets = await credentialSecretsFor(this.readCreds, desc)
    if (!isActive()) return
    entry.secrets = secrets
    const redact = (line: string): string => redactSecrets(line, secrets)
    this.schedulePersist()

    const workspaceDir = this.workspace
    await mkdir(join(workspaceDir, ".agentproto"), { recursive: true }).catch(() => {
      // ignore if already exists or not writable
    })
    if (!isActive()) return

    // Public opts out of the guard entirely — the provider forwards
    // straight to the real target, same as before this field existed.
    // Otherwise every tunnel gets a fresh guard (new secret each start/
    // restart — a link issued before a daemon restart dies with it, by
    // design: a secret that silently survives a restart is a secret that
    // outlives anyone's expectation of it).
    let guard: LinkGuard | undefined
    let guardToken: string | undefined
    let target = { host: desc.targetHost, port: desc.targetPort }
    if (desc.access !== "public") {
      guard = createLinkGuard({
        target,
        ttlMs: parseTtlMs(desc.ttl),
        onLog: line => this.onLog?.(line),
      })
      const handle = await guard.start()
      if (!isActive()) {
        await guard.stop().catch(() => {})
        return
      }
      target = { host: "127.0.0.1", port: handle.port }
      guardToken = handle.token
      desc.expiresAt = handle.expiresAt
    }

    let result: Awaited<ReturnType<RemoteProvider["start"]>>
    let unanswered = false
    let starting: ReturnType<RemoteProvider["start"]> | undefined
    let startTimedOut = false
    try {
      starting = provider.start({
        target,
        workspace: workspaceDir,
        onLog: line => this.onLog?.(redact(line)),
        tunnel: identityOf(desc),
        onSpawnPid: pid => this.recordSpawnedPid(entry, generation, pid),
        onHealth: health => {
          // A cloudflare-token tunnel whose health went to error may recover on
          // a later "active" report; every other provider keeps its old status.
          const recovering = entry.healthError === true && desc.status === "error"
          // Ignore late probes landing after a stop.
          if (!isActive() || (desc.status !== "active" && desc.status !== "starting" && !recovering)) return
          desc.health = health.reason
            ? { ...health, reason: redact(health.reason) }
            : health
          if (unanswered && desc.status === "starting") settleUnanswered(entry)
          if (this.isTokenProvider(desc.provider)) {
            if (health.state === "error") {
              desc.status = "error"
              if (desc.health.reason) desc.lastError = desc.health.reason
              entry.healthError = true
            } else if (health.state === "active" && entry.healthError) {
              desc.status = "active"
              delete desc.lastError
              entry.healthError = false
            }
          }
          this.schedulePersist()
        },
      })
      const isToken = this.isTokenProvider(desc.provider)
      result = isToken
        ? await this.withTransitionTimeout(starting, "tunnel start", this.startTimeoutMs, () => {
            startTimedOut = true
          })
        : await starting
    } catch (err) {
      if (startTimedOut && starting && this.isTokenProvider(desc.provider)) {
        // A timed-out provider.start may still spawn a connector later. Never
        // drop that late result unsupervised: stop it (bounded) when it lands.
        void starting.then(
          late => this.stopLateTokenStart(entry, provider, generation, late.pid),
          () => {},
        )
      }
      await guard?.stop().catch(() => {
        // best-effort — the provider start already failed
      })
      // The provider saw a `stop()` land mid-start and already reaped its
      // own process, or the attempt was cancelled while in flight. That is
      // an abort, not a failure: settle as `stopped` and resolve.
      if (!isActive()) return
      if (err instanceof TunnelStartAbortedError) {
        this.bootRetry.cancel(entry, false)
        this.markStopped(desc)
        return
      }
      const message = redact(err instanceof Error ? err.message : String(err))
      desc.status = "error"
      desc.lastError = message
      this.schedulePersist()
      throw new TunnelStartFailure(message, classifyBootStartError(err))
    }

    // The registry was shut down or the attempt was cancelled while this
    // start was in flight. Do not leak the freshly-spawned child: stop it
    // right away and keep the descriptor from going `active`.
    if (!isActive()) {
      // `shutdown()` may already have stopped this provider; third-party
      // providers must tolerate a repeat `stop()`.
      const stopCleanup = provider.stop().catch(() => {})
      if (this.isTokenProvider(desc.provider)) {
        await this.withTransitionTimeout(stopCleanup, "tunnel stop", this.transitionTimeoutMs).catch(() => {})
      } else {
        await stopCleanup
      }
      try {
        await guard?.stop()
      } catch {
        // swallow
      }
      return
    }

    entry.guard = guard
    desc.publicUrl = result.publicUrl
    desc.pid = result.pid
    delete desc.pidIdentity
    if (result.tunnelId) desc.tunnelId = result.tunnelId
    if (result.hostnames && result.hostnames.length > 0) {
      desc.hostnames = [...result.hostnames]
      desc.hostname = result.hostnames[0]
    }
    desc.url = guardToken ? appendToken(result.publicUrl, guardToken) : result.publicUrl
    delete desc.stoppedAt
    desc.status = (unanswered = result.unanswered === true) ? "starting" : "active"
    if (unanswered) settleUnanswered(entry)
    this.schedulePersist()
    if (result.pid) this.watchIdentity(entry, result.pid, generation)
  }

  /**
   * Record a connector pid announced by a self-supervising provider (initial
   * spawn or crash restart) and save it at once, so the next daemon run can
   * identify and stop the real live connector even without the bearer.
   */
  private recordSpawnedPid(entry: TunnelEntry, generation: number, pid: number): void {
    if (!this.ownsAttempt(entry, generation)) return
    if (!Number.isInteger(pid) || pid <= 0) return
    entry.desc.pid = pid
    delete entry.desc.pidIdentity
    this.watchIdentity(entry, pid, generation)
    this.schedulePersist()
    this.persistNow()
  }

  private watchIdentity(entry: TunnelEntry, pid: number, generation: number): void {
    const { desc } = entry
    entry.identityRetry?.cancel()
    entry.identityRetry = watchStartedProcessIdentity({
      pid,
      read: this.readProcessFingerprint,
      isCurrent: () => this.ownsAttempt(entry, generation) && desc.pid === pid,
      isAlive: this.isProcessAlive,
      onIdentity: identity => {
        desc.pidIdentity = identity
        this.schedulePersist()
        this.persistNow()
      },
      onUnreadable: () => this.onLog?.(unidentifiedPidWarning(desc.id, pid)),
      after: this.after,
      now: this.now,
    })
  }

  private markStopped(desc: TunnelDescriptor): void {
    desc.status = "stopped"
    desc.stoppedAt = new Date().toISOString()
    desc.pid = null
    delete desc.pidIdentity
    delete desc.health
    delete desc.url
    delete desc.lastError
    delete desc.retryAt
    delete desc.retryAttempt
    this.schedulePersist()
  }

  /**
   * Relaunch every `autostart` tunnel that isn't currently running
   * (`stopped`, or `error` from a failed earlier start such as the
   * unprotected-gateway refusal, which a later boot may now satisfy). Called
   * once on daemon boot — `loadFromDisk` has already ghosted formerly-live
   * entries to `stopped` and given autostart ones a real provider. Quick
   * tunnels are skipped (a relaunch yields a fresh random URL, defeating
   * the point); named tunnels come back on their stable hostname.
   *
   * Best-effort: a provider that fails to start leaves its descriptor in
   * `error` and the others still come up.
   */
  async restoreOnBoot(): Promise<void> {
    if (this.closed) return
    const entries = Array.from(this.tunnels.values())
    // Reap ghosts that boot will not restore (explicit opt-out, quick, or a
    // private keyed connector that cannot be adopted without its old guard).
    // A public keyed orphan stays available for its owner's `ensureKeyed`
    // adoption pass; `shutdown()` reaps it if nobody claims it.
    for (const entry of entries) {
      if (entry.orphanPid === undefined) continue
      const restorable =
        this.shouldRestoreOnBoot(entry.desc) &&
        (entry.desc.status === "stopped" || entry.desc.status === "error")
      if (restorable) continue
      if (entry.desc.key !== undefined && entry.desc.access === "public") continue
      if (this.isTokenProvider(entry.desc.provider)) {
        // A token orphan is only forgotten once its exit is confirmed; a
        // failed bounded stop keeps pid/fingerprint on disk for the next run.
        const error = await this.stopTokenOrphan(entry)
        if (error) {
          this.markTokenStopUnconfirmed(entry, [error])
        } else {
          this.flushPersistNow()
        }
      } else {
        this.reapOrphan(entry)
      }
    }
    const toStart = entries.filter(
      e => !e.deleting && this.shouldRestoreOnBoot(e.desc) &&
        (e.desc.status === "stopped" || e.desc.status === "error"),
    ).map(entry => ({ entry, generation: entry.generation }))
    for (const { entry, generation } of toStart) {
      if (this.closed || entry.generation !== generation || this.tunnels.get(entry.desc.id) !== entry) continue
      // Autostart eligibility is data-driven: a provider whose public URL is
      // NOT stable across restarts (e.g. cloudflare-quick) gets a fresh URL on
      // relaunch, defeating the point — skip it. Read by slug so it holds even
      // for a test-injected mock that carries no capabilities. Third-party
      // providers (caps unknown here) are attempted.
      const caps = builtinProviderCapabilities(entry.desc.provider)
      const slug = normalizeProviderSlug(entry.desc.provider)
      // Only quick tunnels are inherently ephemeral. An explicitly autostart
      // ngrok tunnel opts into relaunch even without a reserved domain (new
      // URL), while its reserved-domain form stays stable across restarts.
      const ephemeral =
        slug === CLOUDFLARE_QUICK_SLUG || (caps?.stableUrl === false && slug !== NGROK_SLUG)
      if (ephemeral) {
        if (this.isTokenProvider(entry.desc.provider)) {
          const error = await this.stopTokenOrphan(entry)
          if (error) this.markTokenStopUnconfirmed(entry, [error])
          else this.flushPersistNow()
        } else {
          this.reapOrphan(entry)
        }
        this.onLog?.(
          `[tunnel] skipping autostart for ephemeral-URL tunnel ${entry.desc.name ?? entry.desc.id} ` +
            `(URL would change on relaunch — use a stable-URL provider)`,
        )
        continue
      }
      this.onLog?.(
        `[tunnel] autostart: relaunching ${entry.desc.name ?? entry.desc.id} → ${entry.desc.hostname ?? "?"}`,
      )
      await this.bootStartEntry(entry, 1)
    }
  }

  /** One boot autostart attempt (initial or retry) plus retry scheduling. */
  private async bootStartEntry(entry: TunnelEntry, attempt: number): Promise<void> {
    const generation = this.advanceGeneration(entry)
    const active = () => this.ownsAttempt(entry, generation)
    const provisioned = normalizeProviderSlug(entry.desc.provider) === CLOUDFLARE_PROVISIONED_SLUG
    try {
      if (provisioned) {
        await this.provisionedSpacer.run(async () => {
          if (active()) await this.bootStartAttempt(entry, generation)
        })
      } else {
        await this.bootStartAttempt(entry, generation)
      }
      if (active()) this.bootRetry.clear(entry, true)
    } catch (err) {
      if (!active()) return
      const info =
        err instanceof TunnelStartFailure
          ? {
              transient: err.transient,
              ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
            }
          : classifyBootStartError(err)
      const message = redactSecrets(
        err instanceof Error ? err.message : String(err),
        entry.secrets ?? [],
      )
      const label = entry.desc.name ?? entry.desc.id
      const maxRetries = this.bootRetry.config.maxRetries
      if (!info.transient || attempt <= maxRetries + 1) {
        this.onLog?.(`[tunnel] autostart failed for ${label}: ${message}`)
      }
      if (!info.transient) {
        this.bootRetry.clear(entry, true)
        return
      }
      this.bootRetry.schedule(entry, attempt, info.retryAfterMs, message)
    }
  }

  private async bootStartAttempt(entry: TunnelEntry, generation: number): Promise<void> {
    // Reuse a surviving connector before building a new provider.
    if (!this.ownsAttempt(entry, generation)) return
    const secrets = await credentialSecretsFor(this.readCreds, entry.desc)
    if (!this.ownsAttempt(entry, generation)) return
    entry.secrets = secrets
    const prep = this.prepareOrphanToken(entry)
    if (prep) await prep
    // Re-check right before adopting: a stop, a close or a newer attempt that
    // landed while preparing the orphan must win.
    if (
      !this.ownsAttempt(entry, generation) ||
      this.closed ||
      entry.deleting ||
      (this.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner)
    ) {
      return
    }
    if (this.adoptExistingProcess(entry)) return
    const built = await this.pickProviderForTest(entry.desc.provider, entry.desc)
    if (!this.ownsAttempt(entry, generation)) return
    entry.provider = built
    await this.startEntry(entry, generation)
  }

  /**
   * Autostart eligibility: explicit flag wins, otherwise the provider's
   * declared capability decides (stable named/managed/provisioned tunnels
   * come back even when their descriptor predates the flag). Keyed tunnels
   * are owned by their caller's boot pass (app services re-ensure them), so
   * they are never autostarted here.
   */
  private shouldRestoreOnBoot(desc: TunnelDescriptor): boolean {
    if (desc.key !== undefined) return false
    // cloudflare-token: an owner stop is remembered across daemon restarts;
    // only an explicit start brings it back.
    if (this.isTokenProvider(desc.provider) && desc.stoppedByOwner === true) return false
    if (desc.autostart === false) return false
    if (desc.autostart === true) return true
    return defaultAutostartForProvider(desc.provider)
  }

  /**
   * cloudflare-token only, before adoption: when a connector from a previous
   * run is still alive, re-check the stored config and the token file
   * (widened, deleted, moved or hard-linked means the orphan must not stay
   * up). Synchronous callers get `undefined` for every other provider, so
   * their adoption path keeps its exact timing.
   */
  private prepareOrphanToken(entry: TunnelEntry): Promise<void> | undefined {
    if (!this.isTokenProvider(entry.desc.provider)) return undefined
    return (async () => {
      const pid = entry.orphanPid
      const identity = entry.orphanIdentity
      if (!pid || pid <= 0) return
      const { desc } = entry
      try {
        const configured = await this.tokenConfig(desc.provider)
        const descHost = desc.hostname ? validateCloudflareTokenHostname(desc.hostname) : ""
        if (descHost !== configured.hostname) throw new Error("hostname mismatch")
        readConnectorTokenFile(configured.connectorTokenFile)
      } catch {
        if (this.ownsProcess(pid, desc.provider, identity)) {
          try {
            this.killProcess(pid, "SIGTERM")
          } catch {
            // already gone — the liveness check below decides
          }
          if (!(await this.waitUntilProcessDead(pid, this.transitionTimeoutMs))) {
            throw new Error(`old connector process ${pid} is still alive after stop`)
          }
        } else if (identity === undefined && !this.isConnectorProcess && this.isProcessAlive(pid)) {
          entry.unidentifiedLivePid = pid
          this.onLog?.(unidentifiedPidWarning(desc.id, pid))
          throw new Error(`old connector process ${pid} cannot be identified and may still be up`)
        }
        entry.orphanPid = undefined
        entry.orphanIdentity = undefined
        this.schedulePersist()
      }
    })()
  }

  /**
   * Reuse a still-running cloudflared left by a previous daemon process
   * instead of spawning a second connector for the same tunnel. The
   * persisted process id is only trusted when it belonged to an
   * active/starting descriptor and still answers a liveness probe. Private
   * tunnels cannot be adopted: their in-process access guard died with the
   * previous daemon, so the old connector is stopped and a fresh one starts
   * behind a new guard. The same holds for an unknown access mode.
   */
  private adoptExistingProcess(entry: TunnelEntry): boolean {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    entry.orphanPid = undefined
    entry.orphanIdentity = undefined
    if (!pid || pid <= 0) return false
    const { desc } = entry
    if (!this.ownsProcess(pid, desc.provider, identity)) {
      if (identity === undefined && !this.isConnectorProcess && this.isProcessAlive(pid)) {
        entry.unidentifiedLivePid = pid
        this.onLog?.(unidentifiedPidWarning(desc.id, pid))
      }
      return false
    }
    if (desc.access !== "public") {
      this.reapOrphanPid(pid, desc.provider, identity)
      return false
    }
    // Adoption marks the tunnel active without going through `startEntry`,
    // so re-run the same safety checks a normal start performs: never expose
    // an unprotected gateway, never split a hostname across targets. On
    // refusal reap the old child and let the caller surface the error.
    try {
      assertTokenTunnelNeedsFixedBearer(this.gatewayGuard, desc)
      assertGatewayNotExposed(this.gatewayGuard, desc)
      if (this.isTokenProvider(desc.provider)) assertTokenTunnelFixedTarget(this.gatewayGuard, desc)
      const access = desc.access ?? "private"
      for (const hostname of [...(desc.hostnames ?? []), ...(desc.hostname ? [desc.hostname] : [])]) {
        this.assertHostnameNotSplit(hostname, desc.targetHost, desc.targetPort, access, desc.id)
      }
    } catch {
      this.reapOrphanPid(pid, desc.provider, identity)
      return false
    }
    entry.unidentifiedLivePid = undefined
    if (identity !== undefined) desc.pidIdentity = identity
    desc.pid = pid
    desc.status = "active"
    delete desc.stoppedAt
    delete desc.lastError
    delete desc.health
    desc.url = desc.publicUrl
    entry.guard = undefined
    entry.provider = makeAdoptedProvider(
      pid,
      () => this.ownsProcess(pid, desc.provider, identity),
      this.killProcess,
    )
    this.onLog?.(
      `[tunnel] reusing running connector process for ${desc.name ?? desc.id} (pid ${pid})`,
    )
    this.schedulePersist()
    return true
  }

  /**
   * Start or restart an existing tunnel in place (same id, same provider
   * identity/hostname/credentials, no new descriptor). Refuses a tunnel
   * that is already active or starting, and an unknown id/name. A live
   * child from a previous daemon run is reused rather than duplicated.
   */
  async start(idOrName: string): Promise<TunnelDescriptor> {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry) {
      throw new Error(`no tunnel "${idOrName}" — use tunnel_list to see current ids`)
    }
    this.assertTokenOperatorProof(entry.desc.provider, "started")
    if (this.isTokenProvider(entry.desc.provider)) {
      return this.runTokenTransition(entry, () => this.startTunnel(entry, idOrName))
    }
    return this.startTunnel(entry, idOrName)
  }

  private async startTunnel(entry: TunnelEntry, idOrName: string): Promise<TunnelDescriptor> {
    if (entry.deleting) throw new Error(`tunnel "${idOrName}" is being deleted`)
    // Check that the start is admissible before touching the remembered stop:
    // a start refused here must leave a stopped tunnel stopped at the next boot.
    if (entry.desc.status === "active" || entry.desc.status === "starting") {
      throw new Error(`tunnel "${idOrName}" is already active`)
    }
    if (this.closed) throw new Error("tunnel registry is shut down")
    if (this.isTokenProvider(entry.desc.provider)) {
      // Only the current descriptor's process or an unconfirmed stop blocks
      // here. A surviving orphan is left to prepareOrphanToken (which
      // re-checks config, token file and identity) and adoptExistingProcess.
      const livePid = this.startBlockingTokenPid(entry)
      if (livePid !== undefined) {
        // Never clear the remembered stop or spawn a second connector while
        // the old process is alive (e.g. after an unconfirmed stop).
        throw new Error(
          `tunnel "${idOrName}" still has a live connector process (pid ${livePid}); stop not confirmed`,
        )
      }
    }
    if (this.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner) {
      // The owner asked for this start: forget the remembered stop, and make
      // the disk agree before attempting anything.
      delete entry.desc.stoppedByOwner
      try {
        this.persistStateAtomic()
      } catch (err) {
        entry.desc.stoppedByOwner = true
        throw new Error(
          `could not clear the tunnel stop on disk: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    // A manual start supersedes any pending boot retry.
    this.bootRetry.cancel(entry)
    // Claim the slot before the first await so a concurrent start/restore
    // sees it as starting instead of spawning a second connector.
    entry.desc.status = "starting"
    const generation = this.advanceGeneration(entry)
    try {
      const secrets = await credentialSecretsFor(this.readCreds, entry.desc)
      if (!this.ownsAttempt(entry, generation)) return { ...entry.desc }
      entry.secrets = secrets
      const prep = this.prepareOrphanToken(entry)
      if (prep) await prep
      // Re-check right before adopting: a stop, a close or a newer attempt
      // that landed while preparing the orphan must win.
      if (
        !this.ownsAttempt(entry, generation) ||
        this.closed ||
        entry.deleting ||
        (this.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner)
      ) {
        return { ...entry.desc }
      }
      if (this.adoptExistingProcess(entry)) return { ...entry.desc }
      const provider = await this.pickProviderForTest(entry.desc.provider, entry.desc)
      if (!this.ownsAttempt(entry, generation)) return { ...entry.desc }
      entry.provider = provider
      await this.startEntry(entry, generation)
    } catch (err) {
      if (!this.ownsAttempt(entry, generation)) return { ...entry.desc }
      const message = redactSecrets(
        err instanceof Error ? err.message : String(err),
        entry.secrets ?? [],
      )
      const redacted = new Error(message)
      entry.desc.status = "error"
      entry.desc.lastError = message
      this.schedulePersist()
      throw redacted
    }
    return { ...entry.desc }
  }

  list(): TunnelDescriptor[] {
    return Array.from(this.tunnels.values()).map(e => ({ ...e.desc }))
  }

  get(id: string): TunnelDescriptor | undefined {
    const entry = this.tunnels.get(id)
    return entry ? { ...entry.desc } : undefined
  }

  findByIdOrName(idOrName: string): TunnelDescriptor | undefined {
    const byId = this.tunnels.get(idOrName)
    if (byId) return { ...byId.desc }
    for (const entry of this.tunnels.values()) {
      if (entry.desc.name === idOrName) return { ...entry.desc }
    }
    return undefined
  }

  async stop(idOrName: string): Promise<boolean> {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry) return false
    if (!this.isTokenProvider(entry.desc.provider)) return this.stopTunnel(entry)
    const existing = this.tokenStops.get(entry.desc.id)
    if (existing) return existing
    // Owner stop request: record it and invalidate any in-flight start NOW,
    // before waiting in the transition queue, so an abrupt daemon exit during
    // the wait still leaves the tunnel stopped. Orphan pid/fingerprint stays
    // on disk until its exit is confirmed.
    this.bootRetry.cancel(entry)
    this.advanceGeneration(entry)
    entry.desc.stoppedByOwner = true
    this.schedulePersist()
    let persistError: Error | undefined
    try {
      this.persistStateAtomic()
    } catch (err) {
      persistError = err instanceof Error ? err : new Error(String(err))
    }
    const run = this.runTokenTransition(entry, () => this.stopTokenEntry(entry, persistError))
    let tracked!: Promise<boolean>
    tracked = run.finally(() => {
      if (this.tokenStops.get(entry.desc.id) === tracked) this.tokenStops.delete(entry.desc.id)
    })
    this.tokenStops.set(entry.desc.id, tracked)
    return tracked
  }

  private async stopTunnel(entry: TunnelEntry): Promise<boolean> {
    const generation = this.advanceGeneration(entry)
    this.bootRetry.cancel(entry)
    this.reapOrphan(entry)
    if (entry.desc.status === "stopped") return true
    const { provider, guard } = entry
    await provider.stop().catch(() => {})
    await guard?.stop().catch(() => {})
    if (this.ownsAttempt(entry, generation)) {
      entry.guard = undefined
      this.markStopped(entry.desc)
    }
    return true
  }

  private async stopTokenEntry(entry: TunnelEntry, requestPersistError?: Error): Promise<boolean> {
    let persistError = requestPersistError
    const rememberPersistError = (err: unknown) => {
      if (!persistError) persistError = err instanceof Error ? err : new Error(String(err))
    }
    const unconfirmed: string[] = []
    // 1. A surviving orphan from a previous run: signal it and confirm it died.
    const orphanError = await this.stopTokenOrphan(entry)
    if (orphanError) unconfirmed.push(orphanError)
    // 2. Stop the provider process (if any), bounded so the queue cannot hang.
    const hasPid = typeof entry.desc.pid === "number" && entry.desc.pid > 0
    const needsStop =
      entry.desc.status !== "stopped" || hasPid || entry.orphanPid !== undefined
    if (needsStop) {
      try {
        await this.withTransitionTimeout(
          entry.provider.stop(),
          "provider stop",
          this.transitionTimeoutMs,
        )
      } catch (err) {
        const pid = hasPid ? ` (pid ${entry.desc.pid})` : ""
        unconfirmed.push(
          `provider stop failed${pid}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      if (unconfirmed.length === 0) {
        // A second stop after a timeout, or stop of an adopted pid, must prove
        // the process is gone: a repeated provider.stop() can resolve as a no-op.
        const verifyExit =
          entry.tokenStopUnconfirmed === true || entry.provider.id === "adopted"
        if (verifyExit) {
          const live = this.liveTokenProcessPid(entry)
          if (
            live !== undefined &&
            !(await this.waitUntilTokenDead(entry, this.transitionTimeoutMs))
          ) {
            unconfirmed.push(`process ${live} is still alive after stop`)
          }
        }
      }
    }
    try {
      await entry.guard?.stop()
    } catch {
      // local guard teardown is best-effort
    }
    if (unconfirmed.length > 0) {
      // Keep the pid and its fingerprint, and never claim the stop succeeded.
      this.markTokenStopUnconfirmed(entry, unconfirmed)
      throw new Error(entry.desc.lastError)
    }
    if (!needsStop) {
      if (persistError) throw new Error(`could not save the tunnel stop on disk: ${persistError.message}`)
      return true
    }
    entry.tokenStopUnconfirmed = false
    entry.guard = undefined
    entry.orphanPid = undefined
    entry.orphanIdentity = undefined
    this.markStopped(entry.desc)
    try {
      this.persistStateAtomic()
    } catch (err) {
      rememberPersistError(err)
    }
    // The process was stopped whatever happened on disk; tell the owner when
    // the remembered stop could not be saved.
    if (persistError) throw new Error(`could not save the tunnel stop on disk: ${persistError.message}`)
    return true
  }

  /** Record an unconfirmed token stop: keep pid/fingerprint everywhere and persist. */
  private markTokenStopUnconfirmed(entry: TunnelEntry, reasons: string[]): void {
    const { desc } = entry
    entry.tokenStopUnconfirmed = true
    desc.status = "error"
    desc.lastError = `tunnel stop not confirmed: ${reasons.join("; ")}`
    if (
      (desc.pid === null || desc.pid === undefined) &&
      entry.orphanPid !== undefined &&
      entry.orphanPid > 0
    ) {
      desc.pid = entry.orphanPid
      if (entry.orphanIdentity !== undefined) desc.pidIdentity = entry.orphanIdentity
    }
    this.schedulePersist()
    try {
      this.persistStateAtomic()
    } catch {
      // best-effort: the pre-transition write already recorded the pid on disk
    }
  }

  /** True when a token process with this pid/fingerprint is still alive. */
  private tokenPidAlive(
    pid: number | null | undefined,
    identity: string | undefined,
    provider: string,
  ): boolean {
    if (typeof pid !== "number" || pid <= 0 || !this.isProcessAlive(pid)) return false
    if (this.isConnectorProcess) return this.isConnectorProcess(pid, provider)
    if (identity !== undefined) return this.readProcessFingerprint(pid) === identity
    return true
  }

  /**
   * What blocks an owner startTunnel() before the orphan preparation/adoption
   * path: the current descriptor's live process, an unconfirmed stop (orphan
   * included), or an already-recorded unidentified live pid. A plain
   * surviving orphan is deliberately ignored here.
   */
  private startBlockingTokenPid(entry: TunnelEntry): number | undefined {
    const { desc } = entry
    if (
      desc.pid !== null &&
      desc.pid !== undefined &&
      this.tokenPidAlive(desc.pid, desc.pidIdentity, desc.provider)
    ) {
      return desc.pid
    }
    if (entry.tokenStopUnconfirmed === true) {
      const live = this.liveTokenProcessPid(entry)
      if (live !== undefined) return live
    }
    if (
      entry.unidentifiedLivePid !== undefined &&
      this.isProcessAlive(entry.unidentifiedLivePid)
    ) {
      return entry.unidentifiedLivePid
    }
    return undefined
  }

  /** A live connector process (current pid or surviving orphan), if any. */
  private liveTokenProcessPid(entry: TunnelEntry): number | undefined {
    const { desc } = entry
    if (
      entry.orphanPid !== undefined &&
      this.tokenPidAlive(entry.orphanPid, entry.orphanIdentity, desc.provider)
    ) {
      return entry.orphanPid
    }
    if (
      desc.pid !== null &&
      desc.pid !== undefined &&
      this.tokenPidAlive(desc.pid, desc.pidIdentity, desc.provider)
    ) {
      return desc.pid
    }
    if (
      entry.unidentifiedLivePid !== undefined &&
      this.isProcessAlive(entry.unidentifiedLivePid)
    ) {
      return entry.unidentifiedLivePid
    }
    return undefined
  }

  private async waitUntilTokenDead(entry: TunnelEntry, timeoutMs: number): Promise<boolean> {
    if (this.liveTokenProcessPid(entry) === undefined) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    const sleepMs = Math.max(2, Math.min(25, Math.floor(timeoutMs / 4) || 2))
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, sleepMs))
      if (this.liveTokenProcessPid(entry) === undefined) return true
    }
    return this.liveTokenProcessPid(entry) === undefined
  }

  /**
   * A cloudflare-token start that timed out may still spawn a connector after
   * the bound. Stop that late result (bounded) and only clear the descriptor
   * once its exit is confirmed.
   */
  private async stopLateTokenStart(
    entry: TunnelEntry,
    provider: RemoteProvider,
    generation: number,
    latePid: number | null | undefined,
  ): Promise<void> {
    let confirmed = false
    try {
      await this.withTransitionTimeout(
        provider.stop(),
        "late provider stop",
        this.transitionTimeoutMs,
      )
      confirmed = true
    } catch {
      confirmed = false
    }
    if (!this.ownsAttempt(entry, generation)) return
    const pid =
      typeof latePid === "number" && latePid > 0 ? latePid : entry.desc.pid ?? undefined
    if (confirmed) {
      this.schedulePersist()
      const live = this.liveTokenProcessPid(entry)
      if (live === undefined) {
        if (pid !== undefined && entry.desc.pid === pid) {
          entry.desc.pid = null
          delete entry.desc.pidIdentity
        }
        this.flushPersistNow()
      } else {
        this.markTokenStopUnconfirmed(entry, [
          `late connector process ${live} is still alive after stop`,
        ])
      }
      return
    }
    if (
      pid !== undefined &&
      pid > 0 &&
      (entry.desc.pid === null || entry.desc.pid === undefined)
    ) {
      entry.desc.pid = pid
    }
    this.markTokenStopUnconfirmed(entry, [
      `late provider stop failed${pid !== undefined ? ` (pid ${pid})` : ""}`,
    ])
  }

  private flushPersistNow(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.persistNow()
  }

  /**
   * Signal a token tunnel's surviving orphan and wait (bounded) until the
   * process is really gone. Returns an error string when that cannot be
   * confirmed; the orphan pid/fingerprint are then kept.
   */
  private async stopTokenOrphan(entry: TunnelEntry): Promise<string | undefined> {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    if (pid === undefined || pid <= 0) return undefined
    if (!this.isProcessAlive(pid)) {
      entry.orphanPid = undefined
      entry.orphanIdentity = undefined
      return undefined
    }
    if (!this.ownsProcess(pid, entry.desc.provider, identity)) {
      if (identity === undefined && !this.isConnectorProcess) {
        entry.unidentifiedLivePid = pid
        this.onLog?.(unidentifiedPidWarning(entry.desc.id, pid))
        return `process ${pid} from a previous run cannot be identified and may still be up`
      }
      // The pid was reused by another process: nothing of ours to stop.
      entry.orphanPid = undefined
      entry.orphanIdentity = undefined
      return undefined
    }
    try {
      this.killProcess(pid, "SIGTERM")
    } catch {
      // may already be gone; the liveness check below decides
    }
    if (await this.waitUntilProcessDead(pid, this.transitionTimeoutMs)) {
      entry.orphanPid = undefined
      entry.orphanIdentity = undefined
      return undefined
    }
    return `process ${pid} from a previous run is still alive after SIGTERM`
  }

  private async waitUntilProcessDead(pid: number, timeoutMs: number): Promise<boolean> {
    if (!this.isProcessAlive(pid)) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    const sleepMs = Math.max(2, Math.min(25, Math.floor(timeoutMs / 4) || 2))
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, sleepMs))
      if (!this.isProcessAlive(pid)) return true
    }
    return !this.isProcessAlive(pid)
  }

  /** Reject after `timeoutMs` (default: the stop bound) when a provider call never settles. */
  private withTransitionTimeout<T>(
    promise: Promise<T>,
    what: string,
    timeoutMs = this.transitionTimeoutMs,
    onTimeout?: () => void,
  ): Promise<T> {
    const ms = timeoutMs
    if (!Number.isFinite(ms) || ms <= 0) return promise
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        onTimeout?.()
        reject(new Error(`${what} timed out after ${ms}ms`))
      }, ms)
      promise.then(
        value => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        err => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(err)
        },
      )
    })
  }

  /**
   * Stop the tunnel AND delete what its provider created remotely (for
   * `cloudflare-managed`: the CNAMEs, then the tunnel itself), then forget
   * the descriptor. Providers without remote state are just stopped and
   * forgotten. Returns false when no such tunnel exists. If the remote
   * delete fails the descriptor is kept (`lastError` set) so it can be
   * retried — nothing is orphaned silently.
   */
  async delete(idOrName: string): Promise<boolean> {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry) return false
    if (entry.deleting) throw new Error(`tunnel "${idOrName}" is being deleted`)
    entry.deleting = true
    try {
      await this.stop(idOrName)
      const ownsRemoteState = HOSTNAME_LIST_SLUGS.has(normalizeProviderSlug(entry.desc.provider))
      let prov: RemoteProvider | null = entry.provider.destroy ? entry.provider : null
      if (!prov) {
        try {
          prov = await this.pickProviderForTest(entry.desc.provider, entry.desc)
        } catch (err) {
          // Can't build the provider: only a problem if it owns remote state.
          if (ownsRemoteState) throw err
          prov = null
        }
      }
      if (prov?.destroy) {
        try {
          await prov.destroy(identityOf(entry.desc))
        } catch (err) {
          entry.desc.lastError = err instanceof Error ? err.message : String(err)
          this.schedulePersist()
          throw err
        }
      }
      this.tunnels.delete(entry.desc.id)
      this.schedulePersist()
      if (this.isTokenProvider(entry.desc.provider)) {
        // Save the removal at once: a delete right before a shutdown must not
        // come back as an autostart entry on the next boot.
        this.persistNow()
      }
      return true
    } finally {
      entry.deleting = false
    }
  }

  /**
   * Hostname swap, step 1: route `hostname` to the same tunnel (ingress +
   * DNS) and make it the primary, while every hostname already routed keeps
   * working. Consumers move over at their own pace; retire the old one with
   * {@link removeHostname}. Works whether the tunnel is running or stopped.
   */
  async addHostname(idOrName: string, hostnameRaw: string): Promise<TunnelDescriptor> {
    const entry = this.requireEntry(idOrName)
    const hostname = normalizeHostname(hostnameRaw)
    const current = hostnamesOf(entry.desc)
    if (current.includes(hostname)) {
      throw new Error(`tunnel "${idOrName}" already routes ${hostname}`)
    }
    this.assertHostnameNotSplit(hostname, entry.desc.targetHost, entry.desc.targetPort, entry.desc.access ?? "private", entry.desc.id)
    const prov = await this.providerFor(entry, "addHostname")
    await prov.addHostname!(identityOf(entry.desc), hostname)
    const desc = entry.desc
    desc.hostnames = [hostname, ...current]
    desc.hostname = hostname
    if (desc.publicUrl) desc.publicUrl = `https://${hostname}`
    if (desc.url) desc.url = withHost(desc.url, hostname)
    this.schedulePersist()
    return { ...desc }
  }

  /**
   * Hostname swap, step 2: stop routing `hostname` (ingress + the engine's
   * own CNAME). Refuses to remove the last hostname — use `delete`.
   */
  async removeHostname(idOrName: string, hostnameRaw: string): Promise<TunnelDescriptor> {
    const entry = this.requireEntry(idOrName)
    const hostname = normalizeHostname(hostnameRaw)
    const current = hostnamesOf(entry.desc)
    if (!current.includes(hostname)) {
      throw new Error(`tunnel "${idOrName}" does not route ${hostname}`)
    }
    if (current.length === 1) {
      throw new Error(
        `${hostname} is the last hostname of tunnel "${idOrName}" — delete the tunnel instead`,
      )
    }
    const prov = await this.providerFor(entry, "removeHostname")
    await prov.removeHostname!(identityOf(entry.desc), hostname)
    const desc = entry.desc
    desc.hostnames = current.filter(h => h !== hostname)
    if (desc.hostname === hostname) {
      const next = desc.hostnames[0]!
      desc.hostname = next
      if (desc.publicUrl) desc.publicUrl = `https://${next}`
      if (desc.url) desc.url = withHost(desc.url, next)
    }
    this.schedulePersist()
    return { ...desc }
  }

  /**
   * Instantly invalidate every link/cookie issued for this tunnel so far,
   * without tearing the tunnel itself down — rotates the guard's signing
   * secret and mints a fresh token on a fresh TTL window, then folds the new
   * `url`/`expiresAt` back into the descriptor. Unlike `stop`, the tunnel
   * stays active: this is for "that link leaked, kill it" or "mint me a
   * fresh one for TTL renewal", not for tearing the whole thing down.
   *
   * Throws for a tunnel with no guard (`access: "public"`, or not found) —
   * there is nothing to revoke, and silently returning false here would
   * read as "revoked" when it very much was not.
   */
  revoke(idOrName: string): TunnelDescriptor {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry) {
      throw new Error(`no tunnel "${idOrName}" — use tunnel_list to see current ids`)
    }
    if (this.isTokenProvider(entry.desc.provider)) {
      throw new Error(
        `tunnel "${idOrName}" is a ${CLOUDFLARE_TOKEN_SLUG} tunnel: its ingress is Cloudflare's ` +
          "and it has no local access guard to revoke; the daemon's fixed bearer token is the gate",
      )
    }
    if (!entry.guard) {
      throw new Error(
        `tunnel "${idOrName}" has no access guard to revoke ` +
          `(created with access: "public", or not currently active)`,
      )
    }
    const handle = entry.guard.revoke()
    entry.desc.expiresAt = handle.expiresAt
    entry.desc.url = appendToken(entry.desc.publicUrl, handle.token)
    this.schedulePersist()
    return { ...entry.desc }
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const entries = Array.from(this.tunnels.values())
    for (const entry of entries) {
      this.advanceGeneration(entry)
      this.bootRetry.cancel(entry, false)
    }
    await Promise.allSettled(
      entries.map(e => {
        const isToken = this.isTokenProvider(e.desc.provider)
        // For cloudflare-token, a connector is alive by its process (a pid
        // still named), never by the displayed status: a health-errored tunnel
        // with a pid must still be stopped on exit. Other providers keep their
        // previous rule unchanged.
        const tokenHasPid =
          isToken && typeof e.desc.pid === "number" && e.desc.pid > 0
        const involved =
          e.desc.status === "starting" ||
          e.desc.status === "active" ||
          e.orphanPid !== undefined ||
          tokenHasPid
        if (!involved) return Promise.resolve()
        const run = () => this.shutdownEntry(e)
        return isToken ? this.runTokenTransition(e, run) : run()
      }),
    )
    // Flush persist timer if scheduled
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
      this.persistNow()
    }
  }

  private async shutdownEntry(e: TunnelEntry): Promise<void> {
    const running = e.desc.status === "starting" || e.desc.status === "active"
    if (!this.isTokenProvider(e.desc.provider)) {
      if (!running) {
        this.reapOrphan(e)
        return
      }
      try {
        await e.provider.stop()
      } catch {
        // swallow
      }
      try {
        await e.guard?.stop()
      } catch {
        // swallow
      }
      e.guard = undefined
      this.markStopped(e.desc)
      return
    }
    // cloudflare-token: judge liveness by the process, bound every wait and
    // keep the pid when the stop cannot be confirmed.
    const errors: string[] = []
    const orphanError = await this.stopTokenOrphan(e)
    if (orphanError) errors.push(orphanError)
    const hasPid = typeof e.desc.pid === "number" && e.desc.pid > 0
    if (running || hasPid) {
      try {
        await this.withTransitionTimeout(
          e.provider.stop(),
          "provider stop",
          this.transitionTimeoutMs,
        )
      } catch (err) {
        errors.push(
          `provider stop failed${hasPid ? ` (pid ${e.desc.pid})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      if (errors.length === 0 && (e.tokenStopUnconfirmed === true || e.provider.id === "adopted")) {
        const live = this.liveTokenProcessPid(e)
        if (
          live !== undefined &&
          !(await this.waitUntilTokenDead(e, this.transitionTimeoutMs))
        ) {
          errors.push(`process ${live} is still alive after stop`)
        }
      }
    }
    try {
      await e.guard?.stop()
    } catch {
      // swallow
    }
    if (errors.length > 0) {
      this.markTokenStopUnconfirmed(e, errors)
      return
    }
    if (running || hasPid) {
      e.tokenStopUnconfirmed = false
      e.guard = undefined
      e.orphanPid = undefined
      e.orphanIdentity = undefined
      this.markStopped(e.desc)
    }
  }

  /**
   * Whether `pid` is alive AND still the connector this tunnel started: its recorded
   * fingerprint matches (or the test probe says so). Reused for adoption and every signal.
   */
  private ownsProcess(pid: number, provider: string, identity?: string): boolean {
    if (pid <= 0 || !this.isProcessAlive(pid)) return false
    if (this.isConnectorProcess) return this.isConnectorProcess(pid, provider)
    if (identity === undefined) return false
    return this.readProcessFingerprint(pid) === identity
  }

  /** Stop a verified orphan pid through the injectable kill seam. */
  private reapOrphanPid(pid: number, provider: string, identity?: string): void {
    if (!this.ownsProcess(pid, provider, identity)) return
    try {
      this.killProcess(pid, "SIGTERM")
    } catch {
      // already gone
    }
  }

  private reapOrphan(entry: TunnelEntry): void {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    entry.orphanPid = undefined
    entry.orphanIdentity = undefined
    if (pid === undefined) return
    if (identity === undefined && !this.isConnectorProcess && this.isProcessAlive(pid)) {
      entry.unidentifiedLivePid = pid
      this.onLog?.(unidentifiedPidWarning(entry.desc.id, pid))
      return
    }
    entry.unidentifiedLivePid = undefined
    this.reapOrphanPid(pid, entry.desc.provider, identity)
  }

  // ── test seam ─────────────────────────────────────────────────────
  // Subclasses (tests) override this to inject a mock provider. The
  // descriptor is passed so a real provider can be built with its
  // hostname / tunnelId / credentials. Async because the default path may
  // dynamic-import a third-party provider package.
  protected async pickProviderForTest(
    _provider: TunnelProvider,
    desc: TunnelDescriptor,
  ): Promise<RemoteProvider> {
    const slug = normalizeProviderSlug(desc.provider)
    const creds = await this.credsForDescriptor(desc)
    const provider = await resolveTunnelProvider(slug, { creds })
    if (!provider) {
      throw new Error(`unknown tunnel provider: ${desc.provider}`)
    }
    return provider
  }

  /**
   * Build the creds passed to a provider: stored creds (ngrok authtoken,
   * third-party secrets) merged with descriptor-carried config (named's
   * hostname/tunnelId/credentialsFile), descriptor taking precedence.
   */
  protected credsForDescriptor(desc: TunnelDescriptor): Promise<TunnelCreds> {
    return mergeCredsForDescriptor(desc, this.readCreds)
  }

  // ── private ──────────────────────────────────────────────────────

  private requireEntry(idOrName: string): TunnelEntry {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry) {
      throw new Error(`no tunnel "${idOrName}" — use tunnel_list to see current ids`)
    }
    return entry
  }

  /** The live provider when it supports `op`, else a freshly-built one
   *  (stopped/restored entries carry a stub). */
  private async providerFor(
    entry: TunnelEntry,
    op: "addHostname" | "removeHostname",
  ): Promise<RemoteProvider> {
    if (entry.provider[op]) return entry.provider
    const built = await this.pickProviderForTest(entry.desc.provider, entry.desc)
    if (!built[op]) {
      throw new Error(
        `provider "${entry.desc.provider}" does not support hostname swap (use cloudflare-managed or cloudflare-provisioned)`,
      )
    }
    return built
  }

  private isTokenProvider(provider: string): boolean {
    return normalizeProviderSlug(provider) === CLOUDFLARE_TOKEN_SLUG
  }

  private assertTokenOperatorProof(provider: string, action: string): void {
    if (!this.isTokenProvider(provider)) return
    if (currentCallerProof()?.kind !== "operator") {
      throw new Error(
        `operator_proof_required: ${CLOUDFLARE_TOKEN_SLUG} tunnels can only be ${action} with the owner's proof`,
      )
    }
  }

  private async tokenConfig(provider: string): Promise<CloudflareTokenConfig> {
    let creds: TunnelCreds | null = null
    if (this.readCreds) {
      try {
        creds = await this.readCreds(normalizeProviderSlug(provider))
      } catch {
        creds = null
      }
    }
    return parseCloudflareTokenConfig(creds)
  }

  private findEntryByKey(key: string): TunnelEntry | undefined {
    for (const entry of this.tunnels.values()) {
      if (entry.desc.key === key) return entry
    }
    return undefined
  }

  private findEntryByIdOrName(idOrName: string): TunnelEntry | undefined {
    const byId = this.tunnels.get(idOrName)
    if (byId) return byId
    for (const entry of this.tunnels.values()) {
      if (entry.desc.name === idOrName) return entry
    }
    return undefined
  }

  /**
   * Be told after every change to the tunnel set or a tunnel's state
   * (start, stop, error, hostnames, role). Listeners run synchronously and
   * must be cheap and non-throwing; returns the unsubscribe.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /**
   * The connectors the provider's edge has for this tunnel, or `undefined`
   * when its provider cannot tell (no `connectors()`), or the tunnel is
   * unknown. Throws when the provider's API call fails.
   */
  async connectors(idOrName: string): Promise<TunnelConnector[] | undefined> {
    const entry = this.findEntryByIdOrName(idOrName)
    if (!entry?.provider.connectors) return undefined
    return entry.provider.connectors(identityOf(entry.desc))
  }

  private schedulePersist(): void {
    for (const listener of this.changeListeners) {
      try {
        listener()
      } catch {
        // a listener must never break a registry mutation
      }
    }
    if (this.persistTimer !== null) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, 1_500)
    // Don't keep the process alive just for a persist flush.
    if (this.persistTimer.unref) this.persistTimer.unref()
  }

  /**
   * One transition at a time per cloudflare-token tunnel: a start queued
   * behind a pending stop waits for it, and a second stop shares that wait.
   */
  private runTokenTransition<T>(entry: TunnelEntry, fn: () => Promise<T>): Promise<T> {
    const key = entry.desc.id
    const prev = this.tokenTransitions.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.tokenTransitions.set(key, tail)
    void tail.then(() => {
      if (this.tokenTransitions.get(key) === tail) this.tokenTransitions.delete(key)
    })
    return run
  }

  private persistNow(): void {
    try {
      this.persistStateAtomic()
    } catch {
      // Best-effort persistence — a write failure must not crash the daemon.
    }
  }

  /** Atomic state write: temp file next to the target, then rename. Throws on failure. */
  private persistStateAtomic(): void {
    // `url` carries the live guard token — never write a bearer secret to
    // disk. It costs nothing to drop: the guard is rebuilt with a FRESH
    // secret on every restart (see startEntry), so a persisted token
    // would already be dead on the next boot, just sitting there as a
    // leak risk in the meantime.
    const all = Array.from(this.tunnels.values()).map(e => {
      const { url: _url, retryAt: _retryAt, retryAttempt: _retryAttempt, ...rest } = e.desc
      // A reloaded cloudflare-token orphan is ghosted to pid: null in memory,
      // but its pid/fingerprint must stay on disk until its exit is confirmed.
      if (
        this.isTokenProvider(e.desc.provider) &&
        e.orphanPid !== undefined &&
        e.orphanPid > 0 &&
        !(typeof rest.pid === "number" && rest.pid > 0)
      ) {
        rest.pid = e.orphanPid
        if (e.orphanIdentity !== undefined) rest.pidIdentity = e.orphanIdentity
        else delete rest.pidIdentity
      }
      return rest
    })
    // Newest first, capped to HISTORY_CAP. A keyed tunnel is live state its
    // owner re-ensures on boot, never history: it is always kept, or the
    // next ensure would create a second remote tunnel for the same key.
    const unkeyed = all.filter(d => d.key === undefined)
    const kept = new Set(unkeyed.slice(-HISTORY_CAP))
    const sliced = all.filter(d => d.key !== undefined || kept.has(d))
    const payload: PersistedTunnels = {
      savedAt: new Date().toISOString(),
      tunnels: sliced,
    }
    const dir = dirname(this.persistPath)
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.persistPath}.tmp-${process.pid}-${randomUUID()}`
    try {
      // Owner-only: even without `url`, a named tunnel's `credentialsFile`
      // path and hostname are sensitive enough to keep off other accounts.
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      })
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.persistPath)
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // best effort cleanup
      }
      throw err
    }
  }

  private loadFromDisk(): void {
    if (!existsSync(this.persistPath)) return
    let raw: string
    try {
      raw = readFileSync(this.persistPath, "utf8")
    } catch {
      return
    }
    let parsed: PersistedTunnels
    try {
      parsed = JSON.parse(raw) as PersistedTunnels
    } catch {
      return
    }
    if (!Array.isArray(parsed.tunnels)) return

    for (const desc of parsed.tunnels) {
      if (!desc.id) continue
      // Tunnels that were "starting" or "active" at last save are dead
      // now — the child process is gone. Mark them stopped (GHOST pattern).
      // Health is live state — never restore a stale probe result.
      const { health: _health, pidIdentity, retryAt: _retryAt, retryAttempt: _retryAttempt, ...persisted } = desc
      // A cloudflare-token descriptor is live by the process it still names
      // (a pid not confirmed stopped), never by the displayed status: a
      // health-errored connector still has to be adopted or reaped after a
      // reload. Other providers keep their existing rule unchanged.
      const tokenPid =
        this.isTokenProvider(desc.provider) &&
        typeof desc.pid === "number" &&
        desc.pid > 0
      const wasLive =
        desc.status === "starting" || desc.status === "active" || tokenPid
      const orphanPid =
        wasLive && typeof desc.pid === "number" && desc.pid > 0 ? desc.pid : undefined
      const ghosted: TunnelDescriptor = {
        ...persisted,
        status: wasLive ? "stopped" : desc.status,
        pid: null,
        ...(wasLive ? { stoppedAt: new Date().toISOString() } : {}),
      }
      // Every loaded entry starts stubbed — its child process is gone. The
      // real provider is built lazily (async) by `restoreOnBoot`/`start` for
      // entries that come back; other entries are kept only for history.
      // Remember a live descriptor's pid privately so restore/start can adopt
      // a child that survived an abrupt daemon exit without persisting it on
      // the public descriptor (which stays GHOSTed to pid: null).
      const orphanIdentity = orphanPid !== undefined ? pidIdentity : undefined
      this.tunnels.set(desc.id, {
        desc: ghosted,
        provider: makeStubProvider(),
        ...(orphanPid !== undefined ? { orphanPid, orphanIdentity } : {}),
      })
    }
  }
}

// ── module-level helpers ───────────────────────────────────────────
