/**
 * The follow-up ledger: records, states, transitions and their rules
 * (draft spec `follow-up/v1`). Synchronous and persisted on every mutation, so a record is
 * on disk before the call that created it returns.
 *
 * What it enforces, at the surface and not in a prompt:
 *   - the owner is an agent identity (a label), never a session id;
 *   - an agent can only touch its own follow-ups;
 *   - `answered`, `declined`, `dropped` are not reachable through `close`
 *     (only the host's subject projection closes a wait, and only from a
 *     decision the approvals engine recorded);
 *   - a commitment closes `kept` only with evidence;
 *   - a commitment can be re-dated at most `maxRedates` times, counted over
 *     its LINEAGE, so close-and-reopen (or a new session) does not reset it;
 *   - an unanswered wait has no outcome, ever.
 */

import { randomUUID } from "node:crypto"

import { parseIsoDurationMs } from "./duration.js"
import {
  defaultFollowupsHomeDir,
  readFollowupDocument,
  writeFollowupDocument,
  type LineageCounters,
} from "./store.js"
import {
  DEFAULT_FOLLOWUP_LIMITS,
  DEFAULT_PRINCIPAL,
  FollowupError,
  OWNER_CLOSE_OUTCOMES,
  type AskOption,
  type Evidence,
  type FollowUp,
  type FollowupActor,
  type FollowupDue,
  type FollowupFlag,
  type FollowupHistoryEntry,
  type FollowupKind,
  type FollowupLimits,
  type FollowupOutcome,
  type FollowupState,
  type OwnerCloseOutcome,
  type ReviewReason,
  type WaitRepresentation,
} from "./types.js"

/** A wait the human answered (`answered` / `declined`) whose owner has not yet
 *  been told: the answer reaches the owner IN a notice, like a due. */
function awaitsAnswerNotice(f: FollowUp): boolean {
  return (
    f.state === "closed" &&
    f.kind === "wait" &&
    f.owner !== undefined &&
    (f.outcome === "answered" || f.outcome === "declined") &&
    !f.firedAt
  )
}

/** Canonical form of an agent identity: labels compare case-insensitively
 *  everywhere else in the runtime (`approvals/wake.ts`). `undefined` for an
 *  empty one. */
export function normalizeAgentId(raw: string | undefined | null): string | undefined {
  const v = raw?.trim().toLowerCase()
  return v ? v : undefined
}

export type DateInput = { at: string } | { in: string }

export type DueInput =
  | DateInput
  | { onFollowupClosed: string; noLaterThan: DateInput }

export interface OpenFollowupInput {
  kind: FollowupKind
  title: string
  detail?: string
  dedupeKey?: string
  links?: { rel: string; ref: string }[]
  /** Operator / host only: the owning agent. An agent's own identity is
   *  used, and naming another one is refused. */
  owner?: string
  /** Operator / host only (waits). */
  principal?: string
  origin?: { sessionId?: string; taskId?: string; runId?: string }
  // commitment
  due?: DueInput
  // wait (question subject)
  ask?: { options: AskOption[]; recommended?: string; ifUnanswered: string }
}

export interface CloseFollowupInput {
  outcome: OwnerCloseOutcome
  reason?: string
  evidence?: { kind: string; ref: string }[]
}

export interface RedateInput {
  to: DateInput
  reason: string
}

export interface OpenApprovalWaitInput {
  approvalId: string
  title: string
  approvalKind: string
  requestedAt: string
  expiresAt?: string
  owner?: string
  principal?: string
  originSessionId?: string
}

export interface ListFilter {
  owner?: string
  kind?: FollowupKind
  state?: FollowupState
  principal?: string
  includeClosed?: boolean
}

export interface PrincipalWait {
  followup: FollowUp
  /** Open follow-ups whose due waits on this one closing. */
  blocks: number
}

export type RepresentLedgerResult =
  | { ok: true; wait: FollowUp }
  | { ok: false; reason: "not_found" | "not_open" | "snooze_limit" }

/** A moment the host must act at. */
export interface TimerEvent {
  id: string
  owner?: string
  kind: "due" | "subject-check" | "subject-expired" | "answer"
  /** Epoch ms. */
  at: number
}

export interface FollowupLedgerOptions {
  homeDir?: string
  now?: () => number
  limits?: Partial<FollowupLimits>
  defaultPrincipal?: string
  /** Verify an evidence entry. Absent ⇒ nothing is verified in this version
   *  and every entry is stored `verified: false` (an agent cannot self-attest). */
  verifyEvidence?: (e: { kind: string; ref: string }) => boolean
}

export interface FollowupLedger {
  readonly limits: FollowupLimits
  open(input: OpenFollowupInput, actor: FollowupActor): FollowUp
  get(id: string, actor?: FollowupActor): FollowUp | undefined
  list(filter?: ListFilter): FollowUp[]
  /** Open waits for one human, ordered by the system: expires soonest, then
   *  blocks the most, then oldest. An agent has no say in the order. */
  listWaitsForPrincipal(principal: string): PrincipalWait[]
  close(id: string, input: CloseFollowupInput, actor: FollowupActor): FollowUp
  redate(id: string, input: RedateInput, actor: FollowupActor): FollowUp

  // ── host only: projection of subjects that already exist ───────────────
  openApprovalWait(input: OpenApprovalWaitInput): FollowUp
  findApprovalWait(approvalId: string): FollowUp | undefined
  /** Close a wait because its subject resolved. `answered` / `declined`
   *  only ever come from a decision the approvals engine recorded. */
  closeFromSubject(
    approvalId: string,
    outcome: "answered" | "declined" | "withdrawn",
    reason?: string,
  ): FollowUp | undefined
  /** The subject expired and nobody answered. The wait stays open with no
   *  outcome. */
  markSubjectUnanswered(approvalId: string): FollowUp | undefined
  /** The approval was used: close the host's own act-on-yes commitment
   *  `kept`, with the approval as verified evidence. */
  keepActOnYes(approvalId: string): FollowUp | undefined
  /** Replace the titles this ledger copied from these approvals (their waits and act-on-yes commitments, closed ones too) by a neutral one,
   *  with one write. Returns whether anything changed. */
  neutralizeApprovalTitles(approvalIds: readonly string[]): boolean

  // ── host only: re-presentation (never reachable from an agent surface) ──
  /** Record one more presentation of an open wait. `via: "schedule"` uses a
   *  calendar step, `"snooze"` (the presentation a snooze asked for) does
   *  not. Returns the wait, or `undefined` when it is not open. */
  recordRepresentation(id: string, via: "schedule" | "snooze"): FollowUp | undefined
  /** The human asked to be reminded later. At `maxSnoozes` the wait joins the
   *  review instead and nothing is re-dated. */
  snoozeWait(id: string, until: string, maxSnoozes: number): RepresentLedgerResult
  /** The calendar is over: list the wait in the review. Idempotent. */
  markReview(id: string, reason: ReviewReason): FollowUp | undefined
  /** Their owner was told, in one notice, that nobody answered these waits.
   *  Recorded once per wait, with one shared instant; they join the review. */
  recordReengaged(ids: readonly string[]): void
  /** The human no longer wants to be asked: close `dropped`. The caller
   *  cancels the subject (it is never denied). Only a wait still open. */
  closeDropped(id: string, reason?: string): FollowUp | undefined
  /** Undo `closeDropped` when cancelling the subject failed. */
  reopenDropped(id: string): FollowUp | undefined

  // ── host only: timers ───────────────────────────────────────────────────
  pendingTimerEvents(): TimerEvent[]
  markFired(ids: readonly string[], result: { delivered: boolean; late: boolean; undelivered?: boolean }): void
  /** One more failed attempt; returns the count for that kind of notice
   *  (`silent`: telling the owner nobody answered). */
  recordDeliveryFailure(id: string, error: string, kind?: "due" | "silent"): number
  addFlag(id: string, flag: FollowupFlag): void

  onChange(listener: () => void): () => void
}

const clone = <T>(v: T): T => structuredClone(v)

/** `dedupeKey` of the commitment a yes opens. */
export const actOnYesKey = (approvalId: string): string => `act-on-yes:${approvalId}`

function normTitle(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ")
}

export function createFollowupLedger(opts: FollowupLedgerOptions = {}): FollowupLedger {
  const homeDir = opts.homeDir ?? defaultFollowupsHomeDir()
  const now = opts.now ?? Date.now
  const limits: FollowupLimits = { ...DEFAULT_FOLLOWUP_LIMITS, ...opts.limits }
  const defaultPrincipal = opts.defaultPrincipal ?? DEFAULT_PRINCIPAL

  const doc = readFollowupDocument(homeDir)
  const byId = new Map<string, FollowUp>()
  for (const f of doc.followups) byId.set(f.id, f)
  const lineages: Record<string, LineageCounters> = { ...doc.lineages }
  const listeners = new Set<() => void>()

  const iso = (ms = now()): string => new Date(ms).toISOString()

  const persist = (): void => {
    writeFollowupDocument(homeDir, {
      schemaVersion: doc.schemaVersion,
      savedAt: iso(),
      followups: [...byId.values()],
      lineages,
    })
    for (const l of [...listeners]) {
      try {
        l()
      } catch {
        // a listener never breaks a mutation
      }
    }
  }

  const history = (f: FollowUp, event: FollowupHistoryEntry["event"], by: FollowupHistoryEntry["by"], note?: string): void => {
    f.history.push({ at: iso(), event, by, ...(note ? { note: note.slice(0, limits.reasonMax) } : {}) })
  }

  const actorBy = (a: FollowupActor): FollowupHistoryEntry["by"] =>
    a.kind === "agent" ? "agent" : a.kind === "operator" ? "operator" : "host"

  const requireText = (v: string | undefined, max: number, what: string): string => {
    const t = v?.trim() ?? ""
    if (!t) throw new FollowupError("invalid", `${what} is required`)
    if (t.length > max) throw new FollowupError("invalid", `${what} is over ${max} characters`)
    return t
  }

  const resolveDate = (d: DateInput, what: string): number => {
    let ms: number
    if ("at" in d) {
      ms = Date.parse(d.at)
      if (!Number.isFinite(ms)) throw new FollowupError("invalid", `${what}: "${d.at}" is not an ISO instant`)
    } else {
      const dur = parseIsoDurationMs(d.in)
      if (dur === undefined) throw new FollowupError("invalid", `${what}: "${d.in}" is not an ISO 8601 duration such as PT1H or P3D`)
      ms = now() + dur
    }
    if (ms <= now()) throw new FollowupError("invalid", `${what} must be in the future`)
    return ms
  }

  /** An agent sees and changes only what its identity owns. */
  const visibleTo = (f: FollowUp, actor: FollowupActor): boolean =>
    actor.kind !== "agent" || (f.owner !== undefined && f.owner === actor.id)

  const getFor = (id: string, actor: FollowupActor): FollowUp => {
    const f = byId.get(id)
    // Not found rather than forbidden: one agent cannot probe another's ids.
    if (!f || !visibleTo(f, actor)) throw new FollowupError("followup_not_found", `no follow-up ${id}`)
    return f
  }

  const ownerOpenCount = (owner: string): number => {
    let n = 0
    for (const f of byId.values()) if (f.owner === owner && f.state !== "closed" && f.openedBy !== "host") n++
    return n
  }

  const sanitizeLinks = (links: OpenFollowupInput["links"]): { rel: string; ref: string }[] | undefined => {
    if (!links || links.length === 0) return undefined
    if (links.length > 10) throw new FollowupError("invalid", "at most 10 links")
    return links.map(l => ({
      rel: requireText(l.rel, 64, "link rel"),
      ref: requireText(l.ref, 500, "link ref"),
    }))
  }

  /** Re-resolve everything that waited on `closed` closing. */
  const resolveDependents = (closed: FollowUp): void => {
    for (const f of byId.values()) {
      if (f.state === "closed" || f.dueResolvedAt || !f.due || !("on" in f.due)) continue
      if (f.due.on.id === closed.id) f.dueResolvedAt = iso()
    }
  }

  const closeRecord = (f: FollowUp, outcome: FollowupOutcome, by: FollowupHistoryEntry["by"], reason?: string, evidence?: Evidence[]): void => {
    f.state = "closed"
    f.outcome = outcome
    f.closedAt = iso()
    if (reason) f.closeReason = reason.slice(0, limits.reasonMax)
    if (evidence && evidence.length > 0) f.evidence = evidence
    history(f, "closed", by, `${outcome}${reason ? `: ${reason}` : ""}`)
    resolveDependents(f)
  }

  const open: FollowupLedger["open"] = (input, actor) => {
    if (actor.kind === "agent" && !normalizeAgentId(actor.id)) {
      throw new FollowupError("no_agent_identity", "this session carries no agent identity (operator-assigned label); a follow-up belongs to an agent, never to a session")
    }
    if (actor.kind === "agent" && (input.owner !== undefined || input.principal !== undefined)) {
      throw new FollowupError("forbidden", "an agent opens follow-ups for itself only, and cannot choose the principal")
    }
    const owner = actor.kind === "agent" ? normalizeAgentId(actor.id) : normalizeAgentId(input.owner)
    const title = requireText(input.title, limits.titleMax, "title")
    const detail = input.detail !== undefined ? requireText(input.detail, limits.detailMax, "detail") : undefined

    if (input.dedupeKey) {
      const key = requireText(input.dedupeKey, 200, "dedupeKey")
      for (const f of byId.values()) {
        if (f.dedupeKey === key && f.owner === owner && f.state !== "closed") return clone(f)
      }
    }
    if (owner && actor.kind !== "host" && ownerOpenCount(owner) >= limits.maxOpenPerOwner) {
      throw new FollowupError("open_limit", `at most ${limits.maxOpenPerOwner} open follow-ups per agent: close or release some first`)
    }

    const id = `fu_${randomUUID().replace(/-/g, "").slice(0, 20)}`
    const links = sanitizeLinks(input.links)
    const base = {
      id,
      kind: input.kind,
      ...(owner ? { owner } : {}),
      title,
      ...(detail ? { detail } : {}),
      state: "open" as const,
      lineage: id,
      openedAt: iso(),
      openedBy: actor.kind === "agent" ? ("agent" as const) : actor.kind === "operator" ? ("operator" as const) : ("host" as const),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(links ? { links } : {}),
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey.trim() } : {}),
      history: [] as FollowupHistoryEntry[],
    }

    let record: FollowUp
    if (input.kind === "commitment") {
      let due: FollowupDue
      const d = input.due
      if (!d) {
        due = { at: iso(now() + limits.defaultDueMs) }
      } else if ("onFollowupClosed" in d) {
        const awaited = byId.get(d.onFollowupClosed)
        if (!awaited || !visibleTo(awaited, actor)) {
          throw new FollowupError("unsupported_event", `onFollowupClosed: no follow-up ${d.onFollowupClosed}`)
        }
        due = {
          on: { event: "followup-closed", id: d.onFollowupClosed },
          noLaterThan: iso(resolveDate(d.noLaterThan, "noLaterThan")),
        }
      } else {
        due = { at: iso(resolveDate(d, "due")) }
      }
      // A new commitment by the same owner whose title matches one closed
      // `released` or `superseded` inside the window joins that lineage and
      // inherits its count.
      let lineage = id
      if (owner) {
        const want = normTitle(title)
        const since = now() - limits.lineageWindowMs
        // The most recently closed match wins, whatever the storage order.
        let latest = -1
        for (const f of byId.values()) {
          if (
            f.kind !== "commitment" ||
            f.owner !== owner ||
            f.state !== "closed" ||
            (f.outcome !== "released" && f.outcome !== "superseded") ||
            f.closedAt === undefined ||
            normTitle(f.title) !== want
          ) {
            continue
          }
          const closedMs = Date.parse(f.closedAt)
          if (closedMs >= since && closedMs > latest) {
            lineage = f.lineage
            latest = closedMs
          }
        }
      }
      lineages[lineage] ??= { redates: 0, rerequests: 0 }
      record = {
        ...base,
        lineage,
        due,
        closes: { by: "owner" },
        redates: lineages[lineage]!.redates,
        wakes: { total: 0, idle: 0 },
      }
    } else {
      const ask = input.ask
      if (!ask) throw new FollowupError("invalid", "a wait needs `ask` with its options and what stays true while nobody answers")
      const ifUnanswered = requireText(ask.ifUnanswered, 300, "ask.ifUnanswered")
      if (ask.options.length < 1 || ask.options.length > 8) throw new FollowupError("invalid", "ask.options takes 1 to 8 options")
      const seen = new Set<string>()
      const options = ask.options.map(o => {
        const oid = requireText(o.id, 64, "option id")
        if (seen.has(oid)) throw new FollowupError("invalid", `duplicate option id "${oid}"`)
        // Reserved by the presentation layer to come: not an answer to the subject.
        if (oid === "drop" || oid.startsWith("snooze:")) throw new FollowupError("invalid", `option id "${oid}" is reserved`)
        seen.add(oid)
        return {
          id: oid,
          label: requireText(o.label, 200, "option label"),
          ...(o.consequence ? { consequence: requireText(o.consequence, 300, "option consequence") } : {}),
        }
      })
      if (ask.recommended !== undefined && !seen.has(ask.recommended)) throw new FollowupError("invalid", "ask.recommended is not one of the options")
      record = {
        ...base,
        principal: normalizeAgentId(input.principal) ?? defaultPrincipal,
        subject: { kind: "question", ref: id },
        ask: { options, ...(ask.recommended ? { recommended: ask.recommended } : {}), ifUnanswered },
        rerequests: 0,
      }
    }
    history(record, "opened", actorBy(actor))
    byId.set(id, record)
    persist()
    return clone(record)
  }

  const close: FollowupLedger["close"] = (id, input, actor) => {
    if (actor.kind === "host") throw new FollowupError("forbidden", "the host closes waits through their subject, not through close")
    const f = getFor(id, actor)
    if (f.state === "closed") throw new FollowupError("not_open", `follow-up ${id} is already closed`)
    if (!(OWNER_CLOSE_OUTCOMES as readonly string[]).includes(input.outcome)) {
      throw new FollowupError("forbidden", `outcome "${String(input.outcome)}" cannot be written through this surface`)
    }
    if (f.kind === "commitment") {
      if (input.outcome === "withdrawn") throw new FollowupError("invalid", "a commitment closes kept, released or broken; only a wait is withdrawn")
    } else {
      if (input.outcome !== "withdrawn") throw new FollowupError("invalid", "a wait is withdrawn by its owner; it is answered only by the principal")
      // An expired subject can no longer resolve, so nothing else would ever
      // close its wait: the owner may withdraw it, with a reason.
      if (f.subject && f.subject.kind !== "question" && !f.unanswered) {
        throw new FollowupError("subject_bound", `this wait stands for an ${f.subject.kind}; it closes when that subject resolves (cancel the subject instead)`)
      }
    }
    let evidence: Evidence[] | undefined
    if (input.evidence && input.evidence.length > 0) {
      if (input.evidence.length > 10) throw new FollowupError("invalid", "at most 10 evidence entries")
      evidence = input.evidence.map(e => {
        const entry = { kind: requireText(e.kind, 64, "evidence kind"), ref: requireText(e.ref, 500, "evidence ref") }
        return { ...entry, verified: opts.verifyEvidence ? opts.verifyEvidence(entry) === true : false }
      })
    }
    if (input.outcome === "kept" && !evidence) {
      throw new FollowupError("evidence_required", "closing a commitment kept needs at least one evidence entry (kind and ref)")
    }
    const reason = input.reason?.trim()
    if (input.outcome !== "kept" && !reason) {
      throw new FollowupError("reason_required", `closing ${input.outcome} needs a reason`)
    }
    closeRecord(f, input.outcome, actorBy(actor), reason, evidence)
    persist()
    return clone(f)
  }

  const redate: FollowupLedger["redate"] = (id, input, actor) => {
    if (actor.kind === "host") throw new FollowupError("forbidden", "the host does not re-date commitments")
    const f = getFor(id, actor)
    if (f.kind !== "commitment" || f.state === "closed" || !f.due) {
      throw new FollowupError("not_open", "only an open commitment can be re-dated")
    }
    const reason = requireText(input.reason, limits.reasonMax, "reason")
    const counters = (lineages[f.lineage] ??= { redates: 0, rerequests: 0 })
    if (counters.redates >= limits.maxRedates) {
      throw new FollowupError(
        "redate_limit",
        `this commitment's lineage was already re-dated ${counters.redates} time(s) (limit ${limits.maxRedates}); close it kept or broken`,
      )
    }
    const to = iso(resolveDate(input.to, "new date"))
    f.due = "on" in f.due ? { on: f.due.on, noLaterThan: to } : { at: to }
    delete f.dueResolvedAt
    delete f.firedAt
    delete f.deliveryAttempts
    f.state = "open"
    f.flags = f.flags?.filter(x => x !== "late")
    if (f.flags?.length === 0) delete f.flags
    counters.redates += 1
    f.redates = counters.redates
    history(f, "redated", actorBy(actor), `${reason} (to ${to})`)
    persist()
    return clone(f)
  }

  const get: FollowupLedger["get"] = (id, actor) => {
    const f = byId.get(id)
    if (!f) return undefined
    if (actor && !visibleTo(f, actor)) return undefined
    return clone(f)
  }

  const list: FollowupLedger["list"] = (filter = {}) => {
    const out: FollowUp[] = []
    for (const f of byId.values()) {
      if (!filter.includeClosed && f.state === "closed") continue
      if (filter.owner !== undefined && f.owner !== filter.owner) continue
      if (filter.kind && f.kind !== filter.kind) continue
      if (filter.state && f.state !== filter.state) continue
      if (filter.principal !== undefined && f.principal !== filter.principal) continue
      out.push(clone(f))
    }
    return out.sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id))
  }

  const blockedCount = (id: string): number => {
    let n = 0
    for (const f of byId.values()) {
      if (f.state !== "closed" && f.due && "on" in f.due && f.due.on.id === id) n++
    }
    return n
  }

  const listWaitsForPrincipal: FollowupLedger["listWaitsForPrincipal"] = principal => {
    const rows: PrincipalWait[] = []
    for (const f of byId.values()) {
      if (f.kind !== "wait" || f.state === "closed" || f.principal !== principal) continue
      rows.push({ followup: clone(f), blocks: blockedCount(f.id) })
    }
    const expiry = (f: FollowUp): number => (f.subjectExpiresAt ? Date.parse(f.subjectExpiresAt) : Number.POSITIVE_INFINITY)
    return rows.sort((a, b) => {
      const ea = expiry(a.followup)
      const eb = expiry(b.followup)
      if (ea !== eb) return ea < eb ? -1 : 1
      if (a.blocks !== b.blocks) return b.blocks - a.blocks
      return a.followup.openedAt.localeCompare(b.followup.openedAt) || a.followup.id.localeCompare(b.followup.id)
    })
  }

  // ── projection of subjects ───────────────────────────────────────────────

  const approvalIndex = (approvalId: string): FollowUp | undefined => {
    for (const f of byId.values()) {
      if (f.kind === "wait" && f.subject?.kind === "approval" && f.subject.ref === approvalId) return f
    }
    return undefined
  }

  const openApprovalWait: FollowupLedger["openApprovalWait"] = input => {
    const existing = approvalIndex(input.approvalId)
    if (existing) return clone(existing)
    const id = `fu_${randomUUID().replace(/-/g, "").slice(0, 20)}`
    const owner = normalizeAgentId(input.owner)
    const openedMs = Date.parse(input.requestedAt)
    const record: FollowUp = {
      id,
      kind: "wait",
      ...(owner ? { owner } : {}),
      title: input.title.trim().slice(0, limits.titleMax) || `approval ${input.approvalId}`,
      detail: `Approval ${input.approvalId} (${input.approvalKind.slice(0, 80)}) is waiting for a human decision.`,
      state: "open",
      lineage: id,
      openedAt: Number.isFinite(openedMs) ? iso(openedMs) : iso(),
      openedBy: "host",
      ...(input.originSessionId ? { origin: { sessionId: input.originSessionId } } : {}),
      principal: normalizeAgentId(input.principal) ?? defaultPrincipal,
      subject: { kind: "approval", ref: input.approvalId },
      ...(input.expiresAt ? { subjectExpiresAt: input.expiresAt } : {}),
      rerequests: 0,
      history: [],
    }
    lineages[id] = { redates: 0, rerequests: 0 }
    history(record, "opened", "host", `projected from approval ${input.approvalId}`)
    byId.set(id, record)
    persist()
    return clone(record)
  }

  const closeFromSubject: FollowupLedger["closeFromSubject"] = (approvalId, outcome, reason) => {
    const f = approvalIndex(approvalId)
    if (!f || f.state === "closed") return undefined
    closeRecord(f, outcome, "host", reason, [{ kind: "approval", ref: approvalId, verified: true }])
    persist()
    return clone(f)
  }

  const markSubjectUnanswered: FollowupLedger["markSubjectUnanswered"] = approvalId => {
    const f = approvalIndex(approvalId)
    if (!f || f.state === "closed" || f.unanswered) return f ? clone(f) : undefined
    f.unanswered = { reason: "subject-expired", at: iso() }
    history(f, "subject-unanswered", "host", "the approval expired with nobody answering; this is not an approval")
    persist()
    return clone(f)
  }

  const keepActOnYes: FollowupLedger["keepActOnYes"] = approvalId => {
    const key = actOnYesKey(approvalId)
    for (const f of byId.values()) {
      // `openedBy: host`: an agent may write any dedupeKey on its own records.
      if (f.kind !== "commitment" || f.state === "closed" || f.openedBy !== "host" || f.dedupeKey !== key) continue
      closeRecord(f, "kept", "host", "the approval was used", [{ kind: "approval", ref: approvalId, verified: true }])
      persist()
      return clone(f)
    }
    return undefined
  }

  const neutralizeApprovalTitles: FollowupLedger["neutralizeApprovalTitles"] = approvalIds => {
    const ids = new Set(approvalIds)
    const byActOnYesKey = new Map(approvalIds.map(id => [actOnYesKey(id), id] as const))
    let changed = false
    for (const f of byId.values()) {
      const waitRef = f.kind === "wait" && f.subject?.kind === "approval" && ids.has(f.subject.ref) ? f.subject.ref : undefined
      const yesRef = f.kind === "commitment" && f.openedBy === "host" && f.dedupeKey !== undefined ? byActOnYesKey.get(f.dedupeKey) : undefined
      const title = waitRef !== undefined ? `approval ${waitRef}` : yesRef !== undefined ? `Act on the yes to: approval ${yesRef}`.slice(0, limits.titleMax) : undefined
      if (title === undefined || f.title === title) continue
      f.title = title
      changed = true
    }
    if (changed) persist()
    return changed
  }

  // ── re-presentation ─────────────────────────────────────────────────────

  const openWait = (id: string): FollowUp | undefined => {
    const f = byId.get(id)
    return f && f.kind === "wait" && f.state !== "closed" ? f : undefined
  }

  const rep = (f: FollowUp): WaitRepresentation => (f.represent ??= { ordinal: 1, presentations: [], stepsDone: 0, snoozes: 0 })

  const recordRepresentation: FollowupLedger["recordRepresentation"] = (id, via) => {
    const f = openWait(id)
    if (!f) return undefined
    const r = rep(f)
    r.ordinal += 1
    r.presentations.push({ ordinal: r.ordinal, at: iso() })
    if (via === "schedule") r.stepsDone += 1
    else r.awaitingSince = iso()
    delete r.snoozedUntil
    history(f, "presented", "host", `presentation ${r.ordinal} (${via})`)
    persist()
    return clone(f)
  }

  const REVIEW_NOTES: Record<ReviewReason, string> = {
    "calendar-exhausted": "calendar exhausted: listed in the review, still open",
    "snooze-limit": "snoozes used up: listed in the review, still open",
    reengaged: "its owner was told nobody answered: listed in the review, still open",
    "owner-unreachable": "its owner could not be told nobody answered: listed in the review, still open",
  }

  const markReviewRecord = (f: FollowUp, reason: ReviewReason): void => {
    const r = rep(f)
    if (r.review) return
    r.review = { since: iso(), reason }
    delete r.snoozedUntil
    history(f, "review", "host", REVIEW_NOTES[reason])
  }

  const recordReengaged: FollowupLedger["recordReengaged"] = ids => {
    const at = iso()
    let changed = false
    for (const id of ids) {
      const f = openWait(id)
      if (!f || f.represent?.reengagedAt) continue
      const r = rep(f)
      r.reengagedAt = at
      delete r.ownerAttempts
      history(f, "reengaged", "host", "nobody answered: the owner was told once, no further presentation")
      markReviewRecord(f, "reengaged")
      changed = true
    }
    if (changed) persist()
  }

  const snoozeWait: FollowupLedger["snoozeWait"] = (id, until, maxSnoozes) => {
    const raw = byId.get(id)
    if (!raw || raw.kind !== "wait") return { ok: false, reason: "not_found" }
    const f = openWait(id)
    if (!f) return { ok: false, reason: "not_open" }
    const r = rep(f)
    if (r.snoozes >= maxSnoozes) {
      markReviewRecord(f, "snooze-limit")
      persist()
      return { ok: false, reason: "snooze_limit" }
    }
    r.snoozes += 1
    r.snoozedUntil = until
    delete r.ownerAttempts
    delete r.review
    history(f, "snoozed", "operator", `asked again at ${until} (snooze ${r.snoozes} of ${maxSnoozes})`)
    persist()
    return { ok: true, wait: clone(f) }
  }

  const markReview: FollowupLedger["markReview"] = (id, reason) => {
    const f = openWait(id)
    if (!f) return undefined
    if (reason === "owner-unreachable") delete f.represent?.ownerAttempts
    markReviewRecord(f, reason)
    persist()
    return clone(f)
  }

  const closeDropped: FollowupLedger["closeDropped"] = (id, reason) => {
    const f = openWait(id)
    if (!f) return undefined
    closeRecord(f, "dropped", "operator", reason)
    persist()
    return clone(f)
  }

  const reopenDropped: FollowupLedger["reopenDropped"] = id => {
    const f = byId.get(id)
    if (!f || f.kind !== "wait" || f.state !== "closed" || f.outcome !== "dropped") return undefined
    f.state = "open"
    delete f.outcome
    delete f.closedAt
    delete f.closeReason
    history(f, "review", "host", "drop could not be applied: the wait is open again")
    persist()
    return clone(f)
  }

  // ── timers ──────────────────────────────────────────────────────────────

  const pendingTimerEvents: FollowupLedger["pendingTimerEvents"] = () => {
    const out: TimerEvent[] = []
    for (const f of byId.values()) {
      if (f.firedAt) continue
      const own = f.owner ? { owner: f.owner } : {}
      if (awaitsAnswerNotice(f)) {
        const at = Date.parse(f.closedAt ?? "")
        if (Number.isFinite(at)) out.push({ id: f.id, ...own, kind: "answer", at })
        continue
      }
      if (f.state === "closed") continue
      if (f.kind === "commitment" && f.due && f.state === "open") {
        const at = "at" in f.due ? Date.parse(f.due.at) : Date.parse(f.dueResolvedAt ?? f.due.noLaterThan)
        if (Number.isFinite(at)) out.push({ id: f.id, ...own, kind: "due", at })
      } else if (f.kind === "wait" && f.subject?.kind === "approval") {
        if (f.unanswered) {
          // Snoozed past its expiry: the owner is told at the date the human
          // chose, and can then raise a fresh request.
          const at = Math.max(Date.parse(f.unanswered.at), Date.parse(f.represent?.snoozedUntil ?? f.unanswered.at))
          out.push({ id: f.id, ...own, kind: "subject-expired", at })
        } else if (f.subjectExpiresAt) {
          const at = Date.parse(f.subjectExpiresAt)
          if (Number.isFinite(at)) out.push({ id: f.id, ...own, kind: "subject-check", at })
        }
      }
    }
    return out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  const markFired: FollowupLedger["markFired"] = (ids, result) => {
    let changed = false
    for (const id of ids) {
      const f = byId.get(id)
      if (!f || (f.state === "closed" && !awaitsAnswerNotice(f)) || f.firedAt) continue
      f.firedAt = iso()
      delete f.deliveryAttempts
      if (f.kind === "commitment" && result.delivered) {
        f.wakes = { total: (f.wakes?.total ?? 0) + 1, idle: f.wakes?.idle ?? 0 }
      }
      if (result.late && !(f.flags ?? []).includes("late")) f.flags = [...(f.flags ?? []), "late"]
      if (result.undelivered && !(f.flags ?? []).includes("undelivered")) f.flags = [...(f.flags ?? []), "undelivered"]
      history(f, "due-fired", "host", `${result.late ? "late, " : ""}${result.delivered ? "owner notified" : result.undelivered ? "NOT delivered: no live session of the owner and no launcher (or every attempt failed)" : "no host launcher: recorded only"}`)
      changed = true
    }
    if (changed) persist()
  }

  const recordDeliveryFailure: FollowupLedger["recordDeliveryFailure"] = (id, error, kind = "due") => {
    const f = byId.get(id)
    if (!f) return 0
    const attempts = ((kind === "silent" ? f.represent?.ownerAttempts : f.deliveryAttempts) ?? 0) + 1
    if (kind === "silent") rep(f).ownerAttempts = attempts
    else f.deliveryAttempts = attempts
    history(f, "delivery-failed", "host", error.slice(0, 200))
    persist()
    return attempts
  }

  const addFlag: FollowupLedger["addFlag"] = (id, flag) => {
    const f = byId.get(id)
    if (!f || (f.flags ?? []).includes(flag)) return
    f.flags = [...(f.flags ?? []), flag]
    persist()
  }

  return {
    limits,
    open,
    get,
    list,
    listWaitsForPrincipal,
    close,
    redate,
    openApprovalWait,
    findApprovalWait: approvalId => {
      const f = approvalIndex(approvalId)
      return f ? clone(f) : undefined
    },
    closeFromSubject,
    markSubjectUnanswered,
    keepActOnYes,
    neutralizeApprovalTitles,
    recordRepresentation,
    snoozeWait,
    markReview,
    recordReengaged,
    closeDropped,
    reopenDropped,
    pendingTimerEvents,
    markFired,
    recordDeliveryFailure,
    addFlag,
    onChange: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
