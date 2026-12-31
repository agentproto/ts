/**
 * Cloudflare-token tunnel lifecycle helpers, extracted from TunnelRegistry so
 * the registry stays under the runtime freeze line budget. Everything here
 * shares the host registry's clock, process probes, persistence and entry map.
 */

import { currentCallerProof } from "../operator-proof/context.js"
import { normalizeProviderSlug, type TunnelCreds } from "../remote-providers/registry.js"
import {
  CLOUDFLARE_TOKEN_SLUG,
  parseCloudflareTokenConfig,
  readConnectorTokenFile,
  validateCloudflareTokenHostname,
  type CloudflareTokenConfig,
} from "../remote-providers/cloudflare-token.js"
import {
  assertGatewayNotExposed,
  assertTokenTunnelFixedTarget,
  assertTokenTunnelNeedsFixedBearer,
  makeAdoptedProvider,
  unidentifiedPidWarning,
} from "./registry-support.js"
import type { RemoteProvider } from "../remote-providers/types.js"
import type { TunnelEntry } from "./types.js"

export interface TokenTunnelHost {
  readonly transitionTimeoutMs: number
  readonly startTimeoutMs: number
  readonly isProcessAlive: (pid: number) => boolean
  readonly isConnectorProcess?: (pid: number, provider: string) => boolean
  readonly readProcessFingerprint: (pid: number) => string | null
  readonly killProcess: (pid: number, signal?: NodeJS.Signals) => void
  readonly onLog?: (line: string) => void
  readonly readCreds?: (slug: string) => Promise<TunnelCreds | null>
  readonly gatewayGuard?: {
    port: number
    isProtected: () => boolean
    fixedBearerActive?: () => boolean
  }
  assertHostnameNotSplit(
    hostname: string | undefined,
    targetHost: string,
    targetPort: number,
    access: "public" | "private",
    tunnelId: string,
  ): void
  ownsAttempt(entry: TunnelEntry, generation: number): boolean
  advanceGeneration(entry: TunnelEntry): number
  markStopped(desc: TunnelEntry["desc"]): void
  schedulePersist(): void
  persistStateAtomic(): void
  persistNow(): void
  flushPersistNow(): void
  cancelBootRetry(entry: TunnelEntry): void
}

export class TokenTunnelLifecycle {
  readonly transitionTimeoutMs: number
  readonly startTimeoutMs: number
  private readonly host: TokenTunnelHost
  private readonly tokenTransitions = new Map<string, Promise<unknown>>()
  private readonly tokenStops = new Map<string, Promise<boolean>>()

  constructor(host: TokenTunnelHost) {
    this.host = host
    this.transitionTimeoutMs = host.transitionTimeoutMs
    this.startTimeoutMs = host.startTimeoutMs
  }

  /** Token half of TunnelRegistry.stop(): record + invalidate now, then queue. */
  async stop(entry: TunnelEntry): Promise<boolean> {
    const existing = this.tokenStops.get(entry.desc.id)
    if (existing) return existing
    this.host.cancelBootRetry(entry)
    this.host.advanceGeneration(entry)
    entry.desc.stoppedByOwner = true
    this.host.schedulePersist()
    let persistError: Error | undefined
    try {
      this.host.persistStateAtomic()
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

  /**
   * cloudflare-token only, before adoption: when a connector from a previous
   * run is still alive, re-check the stored config and the token file
   * (widened, deleted, moved or hard-linked means the orphan must not stay
   * up). Synchronous callers get `undefined` for every other provider, so
   * their adoption path keeps its exact timing.
   */
  prepareOrphanToken(entry: TunnelEntry): Promise<void> | undefined {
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
            this.host.killProcess(pid, "SIGTERM")
          } catch {
            // already gone — the liveness check below decides
          }
          if (!(await this.waitUntilProcessDead(pid, this.transitionTimeoutMs))) {
            throw new Error(`old connector process ${pid} is still alive after stop`)
          }
        } else if (identity === undefined && !this.host.isConnectorProcess && this.host.isProcessAlive(pid)) {
          entry.unidentifiedLivePid = pid
          this.host.onLog?.(unidentifiedPidWarning(desc.id, pid))
          throw new Error(`old connector process ${pid} cannot be identified and may still be up`)
        }
        entry.orphanPid = undefined
        entry.orphanIdentity = undefined
        this.host.schedulePersist()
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
  adoptExistingProcess(entry: TunnelEntry): boolean {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    entry.orphanPid = undefined
    entry.orphanIdentity = undefined
    if (!pid || pid <= 0) return false
    const { desc } = entry
    if (!this.ownsProcess(pid, desc.provider, identity)) {
      if (identity === undefined && !this.host.isConnectorProcess && this.host.isProcessAlive(pid)) {
        entry.unidentifiedLivePid = pid
        this.host.onLog?.(unidentifiedPidWarning(desc.id, pid))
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
      assertTokenTunnelNeedsFixedBearer(this.host.gatewayGuard, desc)
      assertGatewayNotExposed(this.host.gatewayGuard, desc)
      if (this.isTokenProvider(desc.provider)) assertTokenTunnelFixedTarget(this.host.gatewayGuard, desc)
      const access = desc.access ?? "private"
      for (const hostname of [...(desc.hostnames ?? []), ...(desc.hostname ? [desc.hostname] : [])]) {
        this.host.assertHostnameNotSplit(hostname, desc.targetHost, desc.targetPort, access, desc.id)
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
      this.host.killProcess,
    )
    this.host.onLog?.(
      `[tunnel] reusing running connector process for ${desc.name ?? desc.id} (pid ${pid})`,
    )
    this.host.schedulePersist()
    return true
  }


  async stopTokenEntry(entry: TunnelEntry, requestPersistError?: Error): Promise<boolean> {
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
    this.host.markStopped(entry.desc)
    try {
      this.host.persistStateAtomic()
    } catch (err) {
      rememberPersistError(err)
    }
    // The process was stopped whatever happened on disk; tell the owner when
    // the remembered stop could not be saved.
    if (persistError) throw new Error(`could not save the tunnel stop on disk: ${persistError.message}`)
    return true
  }

  /** Record an unconfirmed token stop: keep pid/fingerprint everywhere and persist. */
  markTokenStopUnconfirmed(entry: TunnelEntry, reasons: string[]): void {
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
    this.host.schedulePersist()
    try {
      this.host.persistStateAtomic()
    } catch {
      // best-effort: the pre-transition write already recorded the pid on disk
    }
  }

  /** True when a token process with this pid/fingerprint is still alive. */
  tokenPidAlive(
    pid: number | null | undefined,
    identity: string | undefined,
    provider: string,
  ): boolean {
    if (typeof pid !== "number" || pid <= 0 || !this.host.isProcessAlive(pid)) return false
    if (this.host.isConnectorProcess) return this.host.isConnectorProcess(pid, provider)
    if (identity !== undefined) return this.host.readProcessFingerprint(pid) === identity
    return true
  }

  /**
   * What blocks an owner startTunnel() before the orphan preparation/adoption
   * path: the current descriptor's live process, an unconfirmed stop (orphan
   * included), or an already-recorded unidentified live pid. A plain
   * surviving orphan is deliberately ignored here.
   */
  startBlockingTokenPid(entry: TunnelEntry): number | undefined {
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
      this.host.isProcessAlive(entry.unidentifiedLivePid)
    ) {
      return entry.unidentifiedLivePid
    }
    return undefined
  }

  /** A live connector process (current pid or surviving orphan), if any. */
  liveTokenProcessPid(entry: TunnelEntry): number | undefined {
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
      this.host.isProcessAlive(entry.unidentifiedLivePid)
    ) {
      return entry.unidentifiedLivePid
    }
    return undefined
  }

  async waitUntilTokenDead(entry: TunnelEntry, timeoutMs: number): Promise<boolean> {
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
  async stopLateTokenStart(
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
    if (!this.host.ownsAttempt(entry, generation)) return
    const pid =
      typeof latePid === "number" && latePid > 0 ? latePid : entry.desc.pid ?? undefined
    if (confirmed) {
      this.host.schedulePersist()
      const live = this.liveTokenProcessPid(entry)
      if (live === undefined) {
        if (pid !== undefined && entry.desc.pid === pid) {
          entry.desc.pid = null
          delete entry.desc.pidIdentity
        }
        this.host.flushPersistNow()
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

  /**
   * Signal a token tunnel's surviving orphan and wait (bounded) until the
   * process is really gone. Returns an error string when that cannot be
   * confirmed; the orphan pid/fingerprint are then kept.
   */
  async stopTokenOrphan(entry: TunnelEntry): Promise<string | undefined> {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    if (pid === undefined || pid <= 0) return undefined
    if (!this.host.isProcessAlive(pid)) {
      entry.orphanPid = undefined
      entry.orphanIdentity = undefined
      return undefined
    }
    if (!this.ownsProcess(pid, entry.desc.provider, identity)) {
      if (identity === undefined && !this.host.isConnectorProcess) {
        entry.unidentifiedLivePid = pid
        this.host.onLog?.(unidentifiedPidWarning(entry.desc.id, pid))
        return `process ${pid} from a previous run cannot be identified and may still be up`
      }
      // The pid was reused by another process: nothing of ours to stop.
      entry.orphanPid = undefined
      entry.orphanIdentity = undefined
      return undefined
    }
    try {
      this.host.killProcess(pid, "SIGTERM")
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

  async waitUntilProcessDead(pid: number, timeoutMs: number): Promise<boolean> {
    if (!this.host.isProcessAlive(pid)) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    const sleepMs = Math.max(2, Math.min(25, Math.floor(timeoutMs / 4) || 2))
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, sleepMs))
      if (!this.host.isProcessAlive(pid)) return true
    }
    return !this.host.isProcessAlive(pid)
  }

  /** Reject after `timeoutMs` (default: the stop bound) when a provider call never settles. */
  withTransitionTimeout<T>(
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


  async shutdownEntry(e: TunnelEntry): Promise<void> {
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
      this.host.markStopped(e.desc)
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
      this.host.markStopped(e.desc)
    }
  }


  isTokenProvider(provider: string): boolean {
    return normalizeProviderSlug(provider) === CLOUDFLARE_TOKEN_SLUG
  }

  assertTokenOperatorProof(provider: string, action: string): void {
    if (!this.isTokenProvider(provider)) return
    if (currentCallerProof()?.kind !== "operator") {
      throw new Error(
        `operator_proof_required: ${CLOUDFLARE_TOKEN_SLUG} tunnels can only be ${action} with the owner's proof`,
      )
    }
  }

  async tokenConfig(provider: string): Promise<CloudflareTokenConfig> {
    let creds: TunnelCreds | null = null
    if (this.host.readCreds) {
      try {
        creds = await this.host.readCreds(normalizeProviderSlug(provider))
      } catch {
        creds = null
      }
    }
    return parseCloudflareTokenConfig(creds)
  }


  /**
   * One transition at a time per cloudflare-token tunnel: a start queued
   * behind a pending stop waits for it, and a second stop shares that wait.
   */
  runTokenTransition<T>(entry: TunnelEntry, fn: () => Promise<T>): Promise<T> {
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


  ownsProcess(pid: number, provider: string, identity?: string): boolean {
    if (pid <= 0 || !this.host.isProcessAlive(pid)) return false
    if (this.host.isConnectorProcess) return this.host.isConnectorProcess(pid, provider)
    if (identity === undefined) return false
    return this.host.readProcessFingerprint(pid) === identity
  }

  reapOrphanPid(pid: number, provider: string, identity?: string): void {
    if (!this.ownsProcess(pid, provider, identity)) return
    try {
      this.host.killProcess(pid, "SIGTERM")
    } catch {
      // already gone
    }
  }

  reapOrphan(entry: TunnelEntry): void {
    const pid = entry.orphanPid
    const identity = entry.orphanIdentity
    entry.orphanPid = undefined
    entry.orphanIdentity = undefined
    if (pid === undefined) return
    if (identity === undefined && !this.host.isConnectorProcess && this.host.isProcessAlive(pid)) {
      entry.unidentifiedLivePid = pid
      this.host.onLog?.(unidentifiedPidWarning(entry.desc.id, pid))
      return
    }
    entry.unidentifiedLivePid = undefined
    this.reapOrphanPid(pid, entry.desc.provider, identity)
  }
}
