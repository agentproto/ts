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
 *   pause of the machine (a gap in the heartbeat), from the gesture on.
 * - **A bounded target, checked.** What is asked of the service is the loopback
 *   address and a port that is not a port of the daemon. What the connector really
 *   forwards to is the service's configuration, not ours: with
 *   {@link GateAddressOptions.challenge}, the door is not open until its public
 *   address has led back here.
 * - **No redirect.** No call to the service follows one.
 * - **No connector left behind.** One that outlived a killed daemon is stopped at
 *   the next start ({@link ./connector-record.ts}).
 *
 * The authorization is held in memory and passed to the provider as its bearer;
 * it is revoked when the door closes.
 *
 * How it is built: two objects and one queue.
 *
 * - An {@link Operation} is one gesture. It ends once, for one reason, at once: from then on nothing of a start is
 *   sent, and whoever waited for it is told.
 * - A {@link Lease} is an authorization and everything made with it. There is one slot for it, occupied until the
 *   release is over, and no opening asks for anything while it is occupied.
 * - Everything that touches the tunnel's key runs in the queue, one job at a time. The wait between two attempts to
 *   release is outside it. {@link releasePass} is the only way a lease ends, and a release is never cancelled.
 *
 * A call the service has already accepted cannot be recalled from here. What closes that gap is in the contract
 * (docs/design/phone-connect-provisioning.md): the service checks the authorization in the transaction that writes,
 * and revoking an authorization deletes its reservation.
 */

import { randomBytes } from "node:crypto"

import { CLOUDFLARE_PROVISIONED_SLUG, cloudflareProvisionedTunnelProvider, ProvisionerError } from "../../remote-providers/cloudflare-provisioned.js"
import type { CloudflareProvisionedDeps } from "../../remote-providers/cloudflare-provisioned.js"
import type { ProviderStartResult, TunnelHealth, TunnelIdentity } from "../../remote-providers/types.js"
import { TunnelStartAbortedError } from "../../remote-providers/types.js"
import type { TunnelProvider } from "../../remote-providers/registry.js"
import { defaultFetch, type ProvisioningAuthorization } from "./provisioning.js"
import type { FetchLike } from "../../remote-providers/cloudflare-api.js"
import { defaultPublicDns } from "../../remote-providers/dns-resolver.js"
import { recordConnector, stopLeftConnector } from "./connector-record.js"
import { createSerial } from "./serial.js"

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
  /** Each step of a release (stop, end of the start, deletion, revocation) is waited for this long. Default 20 s. */
  readonly releaseTimeoutMs?: number
  /** Each call of an opening to the service gives up after this long. Default 30 s. */
  readonly requestTimeoutMs?: number
  /** Called first thing when the door closes (the listener closes with it). */
  readonly onClosing?: (reason: CloseReason) => void
  /**
   * Called with the public host once the connector runs. The path is then asked through the public address, and the
   * opening fails unless the answer comes back. Without it, nothing checks where the service sends the requests.
   */
  readonly challenge?: (host: string) => { readonly path: string; readonly answer: string }
  /** Called with a reason code only: no URL, no token, no host. */
  readonly onEvent?: (event: { type: "opened" | "closed" | "released" | "release_pending" | "release_abandoned"; reason?: CloseReason }) => void
  /** Provider dependencies (connector spawn, fetch, DNS). Tests only. */
  readonly providerDeps?: CloudflareProvisionedDeps
  /** Replaces how the provisioned provider is built from its credentials. Its slug is still checked. Tests only. */
  readonly buildProvider?: (creds: Record<string, string>) => TunnelProvider
}

/** One gesture, from the call of `open` to the end of its close. Its identity is what tells an old one from the current one. */
interface Operation {
  readonly id: string
  readonly startedAt: number
  /** Aborted when the operation ends: it frees whoever waits for a step of the opening. */
  readonly ended: AbortController
  /** Set as soon as the operation ends: resolved when its close is over. */
  closing?: Promise<void>
  closed: boolean
  opened?: OpenedAddress
  promise?: Promise<OpenedAddress>
  /** Cancels of its timers. */
  readonly timers: Array<() => void>
  cancelLoss?: () => void
  lastBeat: number
}

/** An authorization, and what was made with it, from the moment it is received until it is released. */
interface Lease {
  readonly owner: Operation
  readonly auth: ProvisioningAuthorization
  readonly identity: TunnelIdentity
  readonly deadline: number
  /** Unset when nothing was started with the authorization. */
  provider?: TunnelProvider
  /** Settles, without failing, when the start is over. */
  start: Promise<void>
  /** When the start was over. Only a deletion sent after that counts. */
  startEndedAt?: number
  readonly cutStart: AbortController
  /** A call of the start was cut: the service may still act on it, so one more deletion follows after a delay. */
  cut: boolean
  /** A call that writes got no answer: only a confirmed revocation, or the authorization's end, rules out that it lands later. */
  unanswered: boolean
  /** The signal of the deletion being sent. A new one for each attempt. */
  deletion?: AbortController
  stopAsked: boolean
  deleted: boolean
  /** The lease ended before the deletion was confirmed. */
  abandoned: boolean
  announcedPending: boolean
  cancelRetry?: () => void
}

/** How long the public address may take to lead here, how long one request may take, and the pause between two. */
const CHECK_MS = 60_000
const CHECK_REQUEST_MS = 10_000
const CHECK_PAUSE_MS = 2_000

/** What {@link within} gives when the time ran out. */
const TIMED_OUT = Symbol("timed out")

export type GatePhase = "closed" | "opening" | "open" | "closing"

export interface GateAddressState {
  readonly phase: GatePhase
  /** Changes at every opening. A page or a request tied to an older one is no longer valid. For the private link only: never in the public page or a log. */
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

  stopLeftConnector(opts.workspace)
  const serial = createSerial()
  /** The latest gesture, over or not. */
  let op: Operation | undefined
  /** The one slot. */
  let slot: Lease | undefined
  /** How the last lease ended. */
  let released: "released" | "abandoned" | undefined

  /** Waits for `p` for at most `ms`. */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise((resolve, reject) => {
      const stop = clock.after(ms, () => resolve(TIMED_OUT))
      p.then(resolve, reject).finally(stop)
    })

  /** One step of a release: bounded, whatever the dependency does. */
  const step = <T>(f: () => Promise<T> | undefined): Promise<T | undefined | typeof TIMED_OUT> => within((async () => f())(), releaseTimeoutMs)

  /** Waits for `p`, or fails as soon as the operation ends. */
  const whileLive = <T>(o: Operation, p: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const over = (): void => reject(new GateOpenAbortedError())
      if (o.ended.signal.aborted) over()
      o.ended.signal.addEventListener("abort", over, { once: true })
      p.then(resolve, reject)
    })

  /** Why an operation nobody ended yet should be over: timers run late after a pause. */
  const overdue = (o: Operation): CloseReason | undefined => {
    const t = clock.now()
    if (t - o.lastBeat > wakeGapMs) return "wake"
    return o.opened && t >= o.opened.expiresAt ? "lease_expired" : undefined
  }

  /** Ends an operation, once: the first reason wins. Everything up to `ended.abort()` is synchronous. */
  const end = (o: Operation, reason: CloseReason): Promise<void> => {
    if (o.closing) return o.closing
    // queued before anyone is told: an opening asked for by `onClosing` comes after this close
    o.closing = serial(async () => {
      if (slot?.owner === o) await releasePass(slot)
      o.closed = true
      emit({ type: "closed", reason })
    })
    for (const cancel of o.timers) cancel()
    o.cancelLoss?.()
    try {
      opts.onClosing?.(reason)
    } catch {
      /* the listener closing must not keep the tunnel open */
    }
    o.ended.abort()
    return o.closing
  }

  /** The provider's calls. A deletion belongs to the release; anything else to the opening, and stops with it. */
  const fetchFor = (o: Operation, l: Lease): FetchLike => {
    const base = opts.providerDeps?.fetch ?? defaultFetch
    return async (url, init) => {
      if (init?.method === "DELETE") return base(url, { redirect: "error", ...init, ...(l.deletion ? { signal: l.deletion.signal } : {}) })
      if (o.closing) throw new GateOpenAbortedError()
      const late = new AbortController()
      let answered = false
      // The timer is not cancelled by the answer: it also bounds the reading of the body.
      clock.after(requestTimeoutMs, () => {
        if (!answered && init?.method === "PUT") l.cut = true
        late.abort(new Error("phone-connect: the service did not answer in time"))
      })
      const signal = AbortSignal.any([l.cutStart.signal, late.signal, ...(init?.signal ? [init.signal] : [])])
      try {
        return await base(url, { redirect: "error", ...init, signal })
      } finally {
        answered = true
      }
    }
  }

  const buildProvider = (o: Operation, l: Lease): TunnelProvider => {
    const creds = { provisionerUrl: opts.provisionerUrl, apiKey: l.auth.token }
    const deps = opts.providerDeps
    const sleep = deps?.dnsSleep ?? ((ms: number) => new Promise<void>(r => void clock.after(ms, r)))
    const p = opts.buildProvider
      ? opts.buildProvider(creds)
      : cloudflareProvisionedTunnelProvider(creds, {
          ...deps,
          // the door is TCP only: `protocol` comes after the spread so nothing can put it back to QUIC
          protocol: "http2",
          fetch: fetchFor(o, l),
          closedEnv: true,
          onSpawn: proc => {
            deps?.onSpawn?.(proc)
            recordConnector(opts.workspace, proc)
          },
          // the wait for public DNS (up to a minute) ends with the operation
          dnsSleep: ms => whileLive(o, sleep(ms)),
          dnsRetrySleep: deps?.dnsRetrySleep ?? sleep,
        })
    // Never anything but the provisioned tunnel: not quick, not a fallback.
    if (p.slug !== CLOUDFLARE_PROVISIONED_SLUG) throw new Error("phone-connect: the door only uses the cloudflare-provisioned tunnel")
    return p
  }

  /** Whether the service answered a call that failed. A 5xx may come from in front of it, with the call still running. */
  const wasAnswered = (err: unknown): boolean =>
    (err instanceof ProvisionerError && err.status < 500) || err instanceof TunnelStartAbortedError || err instanceof GateOpenAbortedError

  /** Revokes, for at most one step. True when the service confirmed it. */
  const revoke = async (auth: ProvisioningAuthorization): Promise<boolean> => {
    if (!opts.revoke) return false
    const r = await step(() => opts.revoke?.(auth)).catch(() => false)
    return r !== false && r !== TIMED_OUT
  }

  /** One deletion, with a signal of its own. True when the service confirmed it. */
  const deleteReservation = async (l: Lease, p: TunnelProvider): Promise<boolean> => {
    const sent = (l.deletion = new AbortController())
    try {
      if ((await step(() => p.destroy?.(l.identity))) !== TIMED_OUT) return true
      l.unanswered = true
      sent.abort(new Error("phone-connect: the deletion was not answered in time"))
    } catch (err) {
      if (!wasAnswered(err)) l.unanswered = true
    }
    return false
  }

  /**
   * The only way a lease ends. Runs in the queue; every step is bounded in time and one that was confirmed is not
   * done again. If the slot cannot be freed yet, the next pass is scheduled.
   */
  const releasePass = async (l: Lease): Promise<void> => {
    l.cancelRetry?.()
    const p = l.provider
    if (p) {
      if (!l.stopAsked) {
        l.stopAsked = true
        // a connector that does not exit loses its reservation all the same
        await step(() => p.stop()).catch(() => {})
      }
      if (l.startEndedAt === undefined && !l.cutStart.signal.aborted) {
        await step(() => l.start)
        if (l.startEndedAt === undefined) {
          l.cut = true
          l.cutStart.abort(new Error("phone-connect: the opening was cancelled"))
        }
      }
      if (!l.deleted && !l.abandoned) {
        const counts = l.startEndedAt !== undefined && clock.now() >= l.startEndedAt + (l.cut ? retryMs : 0)
        if ((await deleteReservation(l, p)) && counts) l.deleted = true
        else if (clock.now() >= l.deadline) {
          l.abandoned = true
          emit({ type: "release_abandoned" })
        }
      }
    }
    if (!p || l.deleted || l.abandoned) {
      const revoked = await revoke(l.auth)
      if (revoked || !l.unanswered || clock.now() >= l.auth.expiresAt) {
        slot = undefined
        if (p) released = l.abandoned ? "abandoned" : "released"
        if (l.deleted) emit({ type: "released" })
        return
      }
    }
    if (!l.announcedPending && !l.abandoned) {
      l.announcedPending = true
      emit({ type: "release_pending" })
    }
    l.cancelRetry = clock.after(retryMs, () => {
      void serial(async () => {
        if (slot === l) await releasePass(l)
      })
    })
  }

  /** Frees the slot for a new opening, or refuses it: the opening sends nothing while an earlier lease is not over. */
  const freeSlot = async (o: Operation): Promise<void> => {
    if (o.closing || !slot) return
    await releasePass(slot)
    if (slot) throw new Error("phone-connect: the previous address is still being released, try again")
  }

  const arm = (o: Operation): void => {
    o.timers.push(
      clock.after(leaseMs, () => void end(o, "lease_expired")),
      clock.every(heartbeatMs, () => {
        const reason = overdue(o)
        o.lastBeat = clock.now()
        if (reason) void end(o, reason)
      }),
    )
  }

  const authorize = async (o: Operation): Promise<ProvisioningAuthorization> => {
    const asked = (async () => opts.authorize())()
    try {
      const a = await whileLive(o, within(asked, requestTimeoutMs))
      if (a === TIMED_OUT) throw new Error("phone-connect: no provisioning authorization in time")
      return a
    } catch (err) {
      // it may still come, with nobody left to use it
      void asked.then(revoke).catch(() => {})
      throw err
    }
  }

  /** What the public address answers. Undefined = it cannot be reached yet (no DNS, or an error of the edge). */
  const ask = async (host: string, path: string, signal: AbortSignal): Promise<string | undefined> => {
    const deps = opts.providerDeps
    let get = deps?.probeFetch ?? deps?.fetch ?? defaultFetch
    if (deps?.publicDns !== false) {
      // like the health probes: the system resolver may have cached the absence of a new name
      const dns = deps?.publicDns ?? defaultPublicDns()
      const found = await dns.resolve(host)
      if (found.kind === "no-answer") return undefined
      const address = found.kind === "answer" ? found.addresses[0] : undefined
      if (address) get = dns.pinnedFetch(host, address)
    }
    const res = await get(`https://${host}${path}`, { method: "GET", redirect: "error", signal })
    return res.status >= 500 ? undefined : await res.text()
  }

  /** Fails unless the public address leads to whoever gave the challenge. */
  const checkAddress = async (o: Operation, host: string): Promise<void> => {
    if (!opts.challenge) return
    const { path, answer } = opts.challenge(host)
    const until = clock.now() + CHECK_MS
    // A second wrong answer is enough: the address leads somewhere else, and it is public.
    for (let wrong = 0; ; ) {
      const cut = new AbortController()
      const signal = AbortSignal.any([o.ended.signal, cut.signal])
      const got = await whileLive(o, within(ask(host, path, signal), CHECK_REQUEST_MS).catch(() => undefined))
      cut.abort()
      if (got === answer) return
      if (typeof got === "string") wrong++
      if (wrong >= 2 || clock.now() >= until) throw new Error("phone-connect: the public address does not lead to this door")
      await whileLive(o, new Promise<void>(r => void clock.after(CHECK_PAUSE_MS, r)))
    }
  }

  const startAddress = async (o: Operation, target: { host: string; port: number }): Promise<OpenedAddress> => {
    if (o.closing) throw new GateOpenAbortedError()
    released = undefined
    const auth = await authorize(o)
    const now = clock.now()
    const deadline = Math.min(o.startedAt + leaseMs, auth.expiresAt)
    const l: Lease = {
      owner: o,
      auth,
      identity: { key: GATE_TUNNEL_KEY, hostnames: [], root: opts.root, leaseSeconds: Math.floor((deadline - now) / 1000) },
      deadline,
      start: Promise.resolve(),
      cutStart: new AbortController(),
      cut: false,
      unanswered: false,
      stopAsked: false,
      deleted: false,
      abandoned: false,
      announcedPending: false,
    }
    // From here the authorization has an owner: whatever happens next, the end of the operation releases it.
    slot = l
    if (o.closing) throw new GateOpenAbortedError()
    if (deadline - now < 60_000) throw new Error("phone-connect: the provisioning authorization is too short")
    o.timers.push(clock.after(deadline - now, () => void end(o, "lease_expired")))
    const p = buildProvider(o, l)
    l.provider = p
    const starting: Promise<ProviderStartResult> = (async () =>
      p.start({
        target,
        workspace: opts.workspace,
        tunnel: l.identity,
        onHealth: (h: TunnelHealth) => {
          if (o.closing) return
          if (h.state === "error") {
            o.cancelLoss ??= clock.after(lossMs, () => void end(o, "network_lost"))
          } else if (h.state === "active") {
            o.cancelLoss?.()
            delete o.cancelLoss
          }
        },
      }))()
    l.start = starting
      .then(
        () => {
          // a connector that came up after the stop was asked is stopped by the one who made it
          if (l.stopAsked) void p.stop().catch(() => {})
        },
        (err: unknown) => {
          if (!wasAnswered(err)) l.unanswered = true
        },
      )
      .then(() => {
        l.startEndedAt = clock.now()
      })
    const result = await whileLive(o, starting)
    const hosts = result.hostnames ?? [new URL(result.publicUrl).hostname]
    const url = new URL(result.publicUrl)
    if (url.protocol !== "https:" || !hosts.every(h => hostOk(h, opts.root)) || !hostOk(url.hostname, opts.root)) {
      throw new Error("phone-connect: the service returned an address outside the door's domain")
    }
    await checkAddress(o, url.hostname.toLowerCase())
    if (clock.now() >= deadline - 1_000) throw new Error("phone-connect: the address took longer than its lease to be made")
    const late = overdue(o)
    if (late) void end(o, late)
    if (o.closing) throw new GateOpenAbortedError()
    o.opened = { operationId: o.id, publicUrl: `https://${url.hostname}`, host: url.hostname.toLowerCase(), expiresAt: deadline }
    emit({ type: "opened" })
    return o.opened
  }

  const run = async (o: Operation, target: { host: string; port: number }): Promise<OpenedAddress> => {
    try {
      await whileLive(o, serial(() => freeSlot(o)))
      return await whileLive(o, serial(() => startAddress(o, target)))
    } catch (err) {
      // a failure is told once the door is closed; an operation ended from outside is told at once
      if (!o.closing) await end(o, "start_failed")
      throw err
    }
  }

  return {
    async open(target) {
      assertGateTarget(target, opts.daemonPorts)
      // a loop: `onClosing` may have opened a new one already
      while (op && !op.closing) {
        const reason = overdue(op)
        if (!reason) return op.promise!
        void end(op, reason)
      }
      const t = clock.now()
      const o: Operation = { id: randomBytes(16).toString("base64url"), startedAt: t, lastBeat: t, ended: new AbortController(), closed: false, timers: [] }
      op = o
      arm(o)
      return (o.promise = run(o, target))
    },
    async close(reason) {
      if (op) await end(op, reason)
    },
    state() {
      // the timers may be late: past its end the door is closed, whether they ran or not
      const over = !op || op.closed || (!op.closing && overdue(op) !== undefined)
      const phase: GatePhase = over ? "closed" : op!.closing ? "closing" : op!.opened ? "open" : "opening"
      const remote = slot ? (slot.abandoned ? "abandoned" : "pending") : released
      return {
        phase,
        ...(op && !op.closing && !over ? { operationId: op.id } : {}),
        ...(op?.opened && !op.closing && !over ? { publicUrl: op.opened.publicUrl, expiresAt: op.opened.expiresAt } : {}),
        ...(over && remote ? { remote } : {}),
      }
    },
    isCurrent: id => op?.id === id && op.opened !== undefined && !op.closing && !overdue(op),
  }
}
