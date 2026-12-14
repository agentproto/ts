/**
 * The REACH router: one way to reach the owner for each approval, with
 * receipts and a floor.
 *
 * On `approval:requested` it builds one message (`message.ts`) and hands it to
 * the adapters of the owner's route, in order, until one acknowledges
 * (`delivered`, `deferred` or `deduped`). A `deferred` whose `until` is later
 * than the message's `expiresAt` counts as `undelivered(deferred-past-expiry)`
 * and the route goes on, and so does a `deferred` whose `until` is already
 * past (`undelivered(deferred-past-due)`): neither can stand for a real
 * hold. Every attempt is appended to `<id>/reach.json`.
 * When no adapter acknowledges, it emits `reach:undelivered` on the session
 * bus and logs `reach: undelivered <approvalId>`.
 *
 * Before sending it reads `reach.json`: an acknowledging receipt for the same
 * `dedupeKey` means it was already handed over, so nothing is sent again (a
 * daemon restart does not re-announce).
 *
 * The watchdog (every 30 s): a pending approval older than 60 s with no
 * acknowledging receipt is logged `reach: MISSING <approvalId>` and sent
 * through the floor, the last `telegram` adapter of the route, else
 * `reach:undelivered` is emitted. Once per approval per daemon run, and not at
 * all when `reach.json` already holds a watchdog receipt `undelivered` with a
 * terminal reason (`channel-not-listed`, `not-found`, `not-pending`).
 *
 * On `approval:decided`, `approval:expired` and `approval:cancelled` it calls `close` on the
 * adapter that acknowledged, if that adapter has one.
 *
 * A parked tool permission rides the same route: on `session:permission-request`
 * (for a tool the host chose to announce) the host-built `permission:<id>` ask
 * is handed to the same adapters. It has no record to keep receipts on, so an
 * undelivered one is only logged; the permission itself still fails closed on
 * its own timeout. The answer comes back through `applyReachAnswer`.
 *
 * An approval requested with `reach: false` is left alone entirely.
 */

import { isAcknowledged, type ReachAdapter, type ReachCloseOutcome, type ReachMessage, type ReachReceipt } from "@agentproto/reach"

import type { ApprovalsEngine } from "../approvals/engine.js"
import type { ReachReceiptEntry } from "../approvals/types.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { PendingPermission } from "../sessions/types.js"
import {
  approvalDedupeKey,
  buildApprovalReachMessage,
  buildPermissionReachMessage,
  type ApprovalRepresentation,
} from "./message.js"

export const REACH_WATCHDOG_INTERVAL_MS = 30_000
export const REACH_MISSING_AFTER_MS = 60_000
const TERMINAL_REASONS = new Set(["channel-not-listed", "not-found", "not-pending"])

/**
 * One adapter attempt, with the rules shared by approvals and tells: a throw
 * is `failed(adapter-threw)`, and a `deferred` already past due, or past the
 * message's expiry, counts as `undelivered`.
 */
export async function sendToAdapter(adapter: ReachAdapter, message: ReachMessage): Promise<ReachReceipt> {
  let receipt: ReachReceipt
  try {
    receipt = await adapter.send(message)
  } catch {
    receipt = { status: "failed", reason: "adapter-threw", adapterId: adapter.id, at: new Date().toISOString() }
  }
  if (receipt.status === "deferred") {
    const until = Date.parse(receipt.until)
    const reason =
      until <= Date.now()
        ? "deferred-past-due"
        : message.expiresAt !== undefined && until > Date.parse(message.expiresAt)
          ? "deferred-past-expiry"
          : undefined
    if (reason) receipt = { status: "undelivered", reason, adapterId: receipt.adapterId, at: receipt.at }
  }
  return receipt
}

/**
 * Walk a route for a message that has no approval behind it (a tell): `via`
 * is tried first, then the rest in route order; the first acknowledgement
 * stops. Every attempt goes to `onReceipt`; nothing is stored here.
 */
export async function sendThroughRoute(
  route: readonly ReachAdapter[],
  message: ReachMessage,
  opts: { via?: string; onReceipt?: (receipt: ReachReceipt, adapter: ReachAdapter) => void } = {},
): Promise<ReachReceipt[]> {
  const first = opts.via === undefined ? undefined : route.find(a => a.id === opts.via)
  const ordered = first ? [first, ...route.filter(a => a !== first)] : [...route]
  const receipts: ReachReceipt[] = []
  for (const adapter of ordered) {
    const receipt = await sendToAdapter(adapter, message)
    receipts.push(receipt)
    opts.onReceipt?.(receipt, adapter)
    if (isAcknowledged(receipt)) break
  }
  return receipts
}

export interface ReachRouterOptions {
  events: Pick<SessionEventBus, "onAny" | "emit">
  engine: Pick<ApprovalsEngine, "get" | "list" | "listReachReceipts" | "appendReachReceipt">
  /** The owner's route, in order. */
  route: readonly ReachAdapter[]
  /** Parked tool permissions to route. Absent: only approvals are routed. */
  permissions?: {
    listPendingPermissions(): PendingPermission[]
    /** Tool names that get an ask (the host's allow-list). */
    tools: readonly string[]
  }
  /** One line per event worth an operator's eye. Default `console.warn`. */
  log?: (line: string) => void
  watchdogIntervalMs?: number
  missingAfterMs?: number
}

export interface ReachRouter {
  start(): void
  stop(): void
  /** The `approval:requested` pass for one approval. Resolves when done. */
  route(approvalId: string): Promise<void>
  /**
   * Present an unanswered approval again (a higher ordinal, the same
   * `dedupeKey`): the previous presentation is closed `superseded` first, on
   * the adapter that acknowledged it (a failed close never blocks), then the
   * route is walked for the new one. `sent` once a channel acknowledged it,
   * `skipped` when the approval is no longer pending. A presentation whose
   * receipt is already kept answers `sent` without sending again (a restart
   * never re-announces); `undelivered` otherwise.
   */
  represent(approvalId: string, representation: ApprovalRepresentation): Promise<"sent" | "skipped" | "undelivered">
  /** The `session:permission-request` pass for one parked permission. */
  routePermission(permissionId: string): Promise<void>
  /** One watchdog pass. Resolves when every floor attempt it started is done. */
  sweep(): Promise<void>
}

type Attempt = { adapterId: string; status: string; reason?: string }

export function createReachRouter(opts: ReachRouterOptions): ReachRouter {
  const log = opts.log ?? (line => console.warn(line))
  const intervalMs = opts.watchdogIntervalMs ?? REACH_WATCHDOG_INTERVAL_MS
  const missingAfterMs = opts.missingAfterMs ?? REACH_MISSING_AFTER_MS
  const floor = [...opts.route].reverse().find(a => a.kind === "telegram")

  const inflight = new Map<string, Promise<void>>()
  const missingReported = new Set<string>()
  const closed = new Set<string>()
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  /** The latest acknowledging receipt for the key; with `ordinal`, only for
   *  that presentation (a receipt without one is the first). */
  function acknowledged(approvalId: string, dedupeKey: string, ordinal?: number): ReachReceiptEntry | undefined {
    let receipts: ReachReceiptEntry[] = []
    try {
      receipts = opts.engine.listReachReceipts(approvalId)
    } catch (err) {
      log(`reach: could not read receipts for ${approvalId}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return [...receipts]
      .reverse()
      .find(r => r.dedupeKey === dedupeKey && isAcknowledged(r) && (ordinal === undefined || (r.ordinal ?? 1) === ordinal))
  }

  /** A persisted watchdog receipt `undelivered` with a terminal reason means an
   *  earlier run already reported it, and a retry cannot change the answer.
   *  A `failed` receipt (a send error can heal) is retried once per run. */
  function reportedByWatchdog(approvalId: string): boolean {
    try {
      return opts.engine
        .listReachReceipts(approvalId)
        .some(r => r.trigger === "watchdog" && r.status === "undelivered" && r.reason !== undefined && TERMINAL_REASONS.has(r.reason))
    } catch {
      return false
    }
  }

  async function attempt(
    approvalId: string,
    adapter: ReachAdapter,
    message: ReachMessage,
    trigger: ReachReceiptEntry["trigger"],
  ): Promise<ReachReceipt> {
    const receipt = await sendToAdapter(adapter, message)
    const entry: ReachReceiptEntry = {
      dedupeKey: message.dedupeKey,
      ...(message.ordinal !== undefined && message.ordinal > 1 ? { ordinal: message.ordinal } : {}),
      adapterId: adapter.id,
      kind: adapter.kind,
      status: receipt.status,
      ...(receipt.status === "deferred" ? { until: receipt.until } : {}),
      ...(receipt.status === "undelivered" || receipt.status === "failed" ? { reason: receipt.reason } : {}),
      at: receipt.at,
      trigger,
    }
    try {
      opts.engine.appendReachReceipt(approvalId, entry)
    } catch (err) {
      log(`reach: could not write a receipt for ${approvalId}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return receipt
  }

  function undelivered(
    approvalId: string,
    dedupeKey: string,
    trigger: ReachReceiptEntry["trigger"],
    attempts: Attempt[],
  ): void {
    log(`reach: undelivered ${approvalId}`)
    opts.events.emit({ type: "reach:undelivered", approvalId, dedupeKey, trigger, attempts, ts: new Date().toISOString() })
  }

  function summarize(r: ReachReceipt): Attempt {
    return {
      adapterId: r.adapterId,
      status: r.status,
      ...(r.status === "undelivered" || r.status === "failed" ? { reason: r.reason } : {}),
    }
  }

  /** One pass at a time per approval: the route and the watchdog never send
   *  the same approval concurrently. */
  function exclusive(approvalId: string, run: () => Promise<void>): Promise<void> {
    const running = inflight.get(approvalId)
    if (running) return running
    const p = run().finally(() => inflight.delete(approvalId))
    inflight.set(approvalId, p)
    return p
  }

  function routeApproval(approvalId: string): Promise<void> {
    return exclusive(approvalId, async () => {
      const record = opts.engine.get(approvalId)
      if (!record || record.status !== "pending" || record.reach === false) return
      const message = buildApprovalReachMessage(record)
      if (acknowledged(approvalId, message.dedupeKey, 1)) return
      const attempts: Attempt[] = []
      for (const adapter of opts.route) {
        const receipt = await attempt(approvalId, adapter, message, "route")
        attempts.push(summarize(receipt))
        if (isAcknowledged(receipt)) return
      }
      undelivered(approvalId, message.dedupeKey, "route", attempts)
    })
  }

  async function sweep(): Promise<void> {
    const started: Promise<void>[] = []
    const nowMs = Date.now()
    for (const record of opts.engine.list({ status: "pending" })) {
      if (record.reach === false || missingReported.has(record.id) || inflight.has(record.id)) continue
      if (nowMs - Date.parse(record.requestedAt) <= missingAfterMs) continue
      if (acknowledged(record.id, approvalDedupeKey(record.id), 1)) continue
      if (reportedByWatchdog(record.id)) continue
      missingReported.add(record.id)
      log(`reach: MISSING ${record.id}`)
      started.push(
        exclusive(record.id, async () => {
          const current = opts.engine.get(record.id)
          if (!current || current.status !== "pending") return
          const message = buildApprovalReachMessage(current)
          const attempts: Attempt[] = []
          if (floor) {
            const receipt = await attempt(record.id, floor, message, "watchdog")
            attempts.push(summarize(receipt))
            if (isAcknowledged(receipt)) return
          }
          undelivered(record.id, message.dedupeKey, "watchdog", attempts)
        }),
      )
    }
    await Promise.all(started)
  }

  async function close(approvalId: string, outcome: ReachCloseOutcome): Promise<void> {
    if (closed.has(approvalId)) return
    closed.add(approvalId)
    const dedupeKey = approvalDedupeKey(approvalId)
    const ack = acknowledged(approvalId, dedupeKey)
    const adapter = ack ? opts.route.find(a => a.id === ack.adapterId) : undefined
    if (!adapter?.close) return
    try {
      await adapter.close(dedupeKey, outcome)
    } catch (err) {
      log(`reach: close failed for ${approvalId} on ${adapter.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function represent(approvalId: string, representation: ApprovalRepresentation): Promise<"sent" | "skipped" | "undelivered"> {
    let result: "sent" | "skipped" | "undelivered" = "skipped"
    return exclusive(approvalId, async () => {
      const record = opts.engine.get(approvalId)
      if (!record || record.status !== "pending" || record.reach === false) return
      const message = buildApprovalReachMessage(record, representation)
      if (acknowledged(approvalId, message.dedupeKey, representation.ordinal)) {
        // Already handed over (a restart in between): never announced twice.
        result = "sent"
        return
      }
      // One live presentation per subject: retire the previous one first.
      const previous = acknowledged(approvalId, message.dedupeKey)
      const prevAdapter = previous ? opts.route.find(a => a.id === previous.adapterId) : undefined
      if (prevAdapter?.close) {
        try {
          await prevAdapter.close(message.dedupeKey, "superseded", previous?.ordinal ?? 1)
        } catch (err) {
          log(`reach: close (superseded) failed for ${approvalId} on ${prevAdapter.id}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const attempts: Attempt[] = []
      for (const adapter of opts.route) {
        const receipt = await attempt(approvalId, adapter, message, "route")
        attempts.push(summarize(receipt))
        if (isAcknowledged(receipt)) {
          result = "sent"
          return
        }
      }
      undelivered(approvalId, message.dedupeKey, "route", attempts)
      result = "undelivered"
    }).then(() => result)
  }

  const routedPermissions = new Set<string>()

  async function routePermission(permissionId: string): Promise<void> {
    const parked = opts.permissions
    if (!parked || routedPermissions.has(permissionId)) return
    const pending = parked.listPendingPermissions().find(p => p.id === permissionId)
    if (!pending || !pending.toolName || !parked.tools.includes(pending.toolName)) return
    const message = buildPermissionReachMessage(pending)
    if (!message) return
    routedPermissions.add(permissionId)
    const attempts: Attempt[] = []
    for (const adapter of opts.route) {
      const receipt = await sendToAdapter(adapter, message)
      attempts.push(summarize(receipt))
      if (isAcknowledged(receipt)) return
    }
    log(`reach: undelivered permission ${permissionId} (${attempts.map(a => `${a.adapterId}:${a.reason ?? a.status}`).join(", ")})`)
  }

  const report = (err: unknown): void => log(`reach: ${err instanceof Error ? err.message : String(err)}`)

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = opts.events.onAny(ev => {
        if (ev.type === "approval:requested") routeApproval(ev.approvalId).catch(report)
        else if (ev.type === "approval:decided") close(ev.approvalId, ev.decision).catch(report)
        else if (ev.type === "session:permission-request") routePermission(ev.permissionId).catch(report)
        else if (ev.type === "approval:expired") close(ev.approvalId, "expired").catch(report)
        else if (ev.type === "approval:cancelled") close(ev.approvalId, "cancelled").catch(report)
      })
      timer = setInterval(() => {
        sweep().catch(report)
      }, intervalMs)
      timer.unref?.()
    },
    stop() {
      unsubscribe?.()
      unsubscribe = undefined
      if (timer) clearInterval(timer)
      timer = undefined
    },
    route: routeApproval,
    represent,
    routePermission,
    sweep,
  }
}
