/**
 * The REACH router: one way to reach the owner for each approval, with
 * receipts and a floor.
 *
 * On `approval:requested` it resolves the approval's delivery
 * (`approval-delivery.ts`, over `approvals.routing`): an `approver: "agent"`
 * approval is never announced over a channel — the ask goes, as a daemon
 * message in the inbox, to the delegate sessions the host picked, and the
 * receipt is kept under the `delegate` adapter id. A `human` or `any`
 * approval is announced on the delivery's channels, in line order, until one
 * acknowledges (`delivered`, `deferred` or `deduped`); a `line` that named no
 * channel is the session chat surface only, a designed delivery, not a
 * failure; no line at all walks the whole owner route, the pre-routing
 * behaviour. `any` additionally delivers to the delegate sessions. A
 * `deferred` whose `until` is later than the message's `expiresAt` counts as
 * `undelivered(deferred-past-expiry)` and the route goes on, and so does a
 * `deferred` whose `until` is already past (`undelivered(deferred-past-due)`):
 * neither can stand for a real hold. Every attempt is appended to
 * `<id>/reach.json`. When no adapter acknowledges, it emits `reach:undelivered`
 * on the session bus and logs `reach: undelivered <approvalId>`, and an
 * `onUndelivered: "deny"` line then refuses the approval past the floor.
 *
 * Before sending it reads `reach.json`: an acknowledging receipt for the same
 * `dedupeKey` means it was already handed over, so nothing is sent again (a
 * daemon restart does not re-announce).
 *
 * The watchdog (every 30 s): a pending approval older than 60 s with no
 * acknowledging receipt is logged `reach: MISSING <approvalId>` and sent
 * through the floor, the last `telegram` adapter of the delivery's route,
 * else `reach:undelivered` is emitted (and an `onUndelivered: "deny"` line
 * refuses the approval). Once per approval per daemon run, and not at all
 * when `reach.json` already holds a watchdog receipt `undelivered` with a
 * terminal reason (`channel-not-listed`, `not-found`, `not-pending`). An
 * `approver: "agent"` approval is never sent through a channel: it waits for
 * a delegate, then expires.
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
import { whenRulesRead } from "../approvals/call-gate/ruled-permissions.js"
import { installedHarnessRequests } from "../approvals/harness-requests/installed.js"
import { PROTECTED_BROWSER_APPROVAL_KIND, type ApprovalRecord, type ReachReceiptEntry } from "../approvals/types.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { PendingPermission } from "../sessions/types.js"
import { PROTECTED_HUMAN_CHANNEL } from "./protected-approval-channel.js"
import { FULL_ROUTE_DELIVERY, type ResolvedApprovalDelivery } from "./approval-delivery.js"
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
  /** The `approvals.routing` delivery for one record (`approval-delivery.ts`).
   *  Absent: today's pre-routing behaviour — the whole owner route, wait on
   *  an undelivered one. */
  delivery?: (record: ApprovalRecord) => Promise<ResolvedApprovalDelivery>
  /** Deliver an `approver: "agent" | "any"` approval into the delegate
   *  sessions the host picked (a daemon message in each inbox). Absent: no
   *  delegate delivery. Returns the session ids reached. */
  deliverToDelegates?: (record: ApprovalRecord) => Promise<string[]>
  /** The `onUndelivered: "deny"` policy: refuse a pending approval no
   *  channel acknowledged past the delivery floor. Absent: the router never
   *  denies. */
  deny?: (approvalId: string, reason: string) => Promise<unknown>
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

/** Receipts under the `delegate` adapter id are the delegate delivery's own:
 *  they never stand for a channel acknowledgement. */
const DELEGATE_ADAPTER_ID = "delegate"

const isDelegateReceipt = (r: ReachReceiptEntry): boolean => r.adapterId === DELEGATE_ADAPTER_ID

export function createReachRouter(opts: ReachRouterOptions): ReachRouter {
  const log = opts.log ?? (line => console.warn(line))
  const intervalMs = opts.watchdogIntervalMs ?? REACH_WATCHDOG_INTERVAL_MS
  const missingAfterMs = opts.missingAfterMs ?? REACH_MISSING_AFTER_MS

  const inflight = new Map<string, Promise<void>>()
  const missingReported = new Set<string>()
  const closed = new Set<string>()
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  /** The latest acknowledging receipt for the key; with `ordinal`, only for
   *  that presentation (a receipt without one is the first). `keep` selects
   *  which receipts count: the channel contexts exclude the delegate
   *  delivery's own receipts, so a delegate copy never stands for a channel
   *  acknowledgement. */
  function acknowledged(
    approvalId: string,
    dedupeKey: string,
    ordinal?: number,
    keep: (r: ReachReceiptEntry) => boolean = () => true,
  ): ReachReceiptEntry | undefined {
    let receipts: ReachReceiptEntry[] = []
    try {
      receipts = opts.engine.listReachReceipts(approvalId)
    } catch (err) {
      log(`reach: could not read receipts for ${approvalId}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return [...receipts]
      .reverse()
      .find(r => r.dedupeKey === dedupeKey && isAcknowledged(r) && keep(r) && (ordinal === undefined || (r.ordinal ?? 1) === ordinal))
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

  /** A personal request whose route has no channel the owner can be recognised on: nothing can announce it.
   *  Say so (`reach:undelivered`, with the reason); the request stays open and visible. */
  function reportNoOwnerChannel(record: ApprovalRecord, dedupeKey: string): boolean {
    if (!record.personal) return false
    undelivered(record.id, dedupeKey, "route", [{ adapterId: "none", status: "undelivered", reason: "no-owner-channel-in-route" }])
    return true
  }

  function summarize(r: ReachReceipt): Attempt {
    return {
      adapterId: r.adapterId,
      status: r.status,
      ...(r.status === "undelivered" || r.status === "failed" ? { reason: r.reason } : {}),
    }
  }

  const stepOf = (approvalId: string): number | undefined => opts.engine.get(approvalId)?.responderStep?.index
  /** The step each running pass last handled (the one it started on, then the one each loop turn routed). */
  const handledStep = new Map<string, number | undefined>()
  /** Approvals whose request or responder event arrived while another pass held them. */
  const routeAgain = new Set<string>()

  /** One pass at a time per approval: the route and the watchdog never send
   *  the same approval concurrently. */
  function exclusive(approvalId: string, run: () => Promise<void>): Promise<void> {
    const running = inflight.get(approvalId)
    if (running) return running
    handledStep.set(approvalId, stepOf(approvalId))
    const p = (async () => {
      let failure: { error: unknown } | undefined
      let again = false
      try {
        await run()
      } catch (error) {
        failure = { error }
      } finally {
        const handled = handledStep.get(approvalId)
        inflight.delete(approvalId)
        handledStep.delete(approvalId)
        // An event that arrived meanwhile only matters if the request moved to another responder since the last step the pass handled.
        again = routeAgain.delete(approvalId) && stepOf(approvalId) !== handled && opts.engine.get(approvalId)?.status === "pending"
      }
      // The caller's promise ends with the follow-up pass: `route()` never hands back before the next responder is announced.
      if (again) await routeApproval(approvalId).catch(err => log(`reach: ${err instanceof Error ? err.message : String(err)}`))
      if (failure) throw failure.error
    })()
    inflight.set(approvalId, p)
    return p
  }

  /** The delivery for one record. A resolver failure falls back to the
   *  pre-routing behaviour: never widen, never deny on the router's own
   *  error. */
  async function resolveDelivery(record: ApprovalRecord): Promise<ResolvedApprovalDelivery> {
    let delivery = FULL_ROUTE_DELIVERY
    try {
      if (opts.delivery) delivery = await opts.delivery(record)
    } catch (err) {
      log(`reach: could not resolve the delivery for ${record.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
    // A personal request is announced only where the owner can be recognised: its own channels (the engine opened
    // it on the owner's channels only), matched to the adapters of the route by kind. With none, nothing is announced.
    if (record.personal) {
      return { ...delivery, approver: "human", channels: opts.route.filter(adapter => record.channels.includes(adapter.kind)).map(adapter => adapter.id) }
    }
    if (record.kind !== PROTECTED_BROWSER_APPROVAL_KIND) return delivery
    if (record.approver === "agent") return { ...delivery, approver: "agent" }
    return { ...delivery, approver: "human", channels: opts.route
      .filter(adapter => adapter.kind === PROTECTED_HUMAN_CHANNEL).map(adapter => adapter.id) }
  }

  /** The route one delivery walks: the line's channels in line order, or the
   *  whole owner route when no line fixed any. A channel id no adapter
   *  carries is dropped here (the loader already warns and drops it at
   *  load). */
  function routeFor(delivery: ResolvedApprovalDelivery): ReachAdapter[] {
    if (delivery.channels === undefined) return [...opts.route]
    return delivery.channels
      .map(id => opts.route.find(a => a.id === id))
      .filter((a): a is ReachAdapter => a !== undefined)
  }

  /** A delegate delivery already happened for this key. */
  function delegateDelivered(approvalId: string, dedupeKey: string): boolean {
    return acknowledged(approvalId, dedupeKey, undefined, isDelegateReceipt) !== undefined
  }

  /** Deliver to the delegate sessions the host picked, and keep one receipt
   *  for the attempt under the `delegate` adapter id. A message no delegate
   *  received is `undelivered(no-delegate)` — never a channel fallback. */
  async function deliverToDelegates(record: ApprovalRecord, dedupeKey: string, trigger: ReachReceiptEntry["trigger"]): Promise<void> {
    // One delivery per step: the next responder is announced, the previous one is not asked again.
    if (record.responderStep) dedupeKey = `${dedupeKey}#${record.responderStep.index}`
    if (delegateDelivered(record.id, dedupeKey)) return
    let reached: string[] = []
    if (opts.deliverToDelegates) {
      try {
        reached = await opts.deliverToDelegates(record)
      } catch (err) {
        log(`reach: delegate delivery failed for ${record.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      log(`reach: no delegate delivery for ${record.id}`)
    }
    const entry: ReachReceiptEntry = {
      dedupeKey,
      adapterId: DELEGATE_ADAPTER_ID,
      kind: DELEGATE_ADAPTER_ID,
      status: reached.length > 0 ? "delivered" : "undelivered",
      ...(reached.length === 0 ? { reason: "no-delegate" } : {}),
      at: new Date().toISOString(),
      trigger,
    }
    try {
      opts.engine.appendReachReceipt(record.id, entry)
    } catch (err) {
      log(`reach: could not write a receipt for ${record.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (reached.length === 0) log(`reach: no delegate session received ${record.id}`)
  }

  /** The `onUndelivered: "deny"` policy. */
  async function deny(approvalId: string): Promise<void> {
    if (!opts.deny) return
    try {
      await opts.deny(approvalId, "no channel acknowledged past the delivery floor")
    } catch (err) {
      log(`reach: deny failed for ${approvalId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** One pass at a time, but a step that changed while it ran is never lost: when the pass ends, the
   *  record is read again and a new pass starts if the request moved to another responder. */
  function routeApproval(approvalId: string): Promise<void> {
    const running = inflight.get(approvalId)
    if (running) {
      // Whatever pass holds the approval (route, watchdog or re-presentation), another route pass follows it:
      // the flag is drained in the same tick the pass releases the approval, so no event falls in a gap.
      routeAgain.add(approvalId)
      return running
    }
    return exclusive(approvalId, async () => {
      for (;;) {
        const step = opts.engine.get(approvalId)?.responderStep?.index
        await routeApprovalOnce(approvalId)
        // The step this turn handled: the `finally` compares to it, so a step the loop routes itself is not routed twice.
        handledStep.set(approvalId, step)
        const after = opts.engine.get(approvalId)
        if (!after || after.status !== "pending" || after.responderStep?.index === step) return
      }
    })
  }

  async function routeApprovalOnce(approvalId: string): Promise<void> {
    const record = opts.engine.get(approvalId)
    if (!record || record.status !== "pending" || record.reach === false) return
    const delivery = await resolveDelivery(record)
    const message = buildApprovalReachMessage(record)
    if (delivery.approver === "agent") {
      // The delegates it may reach are the only delivery: never a channel send.
      await deliverToDelegates(record, message.dedupeKey, "route")
      return
    }
    if (record.pendingResponders?.some(member => member !== "owner")) {
      // A group step: the member operators are asked through their sessions, the owner through the channels.
      await deliverToDelegates(record, message.dedupeKey, "route")
      if (!record.pendingResponders.includes("owner")) return
    }
    if (delivery.approver === "any") {
      // Both deliveries go out; the engine's synchronous transition makes
      // the first decision win.
      await deliverToDelegates(record, message.dedupeKey, "route")
    }
    if (acknowledged(approvalId, message.dedupeKey, 1, r => !isDelegateReceipt(r))) return
    const route = routeFor(delivery)
    if (record.kind !== PROTECTED_BROWSER_APPROVAL_KIND && delivery.channels !== undefined && route.length === 0) {
      reportNoOwnerChannel(record, message.dedupeKey)
      return
    }
    const attempts: Attempt[] = []
    for (const adapter of route) {
      const receipt = await attempt(approvalId, adapter, message, "route")
      attempts.push(summarize(receipt))
      if (isAcknowledged(receipt)) return
    }
    undelivered(approvalId, message.dedupeKey, "route", attempts)
  }

  async function sweep(): Promise<void> {
    const started: Promise<void>[] = []
    const nowMs = Date.now()
    for (const record of opts.engine.list({ status: "pending" })) {
      if (record.reach === false || missingReported.has(record.id) || inflight.has(record.id)) continue
      if (nowMs - Date.parse(record.requestedAt) <= missingAfterMs) continue
      const delivery = await resolveDelivery(record)
      // A delegate copy the delegate sessions received counts: the delivery
      // happened, the humans it still owes are the channels' concern below.
      if (delivery.approver === "agent") {
        if (delegateDelivered(record.id, approvalDedupeKey(record.id))) continue
        // Never a channel send: it waits for a delegate, then expires.
        continue
      }
      if (acknowledged(record.id, approvalDedupeKey(record.id), 1, r => !isDelegateReceipt(r))) continue
      if (reportedByWatchdog(record.id)) continue
      missingReported.add(record.id)
      log(`reach: MISSING ${record.id}`)
      started.push(
        exclusive(record.id, async () => {
          const current = opts.engine.get(record.id)
          if (!current || current.status !== "pending") return
          const message = buildApprovalReachMessage(current)
          const attempts: Attempt[] = []
          const route = routeFor(delivery)
          if (record.kind !== PROTECTED_BROWSER_APPROVAL_KIND && delivery.channels !== undefined && route.length === 0) return
          const floor = [...route].reverse().find(a => a.kind === "telegram")
          if (floor) {
            const receipt = await attempt(record.id, floor, message, "watchdog")
            attempts.push(summarize(receipt))
            if (isAcknowledged(receipt)) return
          }
          undelivered(record.id, message.dedupeKey, "watchdog", attempts)
          if (delivery.onUndelivered === "deny") {
            // `any` means either may answer: a delegate session that already
            // received the ask is not an unacknowledged delivery, so the deny
            // waits for the first decision (or the expiry).
            if (delivery.approver === "any" && delegateDelivered(record.id, message.dedupeKey)) return
            // The delivery was computed before the send: a request that moved to another responder meanwhile is not refused.
            const now = opts.engine.get(record.id)
            if (!now || now.status !== "pending" || now.responderStep?.index !== current.responderStep?.index) return
            await deny(record.id)
          }
        }),
      )
    }
    await Promise.all(started)
  }

  async function close(approvalId: string, outcome: ReachCloseOutcome): Promise<void> {
    if (closed.has(approvalId)) return
    closed.add(approvalId)
    const dedupeKey = approvalDedupeKey(approvalId)
    const ack = acknowledged(approvalId, dedupeKey, undefined, r => !isDelegateReceipt(r))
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
      const delivery = await resolveDelivery(record)
      if (delivery.approver === "agent") {
        // A reminder is a re-announcement; an agent approver is never announced over a channel.
        return
      }
      const message = buildApprovalReachMessage(record, representation)
      if (acknowledged(approvalId, message.dedupeKey, representation.ordinal, r => !isDelegateReceipt(r))) {
        // Already handed over (a restart in between): never announced twice.
        result = "sent"
        return
      }
      // One live presentation per subject: retire the previous one first.
      const previous = acknowledged(approvalId, message.dedupeKey, undefined, r => !isDelegateReceipt(r))
      const prevAdapter = previous ? opts.route.find(a => a.id === previous.adapterId) : undefined
      if (prevAdapter?.close) {
        try {
          await prevAdapter.close(message.dedupeKey, "superseded", previous?.ordinal ?? 1)
        } catch (err) {
          log(`reach: close (superseded) failed for ${approvalId} on ${prevAdapter.id}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const route = routeFor(delivery)
      if (record.kind !== PROTECTED_BROWSER_APPROVAL_KIND && delivery.channels !== undefined && route.length === 0) {
        if (reportNoOwnerChannel(record, message.dedupeKey)) result = "undelivered"
        return
      }
      const attempts: Attempt[] = []
      for (const adapter of route) {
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
    const first = parked.listPendingPermissions().find(p => p.id === permissionId)
    if (!first || !first.toolName || !parked.tools.includes(first.toolName)) return
    // The event leaves before the rules are read. A prompt a rule asks about has its own request, which announces itself: wait for the reading
    // (the prompt is marked `checking` from the start), then announce the prompt only if no request exists for it.
    // A prompt that waits behind an identical one is not announced meanwhile: when its turn comes it either has its own request (which
    // announces itself) or none, and then it is announced as it always was. Never zero, never two.
    for (;;) {
      await whenRulesRead(permissionId)
      const requests = installedHarnessRequests()
      if (requests === undefined || !requests.waiting(permissionId)) break
      await requests.whenQueueLeft(permissionId)
    }
    const pending = parked.listPendingPermissions().find(p => p.id === permissionId)
    if (!pending || installedHarnessRequests()?.has(permissionId)) return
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
        if (ev.type === "approval:requested" || ev.type === "approval:responder") routeApproval(ev.approvalId).catch(report)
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
