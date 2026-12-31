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

import type {
  CreateTunnelInput,
  TunnelDescriptor,
  TunnelEntry,
  TunnelProvider,
  TunnelRegistryOptions,
} from "./types.js"
export type {
  CreateTunnelInput,
  TunnelDescriptor,
  TunnelOwner,
  TunnelProvider,
  TunnelRegistryOptions,
  TunnelStatus,
} from "./types.js"

import { agentprotoHome } from "../agentproto-home.js"
import { TokenTunnelLifecycle } from "./token-lifecycle.js"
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
  validateCloudflareTokenHostname,
} from "../remote-providers/cloudflare-token.js"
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
  private readonly token: TokenTunnelLifecycle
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
    this.killProcess = opts.killProcess ?? killPid
    const transitionTimeoutMs = opts.transitionTimeoutMs ?? 5_000
    const startTimeoutMs =
      opts.startTimeoutMs ??
      (opts.transitionTimeoutMs !== undefined ? transitionTimeoutMs : 8_000)
    this.token = new TokenTunnelLifecycle({
      transitionTimeoutMs,
      startTimeoutMs,
      isProcessAlive: this.isProcessAlive,
      ...(this.isConnectorProcess ? { isConnectorProcess: this.isConnectorProcess } : {}),
      readProcessFingerprint: this.readProcessFingerprint,
      killProcess: this.killProcess,
      ...(this.onLog ? { onLog: this.onLog } : {}),
      ...(this.readCreds ? { readCreds: this.readCreds } : {}),
      ...(this.gatewayGuard ? { gatewayGuard: this.gatewayGuard } : {}),
      assertHostnameNotSplit: (hostname, host, port, access, id) =>
        this.assertHostnameNotSplit(hostname, host, port, access, id),
      ownsAttempt: (entry, generation) => this.ownsAttempt(entry, generation),
      advanceGeneration: entry => this.advanceGeneration(entry),
      markStopped: desc => this.markStopped(desc),
      schedulePersist: () => this.schedulePersist(),
      persistStateAtomic: () => this.persistStateAtomic(),
      persistNow: () => this.persistNow(),
      flushPersistNow: () => this.flushPersistNow(),
      cancelBootRetry: entry => this.bootRetry.cancel(entry),
    })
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
    if (isToken) this.token.assertTokenOperatorProof(provider, "created")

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
      const configured = await this.token.tokenConfig(provider)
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
    if (this.token.isTokenProvider(input.provider ?? "quick")) {
      this.token.assertTokenOperatorProof(input.provider ?? "quick", "created or started")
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
    if (this.token.isTokenProvider(provider)) {
      const configured = await this.token.tokenConfig(provider)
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
      const prep = this.token.prepareOrphanToken(entry)
      if (prep) await prep
      if (
        !this.ownsAttempt(entry, generation) ||
        this.closed ||
        entry.deleting ||
        (this.token.isTokenProvider(provider) && desc.stoppedByOwner)
      ) {
        return { ...desc }
      }
      if (this.token.adoptExistingProcess(entry)) return { ...desc }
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
      if (this.token.isTokenProvider(desc.provider)) {
        const livePid = this.token.liveTokenProcessPid(entry)
        if (livePid !== undefined) {
          throw new Error(
            `tunnel "${desc.name ?? desc.id}" still has a live connector process (pid ${livePid}); stop not confirmed`,
          )
        }
        assertTokenTunnelFixedTarget(this.gatewayGuard, desc)
        const configured = await this.token.tokenConfig(desc.provider)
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
          if (this.token.isTokenProvider(desc.provider)) {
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
      const isToken = this.token.isTokenProvider(desc.provider)
      result = isToken
        ? await this.token.withTransitionTimeout(starting, "tunnel start", this.token.startTimeoutMs, () => {
            startTimedOut = true
          })
        : await starting
    } catch (err) {
      if (startTimedOut && starting && this.token.isTokenProvider(desc.provider)) {
        // A timed-out provider.start may still spawn a connector later. Never
        // drop that late result unsupervised: stop it (bounded) when it lands.
        void starting.then(
          late => this.token.stopLateTokenStart(entry, provider, generation, late.pid),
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
      if (this.token.isTokenProvider(desc.provider)) {
        await this.token.withTransitionTimeout(stopCleanup, "tunnel stop", this.token.transitionTimeoutMs).catch(() => {})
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
      if (this.token.isTokenProvider(entry.desc.provider)) {
        // A token orphan is only forgotten once its exit is confirmed; a
        // failed bounded stop keeps pid/fingerprint on disk for the next run.
        const error = await this.token.stopTokenOrphan(entry)
        if (error) {
          this.token.markTokenStopUnconfirmed(entry, [error])
        } else {
          this.flushPersistNow()
        }
      } else {
        this.token.reapOrphan(entry)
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
        if (this.token.isTokenProvider(entry.desc.provider)) {
          const error = await this.token.stopTokenOrphan(entry)
          if (error) this.token.markTokenStopUnconfirmed(entry, [error])
          else this.flushPersistNow()
        } else {
          this.token.reapOrphan(entry)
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
    const prep = this.token.prepareOrphanToken(entry)
    if (prep) await prep
    // Re-check right before adopting: a stop, a close or a newer attempt that
    // landed while preparing the orphan must win.
    if (
      !this.ownsAttempt(entry, generation) ||
      this.closed ||
      entry.deleting ||
      (this.token.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner)
    ) {
      return
    }
    if (this.token.adoptExistingProcess(entry)) return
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
    if (this.token.isTokenProvider(desc.provider) && desc.stoppedByOwner === true) return false
    if (desc.autostart === false) return false
    if (desc.autostart === true) return true
    return defaultAutostartForProvider(desc.provider)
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
    this.token.assertTokenOperatorProof(entry.desc.provider, "started")
    if (this.token.isTokenProvider(entry.desc.provider)) {
      return this.token.runTokenTransition(entry, () => this.startTunnel(entry, idOrName))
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
    if (this.token.isTokenProvider(entry.desc.provider)) {
      // Only the current descriptor's process or an unconfirmed stop blocks
      // here. A surviving orphan is left to prepareOrphanToken (which
      // re-checks config, token file and identity) and adoptExistingProcess.
      const livePid = this.token.startBlockingTokenPid(entry)
      if (livePid !== undefined) {
        // Never clear the remembered stop or spawn a second connector while
        // the old process is alive (e.g. after an unconfirmed stop).
        throw new Error(
          `tunnel "${idOrName}" still has a live connector process (pid ${livePid}); stop not confirmed`,
        )
      }
    }
    if (this.token.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner) {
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
      const prep = this.token.prepareOrphanToken(entry)
      if (prep) await prep
      // Re-check right before adopting: a stop, a close or a newer attempt
      // that landed while preparing the orphan must win.
      if (
        !this.ownsAttempt(entry, generation) ||
        this.closed ||
        entry.deleting ||
        (this.token.isTokenProvider(entry.desc.provider) && entry.desc.stoppedByOwner)
      ) {
        return { ...entry.desc }
      }
      if (this.token.adoptExistingProcess(entry)) return { ...entry.desc }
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
    if (!this.token.isTokenProvider(entry.desc.provider)) return this.stopTunnel(entry)
    return this.token.stop(entry)
  }

  private flushPersistNow(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.persistNow()
  }


  private async stopTunnel(entry: TunnelEntry): Promise<boolean> {
    const generation = this.advanceGeneration(entry)
    this.bootRetry.cancel(entry)
    this.token.reapOrphan(entry)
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
      if (this.token.isTokenProvider(entry.desc.provider)) {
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
    if (this.token.isTokenProvider(entry.desc.provider)) {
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
        const isToken = this.token.isTokenProvider(e.desc.provider)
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
        const run = () => this.token.shutdownEntry(e)
        return isToken ? this.token.runTokenTransition(e, run) : run()
      }),
    )
    // Flush persist timer if scheduled
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
      this.persistNow()
    }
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
        this.token.isTokenProvider(e.desc.provider) &&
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
        this.token.isTokenProvider(desc.provider) &&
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
