/**
 * The address of the phone-connect door: one public HTTPS address, for one
 * opening, carried by a `cloudflare-provisioned` tunnel dedicated to this door.
 *
 * What this module guarantees:
 *
 * - **Only the provisioned tunnel.** The provider is built here, from the
 *   provisioner the host configured, and its slug is checked. A quick
 *   (`trycloudflare.com`) tunnel is never built, at any stage, as a fallback
 *   either; an address under `trycloudflare.com` is refused whoever returned it.
 * - **Opened by a gesture.** Nothing opens by itself: no autostart, no restore.
 *   A new instance starts closed, whatever happened before (restart, pause).
 * - **One tunnel, one lease.** The tunnel key is fixed ({@link GATE_TUNNEL_KEY});
 *   the service binds it to the installation of the authorization, so an
 *   installation can hold one. The lease is at most {@link GATE_LEASE_MS} and
 *   is sent to the service, which deletes the reservation itself when this
 *   machine can no longer reach it.
 * - **Closed on every exit.** Success, cancel, removal (`close(reason)`), the
 *   end of the lease, a connector that stays down ({@link networkLossMs}), a
 *   pause of the machine (a gap in the heartbeat). Closing stops the connector,
 *   cancels any start in progress, then deletes the reservation; when the
 *   service cannot be reached the deletion is retried until the lease would have
 *   ended anyway, and the service's own expiry does the rest.
 * - **A bounded target.** The connector may only be pointed at the loopback
 *   address and a port that is not a port of the daemon.
 *
 * The authorization is held in memory and passed to the provider as its bearer;
 * it is revoked when the door closes.
 */

import { randomBytes } from "node:crypto"

import { CLOUDFLARE_PROVISIONED_SLUG, cloudflareProvisionedTunnelProvider } from "../../remote-providers/cloudflare-provisioned.js"
import type { CloudflareProvisionedDeps } from "../../remote-providers/cloudflare-provisioned.js"
import type { TunnelHealth, TunnelIdentity } from "../../remote-providers/types.js"
import { TunnelStartAbortedError } from "../../remote-providers/types.js"
import type { TunnelProvider } from "../../remote-providers/registry.js"
import { defaultFetch, type ProvisioningAuthorization } from "./provisioning.js"
import type { FetchLike } from "../../remote-providers/cloudflare-api.js"

/** The key of the dedicated tunnel. The service namespaces it by installation. */
export const GATE_TUNNEL_KEY = "phone-connect"
/** The longest an opening lasts. */
export const GATE_LEASE_MS = 30 * 60_000

export type CloseReason = "success" | "cancelled" | "withdrawn" | "lease_expired" | "network_lost" | "wake" | "start_failed" | "shutdown"

export interface Clock {
  now(): number
  /** Runs `fn` once after `ms`. Returns a cancel function. */
  after(ms: number, fn: () => void): () => void
  /** Runs `fn` every `ms`. Returns a cancel function. */
  every(ms: number, fn: () => void): () => void
}

export const realClock: Clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms)
    t.unref()
    return () => clearTimeout(t)
  },
  every(ms, fn) {
    const t = setInterval(fn, ms)
    t.unref()
    return () => clearInterval(t)
  },
}

export interface GateAddressOptions {
  /** Base URL of the provisioning service. Set by the host, never by a phone. */
  readonly provisionerUrl: string
  /** The domain the service puts the address under. The returned host must be inside it. */
  readonly root: string
  /** Ports of the daemon: never a valid target. */
  readonly daemonPorts: readonly number[]
  /** Gets a fresh provisioning authorization (the exchange of {@link ./provisioning.ts}). */
  readonly authorize: () => Promise<ProvisioningAuthorization>
  /** Revokes it. Best effort. */
  readonly revoke?: (auth: ProvisioningAuthorization) => Promise<unknown>
  /** Where the connector keeps its files. */
  readonly workspace: string
  readonly clock?: Clock
  /** Lease. Default and maximum {@link GATE_LEASE_MS}. */
  readonly leaseMs?: number
  /** A connector in error this long closes the door. Default 60 s. */
  readonly networkLossMs?: number
  /** Heartbeat period. Default 5 s. */
  readonly heartbeatMs?: number
  /** A heartbeat later than this after the previous one means the machine was paused. Default 30 s. */
  readonly wakeGapMs?: number
  /** Delay between attempts to delete the reservation when the service is unreachable. Default 15 s. */
  readonly releaseRetryMs?: number
  /** One attempt to delete the reservation gives up after this long. Default 20 s. */
  readonly releaseTimeoutMs?: number
  /** Each call of the provider to the service gives up after this long. Default 30 s. */
  readonly requestTimeoutMs?: number
  /** Called first thing when the door closes (the listener closes with it). */
  readonly onClosing?: (reason: CloseReason) => void
  /** Called with a reason code only: no URL, no token, no host. */
  readonly onEvent?: (event: { type: "opened" | "closed" | "released" | "release_pending" | "release_abandoned"; reason?: CloseReason }) => void
  /** Provider dependencies (connector spawn, fetch, DNS). Tests only. */
  readonly providerDeps?: CloudflareProvisionedDeps
  /** Replaces how the provisioned provider is built from its credentials. Its slug is still checked. Tests only. */
  readonly buildProvider?: (creds: Record<string, string>) => TunnelProvider
}

export type GatePhase = "closed" | "opening" | "open" | "closing"

export interface GateAddressState {
  readonly phase: GatePhase
  /** Changes at every opening. A page or a request tied to an older one is no longer valid. */
  readonly operationId?: string
  readonly publicUrl?: string
  readonly expiresAt?: number
  /** After a close: whether the service confirmed the reservation is gone. */
  readonly remote?: "released" | "pending" | "abandoned"
}

export interface OpenedAddress {
  readonly operationId: string
  readonly publicUrl: string
  readonly host: string
  readonly expiresAt: number
}

export class GateOpenAbortedError extends Error {
  constructor() {
    super("phone-connect: the opening was cancelled")
    this.name = "GateOpenAbortedError"
  }
}

/** Refuses a target that is not the loopback address, or that is a port of the daemon. */
export function assertGateTarget(target: { host: string; port: number }, daemonPorts: readonly number[]): void {
  if (target.host !== "127.0.0.1" && target.host !== "::1") throw new Error("phone-connect: the door's target must be the loopback address")
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) throw new Error("phone-connect: invalid door port")
  if (daemonPorts.includes(target.port)) throw new Error("phone-connect: the door cannot point at a port of the daemon")
}

function hostOk(host: string, root: string): boolean {
  const h = host.toLowerCase()
  const r = root.toLowerCase().replace(/^\./, "")
  if (h === "trycloudflare.com" || h.endsWith(".trycloudflare.com")) return false
  return h.endsWith(`.${r}`)
}

export interface GateAddress {
  open(target: { host: string; port: number }): Promise<OpenedAddress>
  close(reason: CloseReason): Promise<void>
  state(): GateAddressState
  /** True while `operationId` is the operation of the open door. */
  isCurrent(operationId: string): boolean
}

export function createGateAddress(opts: GateAddressOptions): GateAddress {
  const clock = opts.clock ?? realClock
  const leaseMs = Math.min(opts.leaseMs ?? GATE_LEASE_MS, GATE_LEASE_MS)
  const lossMs = opts.networkLossMs ?? 60_000
  const heartbeatMs = opts.heartbeatMs ?? 5_000
  const wakeGapMs = opts.wakeGapMs ?? 30_000
  const retryMs = opts.releaseRetryMs ?? 15_000
  const releaseTimeoutMs = opts.releaseTimeoutMs ?? 20_000
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000
  const emit = (e: Parameters<NonNullable<GateAddressOptions["onEvent"]>>[0]): void => {
    try {
      opts.onEvent?.(e)
    } catch {
      /* an observer never changes the door */
    }
  }

  let phase: GatePhase = "closed"
  let operationId: string | undefined
  let opening: Promise<OpenedAddress> | undefined
  /** The start itself, before any error handling: what a close waits for once a reservation may exist. */
  let rawStart: Promise<OpenedAddress> | undefined
  /** A deletion of an earlier opening's reservation still being retried. It never outlives the next opening. */
  let pendingRelease: { cancel: () => void; auth: ProvisioningAuthorization; abort: () => void; attempt?: Promise<unknown> } | undefined
  let closing: Promise<void> | undefined
  let provider: TunnelProvider | undefined
  let auth: ProvisioningAuthorization | undefined
  let identity: TunnelIdentity | undefined
  let controller: AbortController | undefined
  let opened: OpenedAddress | undefined
  let remote: GateAddressState["remote"]
  let cancels: Array<() => void> = []
  let lossCancel: (() => void) | undefined

  const clearTimers = (): void => {
    for (const c of cancels) c()
    cancels = []
    lossCancel?.()
    lossCancel = undefined
  }

  /** The provider's calls to the service: each bounded in time, and all abortable together once the opening is over. */
  const boundedFetch = (base: FetchLike, controller: AbortController): FetchLike => (url, init) =>
    base(url, { ...init, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]) })

  const buildProvider = (token: string, controller: AbortController): TunnelProvider => {
    const creds = { provisionerUrl: opts.provisionerUrl, apiKey: token }
    const base = opts.providerDeps?.fetch ?? defaultFetch
    const p = opts.buildProvider
      ? opts.buildProvider(creds)
      : cloudflareProvisionedTunnelProvider(creds, { protocol: "http2", ...opts.providerDeps, fetch: boundedFetch(base, controller) })
    // Never anything but the provisioned tunnel: not quick, not a fallback.
    if (p.slug !== CLOUDFLARE_PROVISIONED_SLUG) throw new Error("phone-connect: the door only uses the cloudflare-provisioned tunnel")
    return p
  }

  /**
   * Ends the retries of an earlier opening: aborts a deletion in flight and waits for its authorization to be revoked,
   * so nothing of that opening can reach the service after the next opening's reservation.
   */
  const cancelPendingRelease = async (): Promise<void> => {
    const r = pendingRelease
    if (!r) return
    pendingRelease = undefined
    r.cancel()
    r.abort()
    // The deletion in flight settles (it was aborted) before anything of the next opening is sent.
    if (r.attempt) {
      await new Promise<void>(resolve => {
        const stop = clock.after(releaseTimeoutMs, resolve)
        void Promise.resolve(r.attempt).then(() => (stop(), resolve()), () => (stop(), resolve()))
      })
    }
    await Promise.resolve(opts.revoke?.(r.auth)).catch(() => {})
  }

  /** Deletes the reservation, retrying while the lease could still run. Resolves with where it ended. */
  const release = async (p: TunnelProvider, id: TunnelIdentity, a: ProvisioningAuthorization, deadline: number, abort: () => void, late?: Promise<unknown>): Promise<"released" | "pending" | "abandoned"> => {
    const attempt = (): Promise<boolean> =>
      new Promise<boolean>(resolve => {
        const stop = clock.after(releaseTimeoutMs, () => resolve(false))
        Promise.resolve(p.destroy?.(id)).then(
          () => (stop(), resolve(true)),
          () => (stop(), resolve(false)),
        )
      })
    const finish = async (r: "released" | "abandoned", mine: boolean): Promise<typeof r> => {
      // The authorization stays valid until a start that outlived the close has landed and been swept.
      if (late) await late.catch(() => {})
      await Promise.resolve(opts.revoke?.(a)).catch(() => {})
      if (mine) emit({ type: r === "released" ? "released" : "release_abandoned" })
      return r
    }
    if (await attempt()) {
      if (!late) return finish("released", true)
      // Not awaited: the close does not wait for a start that never answers; the next opening waits for it.
      const me = { cancel: () => {}, auth: a, abort, attempt: undefined as Promise<unknown> | undefined }
      pendingRelease = me
      me.attempt = finish("released", true).finally(() => {
        if (pendingRelease === me) pendingRelease = undefined
      })
      return "released"
    }
    emit({ type: "release_pending" })
    // Keep trying in the background, until the next opening or the lease's end (the service expires it by itself then).
    const me: NonNullable<typeof pendingRelease> = { cancel: () => {}, auth: a, abort }
    pendingRelease = me
    const alive = (): boolean => pendingRelease === me
    const again = (): void => {
      if (clock.now() >= deadline) {
        pendingRelease = undefined
        remote = "abandoned"
        void finish("abandoned", true)
        return
      }
      me.cancel = clock.after(retryMs, () => {
        if (!alive()) return
        const run = attempt()
        me.attempt = run
        void run.then(ok => {
          if (!alive()) return
          if (ok) {
            pendingRelease = undefined
            remote = "released"
            void finish("released", true)
          } else again()
        })
      })
    }
    again()
    return "pending"
  }

  const doClose = async (reason: CloseReason): Promise<void> => {
    clearTimers()
    const p = provider
    const id = identity
    const a = auth
    const deadline = opened?.expiresAt ?? clock.now() + leaseMs
    // The operation ends here; anything tied to it stops being valid.
    operationId = undefined
    opened = undefined
    try {
      opts.onClosing?.(reason)
    } catch {
      /* the listener closing must not keep the tunnel open */
    }
    const inflight = rawStart
    const ctl = controller
    let late: Promise<unknown> | undefined
    if (p) {
      await p.stop().catch(() => {})
      // A start still waiting on the service may create the reservation after the stop: let it settle first, so the
      // deletion below is the last word. The wait is bounded; a start that outlasts it is swept by a second deletion.
      if (inflight) {
        let settled = false
        const done = inflight.then(() => {}, () => {}).finally(() => (settled = true))
        await new Promise<void>(resolve => {
          const stop = clock.after(releaseTimeoutMs, resolve)
          void done.then(() => (stop(), resolve()))
        })
        if (!settled && id) {
          // The start outlived the wait: cut its calls, and sweep what it creates if it ever lands.
          ctl?.abort()
          late = done.then(() => p.destroy?.(id)).catch(() => {})
        }
      }
    }
    provider = undefined
    controller = undefined
    identity = undefined
    auth = undefined
    if (p && id && a) remote = await release(p, id, a, Math.max(deadline, clock.now()), () => ctl?.abort(), late)
    else if (a) await Promise.resolve(opts.revoke?.(a)).catch(() => {})
    phase = "closed"
    emit({ type: "closed", reason })
  }

  const close = (reason: CloseReason): Promise<void> => {
    if (closing) return closing
    if (phase === "closed") return Promise.resolve()
    phase = "closing"
    closing = doClose(reason).finally(() => {
      closing = undefined
    })
    return closing
  }

  const start = async (target: { host: string; port: number }, myOp: string): Promise<OpenedAddress> => {
    const current = (): boolean => operationId === myOp
    await cancelPendingRelease()
    if (!current()) throw new GateOpenAbortedError()
    const a = await opts.authorize()
    if (!current()) {
      await Promise.resolve(opts.revoke?.(a)).catch(() => {})
      throw new GateOpenAbortedError()
    }
    const startedAt = clock.now()
    const deadline = Math.min(startedAt + leaseMs, a.expiresAt)
    const lease = deadline - startedAt
    if (lease < 60_000) {
      await Promise.resolve(opts.revoke?.(a)).catch(() => {})
      throw new Error("phone-connect: the provisioning authorization is too short")
    }
    auth = a
    identity = { key: GATE_TUNNEL_KEY, hostnames: [], root: opts.root, leaseSeconds: Math.floor(lease / 1000) }
    controller = new AbortController()
    provider = buildProvider(a.token, controller)
    const p = provider
    const result = await p
      .start({
        target,
        workspace: opts.workspace,
        tunnel: identity,
        onHealth: (h: TunnelHealth) => {
          if (!current()) return
          if (h.state === "error") {
            lossCancel ??= clock.after(lossMs, () => void close("network_lost"))
          } else if (h.state === "active") {
            lossCancel?.()
            lossCancel = undefined
          }
        },
      })
      .catch((err: unknown) => {
        throw err instanceof TunnelStartAbortedError ? new GateOpenAbortedError() : err
      })
    if (!current()) throw new GateOpenAbortedError()
    const hosts = result.hostnames ?? [new URL(result.publicUrl).hostname]
    const url = new URL(result.publicUrl)
    if (url.protocol !== "https:" || !hosts.every(h => hostOk(h, opts.root)) || !hostOk(url.hostname, opts.root)) {
      throw new Error("phone-connect: the service returned an address outside the door's domain")
    }
    if (clock.now() >= deadline - 1_000) throw new Error("phone-connect: the address took longer than its lease to be made")
    const expiresAt = deadline
    opened = { operationId: myOp, publicUrl: `https://${url.hostname}`, host: url.hostname.toLowerCase(), expiresAt }
    phase = "open"
    let last = clock.now()
    cancels.push(
      clock.after(Math.max(0, deadline - clock.now()), () => void close("lease_expired")),
      clock.every(heartbeatMs, () => {
        const t = clock.now()
        const gap = t - last
        last = t
        if (gap > wakeGapMs) void close("wake")
      }),
    )
    emit({ type: "opened" })
    return opened
  }

  return {
    async open(target) {
      assertGateTarget(target, opts.daemonPorts)
      for (;;) {
        if (closing) await closing
        if (opening) return opening
        if (phase === "open" && opened) return opened
        if (phase !== "closed") continue
        break
      }
      phase = "opening"
      remote = undefined
      const myOp = randomBytes(12).toString("base64url")
      operationId = myOp
      const raw = start(target, myOp)
      rawStart = raw
      const run = raw
        .catch(async (err: unknown) => {
          if (operationId === myOp) await close("start_failed")
          throw err
        })
        .finally(() => {
          opening = undefined
          if (rawStart === raw) rawStart = undefined
        })
      opening = run
      return run
    },
    close,
    state() {
      return {
        phase,
        ...(operationId ? { operationId } : {}),
        ...(opened ? { publicUrl: opened.publicUrl, expiresAt: opened.expiresAt } : {}),
        ...(remote ? { remote } : {}),
      }
    },
    isCurrent: id => phase === "open" && operationId === id,
  }
}
