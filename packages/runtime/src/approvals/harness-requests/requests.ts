/**
 * The request a held harness permission opens when a rule says `ask`.
 *
 * The prompt a harness parked and the request the engine holds for it are two doors to ONE answer. Whichever
 * is answered first wins; the other finds the prompt gone and closes without effect. The approval is used up
 * only after the answer was really handed to the harness: an approved request whose answer did not arrive
 * (the session ended, the prompt was answered elsewhere, the request lapsed) is written `not_applied` with the
 * reason and can never be consumed. Nothing here is replayed: a request left by a daemon that stopped
 * describes a harness question that no longer exists, so it is closed at start, never answered later.
 *
 * Only a plain "allow once" option is ever sent for an approval, never an "always" one and never an option
 * whose meaning is unclear (`readOption`): an approval is for this call alone.
 */

import { harnessTarget } from "../../permissions/target-id.js"
import { onlyAllowOnce, refusalOption } from "../call-gate/option-effect.js"
import { maskedPreview } from "../masked-preview.js"
import { installedRefusalReminder } from "../refusal-reminder/installed.js"
import { requestHumanApproval, type HumanApprovalEngine, type HumanApprovalRequest } from "../human-approval.js"
import type { GateOpen } from "../call-gate/types.js"
import type { ApprovalCancelOptions } from "../engine.js"
import type { ApprovalRecord, ApprovalRequester } from "../types.js"

/** What the requests need of the approvals engine. */
export interface HarnessRequestsEngine extends HumanApprovalEngine {
  get(id: string): ApprovalRecord | undefined
  list(filter?: { status?: ApprovalRecord["status"] }): ApprovalRecord[]
  cancel(id: string, requester: ApprovalRequester, opts?: ApprovalCancelOptions): Promise<ApprovalRecord>
  recordApplied(id: string, applied: "transmitted" | "not_applied", reason?: string): boolean
}

/** What answering the held prompt came to. `gone` is any answer that did not reach a live prompt. */
export type TransmitResult = { ok: true } | { ok: false; error: string }

export interface HarnessRequestInput {
  sessionId: string
  permissionId: string
  harness: string
  toolName: string
  /** An OpenCode `execute` judged as `webfetch`: the title says it, and that the address is not known (it is inside the program). */
  viaExecute?: boolean
  /** The call as the gate saw it: pinned in the request, so an approval binds this content. */
  payload: unknown
  input?: Record<string, unknown>
  open: GateOpen
  /** The options the harness offered with the prompt. */
  options: ReadonlyArray<{ optionId: string; kind?: string }>
  /** Hands the answer to the held prompt (`resolvePendingPermission`). */
  transmit(answer: { decision: "approve" | "deny"; optionId?: string }): Promise<TransmitResult> | TransmitResult
  /** The prompt is still parked. */
  parked(): boolean
  /** Reads the rules for this prompt again and applies them (the gate's own path). Used when an identical prompt held the request until now. */
  again?(): Promise<void>
  say(line: string): void
}

/** How a request ends, as the daemon writes it. */
export type HarnessRequestEnd = "transmitted" | "answered_elsewhere" | "session_gone" | "expired" | "no_allow_option" | "restart" | "denied"

interface Link {
  permissionId: string
  sessionId: string
  approvalId: string | undefined
  /** `transmitting`: the daemon itself is answering the prompt, so the prompt's own resolution is not "elsewhere". */
  state: "open" | "transmitting" | "done"
}

export interface HarnessRequests {
  /**
   * Opens the request for a held prompt a rule said `ask` about, and says whether one exists for it now. Never throws; the prompt stays
   * held when nothing could be opened. An identical prompt (same session, tool and input) waits for the request of the one before it to
   * close, then reads the rules again and gets its own: one yes is for one call.
   */
  open(input: HarnessRequestInput): boolean
  /** A request is open for this prompt (a prompt waiting behind an identical one has none yet). */
  has(permissionId: string): boolean
  /** The prompt waits behind an identical one: it is not announced meanwhile. */
  waiting(permissionId: string): boolean
  /** Resolves once the prompt has left the queue (its turn came and the rules were read again, or it was answered): at once when it is not queued. */
  whenQueueLeft(permissionId: string): Promise<void>
  /** The engine approvals linked to a held harness permission, for a delegated answer to withdraw. */
  linkedApprovalIds(subject: { kind: string; id: string }): readonly string[]
  /** The permission was resolved by some route. A request the daemon did not answer itself closes. */
  resolved(permissionId: string, how: "answered" | "cancelled"): void
  /** At start: requests left by a daemon that stopped are closed `not_applied`. */
  sweepLeftovers(): Promise<number>
}

export function createHarnessRequests(deps: { engine: HarnessRequestsEngine; log?: (line: string) => void }): HarnessRequests {
  const { engine } = deps
  const log = deps.log ?? ((line: string) => console.warn(line))
  const byPermission = new Map<string, Link>()
  const byApproval = new Map<string, Link>()
  /** Prompts waiting behind an identical one, by the request that identical prompt holds. */
  const queued = new Map<string, HarnessRequestInput[]>()

  const leaving = new Map<string, Array<() => void>>()
  const left = (permissionId: string): void => {
    const waiters = leaving.get(permissionId)
    leaving.delete(permissionId)
    for (const resume of waiters ?? []) resume()
  }
  /** Prompts taken off the queue whose rules are about to be read again, or are being read. */
  const reading = new Set<string>()
  const isWaiting = (permissionId: string): boolean => reading.has(permissionId) || [...queued.values()].some(list => list.some(w => w.permissionId === permissionId))

  /**
   * The request of this link is over. Every prompt that waited behind it leaves the queue, and each one still held reads the rules again,
   * in order, one after the other: the first opens its request, the next ones find it and queue behind it by themselves. Each prompt leaves
   * the queue (`left`) only after its own reading, whatever that reading came to.
   */
  const release = (link: Link, approvalId: string | undefined): void => {
    forget(link)
    if (approvalId === undefined) return
    const waiting = queued.get(approvalId)
    queued.delete(approvalId)
    if (waiting === undefined) return
    for (const next of waiting) reading.add(next.permissionId)
    void (async () => {
      for (const next of waiting) {
        try {
          if (next.parked() && next.again !== undefined) await next.again()
        } catch (err) {
          next.say(`[permission] the request for ${next.toolName} could not be opened (${err instanceof Error ? err.message : String(err)}); the prompt stays held`)
        } finally {
          reading.delete(next.permissionId)
          left(next.permissionId)
        }
      }
    })()
  }

  const forget = (link: Link): void => {
    byPermission.delete(link.permissionId)
    if (link.approvalId !== undefined) byApproval.delete(link.approvalId)
  }
  const close = async (link: Link, reason: HarnessRequestEnd): Promise<void> => {
    const id = link.approvalId
    if (id === undefined) return
    try {
      const now = engine.get(id)
      if (now?.status === "pending") await engine.cancel(id, { operator: true }, { operatorOverride: true, reason })
      else if (now?.status === "approved") engine.recordApplied(id, "not_applied", reason)
    } catch (err) {
      log(`[harness-request] ${id} could not be closed (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  /** The request a prompt opens. It names no `expiresAt`: the engine's own default lifetime applies, as for any request. */
  const inputOf = (i: HarnessRequestInput): HumanApprovalRequest => {
    const target = harnessTarget(i.harness, i.toolName)
    return {
      kind: `tool:${target}`, target, title: i.viaExecute ? `Approve ${i.toolName} (a fetch inside execute: the address is not known)` : `Approve ${i.toolName}`,
      facts: { attested: true, source: { type: "harness", id: i.harness, verified: true }, control: "harness", ...i.open.facts },
      intake: i.open.intake,
      card: { tool: { name: i.toolName }, args: i.input ?? {} },
      preview: { target, args: maskedPreview(i.input ?? {}) },
      payload: i.payload,
    }
  }

  async function run(i: HarnessRequestInput, link: Link, record: ApprovalRecord): Promise<void> {
    const requester: ApprovalRequester = { sessionId: i.sessionId }
    // The request is already open (the caller needs to know it exists); the shared wait takes it from here. It lasts as long as the engine lets any request last:
    // the prompt of the harness waits without a limit, so no shorter clock of ours may take the card away.
    const tap: HumanApprovalEngine = {
      request: () => record,
      wait: (id, ms) => engine.wait(id, ms),
      consume: (id, who, payload) => engine.consume(id, who, payload),
      get: id => engine.get(id),
    }
    const outcome = await requestHumanApproval(tap, inputOf(i), requester, { deadline: Number.POSITIVE_INFINITY })
    if (link.state === "done") return
    if (outcome.outcome !== "decided") {
      i.say(`[permission] the request for ${i.toolName} ended (${outcome.outcome}); the prompt stays held for the owner`)
      return void release(link, link.approvalId)
    }
    const id = outcome.id
    // Only a yes or a no is answered. A request that lapsed or was withdrawn leaves the prompt held for the owner.
    if (outcome.status !== "approved" && outcome.status !== "denied") {
      i.say(`[permission] the request for ${i.toolName} ended (${outcome.status}); the prompt stays held for the owner`)
      return void release(link, link.approvalId)
    }
    // The answer is for the prompt as it was: a lapsed or already-answered one is never answered now.
    const fresh = engine.get(id)
    if (outcome.status === "approved" && (fresh === undefined || (fresh.expiresAt !== undefined && Date.parse(fresh.expiresAt) <= Date.now()))) {
      engine.recordApplied(id, "not_applied", "expired")
      i.say(`[permission] the approval for ${i.toolName} lapsed before it could be sent; the prompt stays held`)
      return void release(link, link.approvalId)
    }
    if (!i.parked()) {
      if (outcome.status === "approved") engine.recordApplied(id, "not_applied", "already_resolved")
      return void release(link, link.approvalId)
    }
    link.state = "transmitting"
    try {
      const approve = outcome.status === "approved"
      if (!approve) {
        const refusal = refusalOption(i.options)
        const sent = await i.transmit({ decision: "deny", ...(refusal ? { optionId: refusal.optionId } : {}) })
        if (!sent.ok) i.say(`[permission] the refusal for ${i.toolName} was not delivered (${sent.error})`)
        else if (i.viaExecute !== true) installedRefusalReminder()?.note({ sessionId: i.sessionId, harness: i.harness, toolCallId: i.permissionId, tool: i.toolName, reason: "the request was declined", cause: "declined-by-person" })
        return
      }
      const allow = onlyAllowOnce(i.options)
      if (allow === undefined) {
        engine.recordApplied(id, "not_applied", "no_allow_option")
        i.say(`[permission] the harness offered no plain "allow once" option for ${i.toolName}; the approval was not sent and the prompt stays held`)
        return
      }
      const sent = await i.transmit({ decision: "approve", optionId: allow.optionId })
      if (!sent.ok) {
        engine.recordApplied(id, "not_applied", sent.error === "session_gone" ? "session_gone" : "already_resolved")
        i.say(`[permission] the approval for ${i.toolName} did not reach the harness (${sent.error})`)
        return
      }
      engine.recordApplied(id, "transmitted")
      try {
        engine.consume(id, requester, i.payload)
      } catch (err) {
        i.say(`[permission] the approval for ${i.toolName} was sent but could not be marked used (${err instanceof Error ? err.message : String(err)})`)
      }
    } finally {
      link.state = "done"
      release(link, id)
    }
  }

  return {
    open(i) {
      if (byPermission.has(i.permissionId)) return true
      let record: ApprovalRecord
      try {
        // Opened here, not inside the wait: the caller learns at once whether a request exists for this prompt.
        record = engine.request({ ...inputOf(i), wake: false }, { sessionId: i.sessionId }) as ApprovalRecord
      } catch (err) {
        i.say(`[permission] no request could be opened for ${i.toolName} (${err instanceof Error ? err.message : String(err)}); the prompt stays held`)
        return false
      }
      if (byApproval.has(record.id)) {
        // An identical prompt holds this very request. One yes is for one call: this prompt waits for that one to close.
        queued.set(record.id, [...(queued.get(record.id) ?? []), i])
        i.say(`[permission] an identical request for ${i.toolName} is already waiting; this prompt gets its own when that one is closed`)
        return false
      }
      const link: Link = { permissionId: i.permissionId, sessionId: i.sessionId, approvalId: record.id, state: "open" }
      byPermission.set(i.permissionId, link)
      byApproval.set(record.id, link)
      void run(i, link, record).catch(err => {
        release(link, record.id)
        i.say(`[permission] the request for ${i.toolName} stopped (${err instanceof Error ? err.message : String(err)}); the prompt stays held`)
      })
      return true
    },
    has: permissionId => byPermission.has(permissionId),
    waiting: isWaiting,
    whenQueueLeft: permissionId => isWaiting(permissionId) ? new Promise<void>(resolve => { leaving.set(permissionId, [...(leaving.get(permissionId) ?? []), resolve]) }) : Promise.resolve(),
    linkedApprovalIds(subject) {
      if (subject.kind !== "harness-permission") return []
      const id = byPermission.get(subject.id)?.approvalId
      return id === undefined ? [] : [id]
    },
    resolved(permissionId, how) {
      for (const [approvalId, waiting] of queued) {
        const rest = waiting.filter(w => w.permissionId !== permissionId)
        if (rest.length === 0) queued.delete(approvalId)
        else queued.set(approvalId, rest)
      }
      left(permissionId)
      const link = byPermission.get(permissionId)
      if (!link || link.state !== "open") return
      link.state = "done"
      // Let a delegated answer that follows write its own, more exact, closing first.
      const timer = setTimeout(() => void close(link, how === "cancelled" ? "session_gone" : "answered_elsewhere").finally(() => release(link, link.approvalId)), 0)
      timer.unref?.()
    },
    async sweepLeftovers() {
      let closed = 0
      for (const r of engine.list()) {
        if (r.target?.startsWith("harness:") !== true || r.control !== "harness" || byApproval.has(r.id)) continue
        if (r.status === "pending") {
          await engine.cancel(r.id, { operator: true }, { operatorOverride: true, reason: "restart" }).then(() => closed++, () => undefined)
        } else if (r.status === "approved" && r.applied === undefined && engine.recordApplied(r.id, "not_applied", "restart")) closed++
      }
      return closed
    },
  }
}
