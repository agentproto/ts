/**
 * Speaking turns: participants speak one after the other on one shared thread.
 * One engine, two entry points (CONTRACT.md section 7): `runTurns` goes to a
 * stop reason alone, `createConversation` returns a handle the caller drives
 * reply by reply. Knows nothing about sessions or files: the participant and
 * the journal are injected ports.
 */
import { ConversationError } from "./errors.js"
import {
  ConversationRequestSchema,
  type ConversationRequest,
  type ParticipantSpec,
  type ResolvedConversationRequest,
} from "./request.js"
import { PROTOCOL_VERSION, type DropClass, type Exposure, type JournalPort, type JournalTurn } from "./types.js"

// ── Participant port ──

export type ParticipantCost = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly usd?: number
  readonly billing: "metered" | "subscription"
}

export type ParticipantCall = {
  readonly participantId: string
  readonly spec: ParticipantSpec
  /** The slot being filled (1-based position in the thread). */
  readonly seq: number
  /** What to send for this turn: the incoming replies, or the opening. */
  readonly prompt: string
  /** The replies the participant has not seen yet, oldest first. */
  readonly incoming: readonly { readonly from: string; readonly content: string }[]
  /**
   * Instructions, subject and the whole thread so far. A host that runs a
   * stateful session sends it only when `freshSession` is true; a stateless
   * port sends it every time.
   */
  readonly context: string
  /** True on the first call of this run for this participant, and after a resume. */
  readonly freshSession: boolean
  /** True on the one retry of an empty, late or malformed answer. */
  readonly retry: boolean
  /** Set on the call that follows a reply the caller replaced or withdrew. */
  readonly amendment?:
    | { readonly kind: "replaced"; readonly replacement: string }
    | { readonly kind: "withdrawn" }
    /** The call IS a rewrite request: `previous` is the reply to redo, `instruction` the caller's guidance. */
    | { readonly kind: "revision"; readonly instruction: string; readonly previous: string }
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export type ParticipantReply =
  | {
      readonly ok: true
      readonly text: string
      readonly cost?: ParticipantCost
      readonly sessionId?: string
      readonly transcriptPath?: string
    }
  | {
      readonly ok: false
      readonly class: DropClass
      readonly message?: string
      readonly cost?: ParticipantCost
    }

export interface ParticipantPort {
  call(call: ParticipantCall): Promise<ParticipantReply>
}

// ── Floor rule ──

export type FloorContext = {
  readonly thread: readonly ThreadReply[]
  readonly active: readonly string[]
  /** Replies in the thread per participant. */
  readonly spoken: Readonly<Record<string, number>>
  readonly last?: string
}

/** Decides who speaks next under `order: "floor"`; `null` ends the conversation. */
export type FloorRule = (ctx: FloorContext) => string | null | Promise<string | null>

// ── Results ──

export type ThreadReply = {
  readonly seq: number
  readonly participantId: string
  readonly content: string
  readonly source: "participant" | "caller"
}

export const STOP_REASONS = [
  "end-marker",
  "max-spend",
  "max-turns",
  "total-timeout",
  "no-participants",
  "floor-closed",
  "caller-closed",
  "interrupted",
] as const
export type StopReason = (typeof STOP_REASONS)[number]

export type Proposal = {
  readonly kind: "proposal"
  readonly proposalId: string
  readonly speaker: string
  readonly seq: number
  readonly content: string
  readonly cost?: ParticipantCost
  readonly sessionId?: string
}

/** The speaker failed (after its retry) and left; nothing entered the thread. */
export type DroppedOutcome = {
  readonly kind: "dropped"
  readonly participantId: string
  readonly class: DropClass
  readonly message?: string
  readonly stopReason?: StopReason
}

export type ConversationReport = {
  readonly status: "done" | "interrupted"
  readonly stopReason: StopReason
  readonly thread: readonly ThreadReply[]
  readonly cost: {
    readonly byParticipant: Readonly<Record<string, ParticipantCost>>
    readonly total: ParticipantCost
    readonly durationMs: number
  }
  readonly traces: {
    readonly sessionIds: Readonly<Record<string, readonly string[]>>
    readonly transcriptPaths: Readonly<Record<string, readonly string[]>>
    readonly fingerprint: string
    readonly protocolVersion: number
  }
  readonly dropped: readonly { participantId: string; seq: number; class: DropClass; message?: string }[]
  readonly recipients: readonly { id: string; exposure: Exposure }[]
  readonly turnsByParticipant: Readonly<Record<string, number>>
  readonly journal?: string
  readonly resumed: boolean
}

export type ConversationDeps = {
  readonly port: ParticipantPort
  readonly journal: JournalPort
  /** Required for `order: "floor"` in one-go mode; step mode may name the speaker instead. */
  readonly floor?: FloorRule
  readonly signal?: AbortSignal
  readonly now?: () => number
  /** Most `revise` calls on one turn's proposal (default 3). A resume keeps the ones already journalled. */
  readonly maxRevisionsPerTurn?: number
}

export const DEFAULT_MAX_REVISIONS_PER_TURN = 3

export interface Conversation {
  /** The next speaker answers; nothing enters the thread or the journal yet. */
  propose(speaker?: string): Promise<Proposal | DroppedOutcome>
  accept(proposalId: string): Promise<ThreadReply>
  replace(proposalId: string, content: string): Promise<ThreadReply>
  withdraw(proposalId: string): Promise<void>
  /**
   * Ask the same participant (same session) to rewrite the pending proposal following `instruction`.
   * On success the original is journalled `retracted` (reason `revised`) and a new proposal (new
   * `proposalId`, same slot) is pending. On failure the original stays pending, so the caller can
   * accept, replace, withdraw or revise again; the attempt still counts against the bound.
   */
  revise(proposalId: string, instruction: string): Promise<Proposal>
  /** Enter a reply as a held participant. */
  say(participantId: string, content: string): Promise<ThreadReply>
  hold(participantId: string): Promise<void>
  release(participantId: string): Promise<void>
  state(): {
    readonly status: "open" | "stopped" | "interrupted"
    readonly stopReason?: StopReason
    readonly thread: readonly ThreadReply[]
    readonly active: readonly string[]
    readonly held: readonly string[]
    readonly spentUsd: number
    readonly pending?: { readonly proposalId: string; readonly speaker: string }
    readonly turnsByParticipant: Readonly<Record<string, number>>
  }
  close(): Promise<ConversationReport>
}

// ── Helpers ──

const RETRYABLE: ReadonlySet<DropClass> = new Set(["empty", "timeout", "invalid-json", "schema"])
const SYSTEM = "conversation"

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(v)
}

/** 53-bit string hash (cyrb53): a stable fingerprint, not a security primitive. */
function hash(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0")
}

/** What identifies a conversation across a resume. Stop rules are left out: a resume may raise them. */
export function conversationFingerprint(r: ResolvedConversationRequest): string {
  return hash(
    stableStringify({
      participants: r.participants,
      order: r.order,
      subject: r.subject,
      allowExposure: r.allowExposure,
      opening: r.opening,
      protocol: PROTOCOL_VERSION,
    })
  )
}

const emptyCost = (): ParticipantCost => ({ billing: "subscription" })

function addCost(into: ParticipantCost, c: ParticipantCost | undefined): ParticipantCost {
  if (!c) return into
  const metered = into.billing === "metered" || c.billing === "metered"
  const inputTokens = (into.inputTokens ?? 0) + (c.inputTokens ?? 0)
  const outputTokens = (into.outputTokens ?? 0) + (c.outputTokens ?? 0)
  const usd = (into.usd ?? 0) + (c.usd ?? 0)
  return {
    billing: metered ? "metered" : "subscription",
    ...(inputTokens ? { inputTokens } : {}),
    ...(outputTokens ? { outputTokens } : {}),
    ...(usd ? { usd } : {}),
  }
}

const label = (p: ParticipantSpec) => p.label ?? p.id

type Pending = {
  proposalId: string
  speaker: string
  seq: number
  content: string
  cost?: ParticipantCost
  sessionId?: string
  transcriptPath?: string
}

/** Open (or reopen, from its journal) a conversation the caller drives. */
export async function createConversation(request: ConversationRequest, deps: ConversationDeps): Promise<Conversation> {
  const parsed = ConversationRequestSchema.safeParse(request)
  if (!parsed.success) {
    throw new ConversationError(
      "invalid-request",
      parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ")
    )
  }
  const req = parsed.data
  const { journal, port } = deps
  const now = deps.now ?? Date.now
  const specs = new Map(req.participants.map((p) => [p.id, p]))
  const fingerprint = conversationFingerprint(req)

  // ── Privacy: refuse before anything is sent (section 9) ──
  const refused =
    req.subject.sensitivity === "private"
      ? req.participants.filter((p) => !req.allowExposure.includes(p.exposure))
      : []
  if (refused.length > 0 && !req.partial) {
    throw new ConversationError(
      "policy-refused",
      `a private subject may not be sent to: ${refused.map((p) => `${p.id} (${p.exposure})`).join(", ")}`
    )
  }

  // ── State, rebuilt from the journal ──
  const existing = await journal.read()
  const opened = existing[0]
  if (existing.length > 0) {
    if (opened?.meta?.kind !== "open" || opened.meta?.scheduler !== "turns") {
      throw new ConversationError("journal-mismatch", "this journal was not opened by a `turns` conversation")
    }
    if (opened.meta.fingerprint !== fingerprint) {
      throw new ConversationError("journal-mismatch", "this journal was made for other participants, order or subject")
    }
  }
  const resumed = existing.length > 0

  const thread: ThreadReply[] = []
  const dropped: { participantId: string; seq: number; class: DropClass; message?: string }[] = []
  const gone = new Set<string>()
  const held = new Set<string>()
  const costBy = new Map<string, ParticipantCost>()
  const sessions = new Map<string, string[]>()
  const transcripts = new Map<string, string[]>()
  const spokenBefore = (): Record<string, number> => {
    const n: Record<string, number> = {}
    for (const p of req.participants) n[p.id] = 0
    for (const r of thread) n[r.participantId] = (n[r.participantId] ?? 0) + 1
    return n
  }
  const revisionsBySeq = new Map<number, number>()
  const maxRevisions = deps.maxRevisionsPerTurn ?? DEFAULT_MAX_REVISIONS_PER_TURN
  const sequence: readonly string[] = Array.isArray(req.order) ? req.order : req.participants.map((p) => p.id)
  let cursor = 0
  let lastSpeaker: string | undefined
  let elapsedBefore = 0

  const advanceCursor = (participantId: string) => {
    for (let k = 0; k < sequence.length; k++) {
      const i = (cursor + k) % sequence.length
      if (sequence[i] === participantId) {
        cursor = i + 1
        return
      }
    }
  }
  const note = (participantId: string, meta: Readonly<Record<string, unknown>> | undefined) => {
    const cost = meta?.cost as ParticipantCost | undefined
    if (cost) costBy.set(participantId, addCost(costBy.get(participantId) ?? emptyCost(), cost))
    const sid = meta?.sessionId
    if (typeof sid === "string") sessions.set(participantId, [...(sessions.get(participantId) ?? []), sid])
    const tp = meta?.transcriptPath
    if (typeof tp === "string") transcripts.set(participantId, [...(transcripts.get(participantId) ?? []), tp])
  }

  for (const t of existing) {
    const kind = t.meta?.kind
    if (kind === "reply") {
      thread.push({
        seq: thread.length + 1,
        participantId: t.participantId,
        content: t.content,
        source: t.meta?.source === "caller" ? "caller" : "participant",
      })
      lastSpeaker = t.participantId
      advanceCursor(t.participantId)
      note(t.participantId, t.meta)
    } else if (kind === "retracted") {
      note(t.participantId, t.meta)
      if (t.meta?.reason === "revised") {
        const at = Number(t.meta?.seq ?? 0)
        revisionsBySeq.set(at, (revisionsBySeq.get(at) ?? 0) + 1)
      }
    } else if (kind === "revision-failed") {
      note(t.participantId, t.meta)
      const at = Number(t.meta?.seq ?? 0)
      revisionsBySeq.set(at, (revisionsBySeq.get(at) ?? 0) + 1)
    } else if (kind === "drop") {
      dropped.push({
        participantId: t.participantId,
        seq: Number(t.meta?.seq ?? 0),
        class: t.meta?.class as DropClass,
        ...(t.meta?.message ? { message: String(t.meta.message) } : {}),
      })
      gone.add(t.participantId)
      held.delete(t.participantId)
      note(t.participantId, t.meta)
      if (Number(t.meta?.seq ?? 0) > 0) advanceCursor(t.participantId)
    } else if (kind === "hold") held.add(t.participantId)
    else if (kind === "release") held.delete(t.participantId)
    else if (kind === "stop") elapsedBefore += Number(t.meta?.durationMs ?? 0)
  }
  const startedAt = now()

  const append = (participantId: string, content: string, meta: Record<string, unknown>) =>
    journal.append({ participantId, content, meta })

  if (!resumed) {
    await append(SYSTEM, "", { kind: "open", scheduler: "turns", fingerprint, protocolVersion: PROTOCOL_VERSION })
  }
  for (const p of refused) {
    if (gone.has(p.id)) continue
    gone.add(p.id)
    const d = { participantId: p.id, seq: 0, class: "policy" as const, message: `exposure ${p.exposure} is not allowed for a private subject` }
    dropped.push(d)
    await append(p.id, "", { kind: "drop", seq: 0, class: d.class, message: d.message })
  }

  const recipients = req.participants.filter((p) => !refused.includes(p)).map((p) => ({ id: p.id, exposure: p.exposure }))
  const activeIds = () => req.participants.map((p) => p.id).filter((id) => !gone.has(id))

  // Per participant: how much of the thread it has seen, and whether a session already carries its context.
  const seenUpTo = new Map<string, number>()
  const started = new Set<string>()
  const amendments = new Map<string, NonNullable<ParticipantCall["amendment"]>>()
  let pending: Pending | undefined
  let stopReason: StopReason | undefined
  let interrupted = false
  let proposalCount = 0
  let closedReport: ConversationReport | undefined
  let closing: Promise<ConversationReport> | undefined

  const spentUsd = () => {
    let sum = 0
    for (const c of costBy.values()) if (c.billing === "metered") sum += c.usd ?? 0
    return sum
  }
  const elapsed = () => elapsedBefore + (now() - startedAt)

  const evaluate = (): void => {
    if (stopReason) return
    const last = thread[thread.length - 1]
    if (req.stop.endMarker && last && last.content.includes(req.stop.endMarker)) stopReason = "end-marker"
    else if (req.stop.maxSpendUsd !== undefined && spentUsd() >= req.stop.maxSpendUsd) stopReason = "max-spend"
    else if (thread.length >= req.stop.maxTurns) stopReason = "max-turns"
    else if (elapsed() >= req.stop.totalTimeoutMs) stopReason = "total-timeout"
    else if (activeIds().length < req.minParticipants) stopReason = "no-participants"
  }
  evaluate()

  const threadText = () =>
    thread.map((r) => `[${label(specs.get(r.participantId) as ParticipantSpec)}]: ${r.content}`).join("\n\n")

  const contextFor = (spec: ParticipantSpec): string => {
    const parts = [`Instructions:\n${spec.instructions}`]
    if (req.subject.title) parts.push(`Subject: ${req.subject.title}`)
    if (req.subject.context) parts.push(req.subject.context)
    if (spec.context) parts.push(`What you know:\n${spec.context}`)
    const others = req.participants.filter((p) => p.id !== spec.id && !gone.has(p.id)).map(label)
    if (others.length > 0) parts.push(`Other participants: ${others.join(", ")}`)
    if (req.opening) parts.push(`Opening:\n${req.opening}`)
    if (thread.length > 0) parts.push(`Thread so far:\n${threadText()}`)
    return parts.join("\n\n")
  }

  const ensureOpen = () => {
    if (interrupted) throw new ConversationError("interrupted", "the conversation was interrupted")
    if (stopReason) throw new ConversationError("conversation-stopped", `the conversation stopped: ${stopReason}`)
  }

  const nextSpeakerFromOrder = async (): Promise<string | null> => {
    const active = new Set(activeIds())
    if (req.order === "floor") {
      if (!deps.floor) throw new ConversationError("speaker-required", "order `floor` needs a speaker or an injected rule")
      return deps.floor({ thread, active: [...active], spoken: spokenBefore(), ...(lastSpeaker ? { last: lastSpeaker } : {}) })
    }
    for (let k = 0; k < sequence.length; k++) {
      const id = sequence[(cursor + k) % sequence.length] as string
      if (active.has(id)) return id
    }
    return null
  }

  const callOnce = async (
    spec: ParticipantSpec,
    base: Omit<ParticipantCall, "retry" | "timeoutMs" | "signal">,
    retry: boolean
  ): Promise<{ reply: ParticipantReply; totalHit: boolean }> => {
    const remaining = req.stop.totalTimeoutMs - elapsed()
    const totalBinds = remaining <= req.stop.turnTimeoutMs
    const timeoutMs = Math.max(1, Math.min(req.stop.turnTimeoutMs, remaining))
    const ctrl = new AbortController()
    const onAbort = () => ctrl.abort()
    deps.signal?.addEventListener("abort", onAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let onExternalAbort: (() => void) | undefined
    try {
      const call = port.call({ ...base, retry, timeoutMs, signal: ctrl.signal })
      const aborted = new Promise<ParticipantReply>((resolve) => {
        if (!deps.signal) return
        if (deps.signal.aborted) {
          resolve({ ok: false, class: "spawn", message: "aborted" })
          return
        }
        onExternalAbort = () => resolve({ ok: false, class: "spawn", message: "aborted" })
        deps.signal.addEventListener("abort", onExternalAbort, { once: true })
      })
      const limit = new Promise<ParticipantReply>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          ctrl.abort()
          resolve({ ok: false, class: "timeout", message: `no answer within ${timeoutMs} ms` })
        }, timeoutMs)
      })
      const reply = await Promise.race([
        call.catch((err): ParticipantReply => ({
          ok: false,
          class: "spawn",
          message: err instanceof Error ? err.message : String(err),
        })),
        limit,
        aborted,
      ])
      return { reply, totalHit: timedOut && totalBinds }
    } finally {
      if (timer) clearTimeout(timer)
      deps.signal?.removeEventListener("abort", onAbort)
      if (onExternalAbort) deps.signal?.removeEventListener("abort", onExternalAbort)
    }
  }

  const recordDrop = async (
    participantId: string,
    seq: number,
    cls: DropClass,
    message: string | undefined,
    cost: ParticipantCost | undefined
  ): Promise<DroppedOutcome> => {
    gone.add(participantId)
    held.delete(participantId)
    const d = { participantId, seq, class: cls, ...(message ? { message } : {}) }
    dropped.push(d)
    const meta = { kind: "drop", seq, class: cls, ...(message ? { message } : {}), ...(cost ? { cost } : {}) }
    note(participantId, meta)
    await append(participantId, "", meta)
    advanceCursor(participantId)
    evaluate()
    return { kind: "dropped", participantId, class: cls, ...(message ? { message } : {}), ...(stopReason ? { stopReason } : {}) }
  }

  const handle: Conversation = {
    async propose(speaker) {
      ensureOpen()
      if (pending) throw new ConversationError("pending-proposal", `a proposal by ${pending.speaker} is waiting`)
      if (deps.signal?.aborted) {
        interrupted = true
        throw new ConversationError("interrupted", "the conversation was interrupted")
      }
      let who = speaker
      if (who === undefined) {
        const picked = await nextSpeakerFromOrder()
        if (picked === null) {
          stopReason = activeIds().length === 0 ? "no-participants" : "floor-closed"
          throw new ConversationError("conversation-stopped", `the conversation stopped: ${stopReason}`)
        }
        who = picked
      }
      const spec = specs.get(who)
      if (!spec || gone.has(who)) throw new ConversationError("unknown-participant", `${who} is not an active participant`)
      if (held.has(who)) throw new ConversationError("already-held", `${who} is held by the caller: use say`)
      if (elapsed() >= req.stop.totalTimeoutMs) {
        stopReason = "total-timeout"
        throw new ConversationError("conversation-stopped", "the conversation stopped: total-timeout")
      }

      const seq = thread.length + 1
      const seen = seenUpTo.get(who) ?? 0
      const incoming = thread.filter((r) => r.seq > seen && r.participantId !== who).map((r) => ({
        from: label(specs.get(r.participantId) as ParticipantSpec),
        content: r.content,
      }))
      const amendment = amendments.get(who)
      const fresh = !started.has(who)
      let prompt = incoming.map((m) => `[${m.from}]: ${m.content}`).join("\n\n")
      if (thread.length === 0 && req.opening) prompt = req.opening
      if (!prompt) prompt = "It is your turn to speak."
      if (amendment) {
        const note =
          amendment.kind === "replaced"
            ? `Your last reply was replaced by: ${amendment.replacement}`
            : "Your last reply was withdrawn and was not heard. Answer again."
        prompt = `${note}\n\n${prompt}`
      }
      const base = {
        participantId: who,
        spec,
        seq,
        prompt,
        incoming,
        context: contextFor(spec),
        freshSession: fresh,
        ...(amendment ? { amendment } : {}),
      }

      let attempt = await callOnce(spec, base, false)
      let spent: ParticipantCost | undefined = attempt.reply.cost
      if (!attempt.reply.ok && RETRYABLE.has(attempt.reply.class) && !attempt.totalHit && !deps.signal?.aborted) {
        const second = await callOnce(spec, base, true)
        spent = spent ? addCost(spent, second.reply.cost) : second.reply.cost
        attempt = second
      }
      if (deps.signal?.aborted) {
        interrupted = true
        throw new ConversationError("interrupted", "the conversation was interrupted")
      }
      if (attempt.totalHit) {
        stopReason = "total-timeout"
        throw new ConversationError("conversation-stopped", "the conversation stopped: total-timeout")
      }
      seenUpTo.set(who, thread.length)
      amendments.delete(who)
      const reply = attempt.reply
      if (!reply.ok) return recordDrop(who, seq, reply.class, reply.message, spent)
      if (reply.text.trim() === "") return recordDrop(who, seq, "empty", "the participant answered nothing", spent)
      started.add(who)
      pending = {
        proposalId: `proposal-${++proposalCount}`,
        speaker: who,
        seq,
        content: reply.text,
        ...(spent ? { cost: spent } : {}),
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        ...(reply.transcriptPath ? { transcriptPath: reply.transcriptPath } : {}),
      }
      return {
        kind: "proposal",
        proposalId: pending.proposalId,
        speaker: who,
        seq,
        content: reply.text,
        ...(pending.cost ? { cost: pending.cost } : {}),
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
      }
    },

    async accept(proposalId) {
      const p = takePending(proposalId)
      return enter(p.speaker, p.content, "participant", {
        ...(p.cost ? { cost: p.cost } : {}),
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(p.transcriptPath ? { transcriptPath: p.transcriptPath } : {}),
      })
    },

    async replace(proposalId, content) {
      const p = takePending(proposalId)
      await retract(p, "replaced")
      amendments.set(p.speaker, { kind: "replaced", replacement: content })
      return enter(p.speaker, content, "participant", { edited: true })
    },

    async withdraw(proposalId) {
      const p = takePending(proposalId)
      await retract(p, "withdrawn")
      amendments.set(p.speaker, { kind: "withdrawn" })
    },

    async revise(proposalId, instruction) {
      ensureOpen()
      if (!pending || pending.proposalId !== proposalId) {
        throw new ConversationError("no-pending-proposal", `no pending proposal ${proposalId}`)
      }
      const p = pending
      const text = instruction.trim()
      if (text === "") throw new ConversationError("invalid-request", "`instruction` must not be empty")
      const used = revisionsBySeq.get(p.seq) ?? 0
      if (used >= maxRevisions) {
        throw new ConversationError("revision-limit", `${p.speaker} was already asked ${used} time(s) to rewrite turn ${p.seq} (max ${maxRevisions}): accept, replace or withdraw`)
      }
      if (deps.signal?.aborted) {
        interrupted = true
        throw new ConversationError("interrupted", "the conversation was interrupted")
      }
      if (elapsed() >= req.stop.totalTimeoutMs) {
        stopReason = "total-timeout"
        throw new ConversationError("conversation-stopped", "the conversation stopped: total-timeout")
      }
      const spec = specs.get(p.speaker) as ParticipantSpec
      revisionsBySeq.set(p.seq, used + 1)
      const callBase = {
        participantId: p.speaker,
        spec,
        seq: p.seq,
        prompt: `Rewrite your last reply, taking this into account: ${text}`,
        incoming: [],
        context: contextFor(spec),
        freshSession: false,
        amendment: { kind: "revision" as const, instruction: text, previous: p.content },
      }
      let attempt = await callOnce(spec, callBase, false)
      let spent: ParticipantCost | undefined = attempt.reply.cost
      if (!attempt.reply.ok && RETRYABLE.has(attempt.reply.class) && !attempt.totalHit && !deps.signal?.aborted) {
        const second = await callOnce(spec, callBase, true)
        spent = spent ? addCost(spent, second.reply.cost) : second.reply.cost
        attempt = second
      }
      if (deps.signal?.aborted) {
        interrupted = true
        throw new ConversationError("interrupted", "the conversation was interrupted")
      }
      if (attempt.totalHit) {
        stopReason = "total-timeout"
        throw new ConversationError("conversation-stopped", "the conversation stopped: total-timeout")
      }
      const reply = attempt.reply
      if (!reply.ok || reply.text.trim() === "") {
        // The original stays pending. The attempt is journalled (it counts against the bound across a
        // resume) and its cost is counted now.
        const cls = !reply.ok ? reply.class : "empty"
        const msg = !reply.ok ? reply.message : "the participant answered nothing"
        const failMeta = { kind: "revision-failed", seq: p.seq, class: cls, ...(msg ? { message: msg } : {}), ...(spent ? { cost: spent } : {}) }
        note(p.speaker, failMeta)
        await append(p.speaker, "", failMeta)
        const why = `${cls}${msg ? `: ${msg}` : ""}`
        throw new ConversationError("revision-failed", `${p.speaker} could not rewrite its reply (${why}); the original is still pending`)
      }
      // Journal the original only now: a crash before this line leaves the journal as if nothing happened.
      await retract(p, "revised", { instruction: text })
      pending = {
        proposalId: `proposal-${++proposalCount}`,
        speaker: p.speaker,
        seq: p.seq,
        content: reply.text,
        ...(spent ? { cost: spent } : {}),
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        ...(reply.transcriptPath ? { transcriptPath: reply.transcriptPath } : {}),
      }
      return {
        kind: "proposal",
        proposalId: pending.proposalId,
        speaker: p.speaker,
        seq: p.seq,
        content: reply.text,
        ...(pending.cost ? { cost: pending.cost } : {}),
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
      }
    },

    async say(participantId, content) {
      ensureOpen()
      if (!specs.has(participantId) || gone.has(participantId)) {
        throw new ConversationError("unknown-participant", `${participantId} is not an active participant`)
      }
      if (!held.has(participantId)) throw new ConversationError("not-held", `${participantId} is not held by the caller`)
      if (pending) throw new ConversationError("pending-proposal", `a proposal by ${pending.speaker} is waiting`)
      return enter(participantId, content, "caller", {})
    },

    async hold(participantId) {
      ensureOpen()
      if (!specs.has(participantId) || gone.has(participantId)) {
        throw new ConversationError("unknown-participant", `${participantId} is not an active participant`)
      }
      if (held.has(participantId)) throw new ConversationError("already-held", `${participantId} is already held`)
      if (pending?.speaker === participantId) throw new ConversationError("pending-proposal", "settle its proposal first")
      held.add(participantId)
      await append(participantId, "", { kind: "hold" })
    },

    async release(participantId) {
      if (!held.has(participantId)) throw new ConversationError("not-held", `${participantId} is not held by the caller`)
      held.delete(participantId)
      await append(participantId, "", { kind: "release" })
    },

    state() {
      return {
        status: interrupted ? "interrupted" : stopReason ? "stopped" : "open",
        ...(stopReason ? { stopReason } : {}),
        thread: [...thread],
        active: activeIds(),
        held: [...held],
        spentUsd: spentUsd(),
        ...(pending ? { pending: { proposalId: pending.proposalId, speaker: pending.speaker } } : {}),
        turnsByParticipant: spokenBefore(),
      }
    },

    close() {
      closing ??= doClose()
      return closing
    },
  }

  // A rejected close stays cached on purpose: a close that failed midway must not be retried,
  // a retry could write the `stop` turn twice.
  async function doClose(): Promise<ConversationReport> {
    if (pending) await retract(takePending(pending.proposalId), "withdrawn")
    if (interrupted) stopReason = "interrupted"
    else if (!stopReason) stopReason = "caller-closed"
    if (!interrupted) {
      await append(SYSTEM, "", { kind: "stop", stopReason, durationMs: elapsed() - elapsedBefore })
    }
    const byParticipant: Record<string, ParticipantCost> = {}
    let total = emptyCost()
    for (const [id, c] of costBy) {
      byParticipant[id] = c
      total = addCost(total, c)
    }
    closedReport = {
      status: interrupted ? "interrupted" : "done",
      stopReason,
      thread: [...thread],
      cost: { byParticipant, total, durationMs: elapsed() },
      traces: {
        sessionIds: Object.fromEntries(sessions),
        transcriptPaths: Object.fromEntries(transcripts),
        fingerprint,
        protocolVersion: PROTOCOL_VERSION,
      },
      dropped: [...dropped],
      recipients,
      turnsByParticipant: spokenBefore(),
      ...(journal.location ? { journal: journal.location } : {}),
      resumed,
    }
    return closedReport
  }

  function takePending(proposalId: string): Pending {
    if (!pending || pending.proposalId !== proposalId) {
      throw new ConversationError("no-pending-proposal", `no pending proposal ${proposalId}`)
    }
    const p = pending
    pending = undefined
    return p
  }

  async function retract(p: Pending, reason: "replaced" | "withdrawn" | "revised", extra: { instruction?: string } = {}): Promise<void> {
    const meta = { kind: "retracted", seq: p.seq, reason, ...extra, ...(p.cost ? { cost: p.cost } : {}) }
    note(p.speaker, meta)
    await append(p.speaker, p.content, meta)
  }

  async function enter(
    participantId: string,
    content: string,
    source: "participant" | "caller",
    extra: Record<string, unknown>
  ): Promise<ThreadReply> {
    const seq = thread.length + 1
    const meta = { kind: "reply", seq, source, ...extra }
    const reply: ThreadReply = { seq, participantId, content, source }
    thread.push(reply)
    lastSpeaker = participantId
    advanceCursor(participantId)
    note(participantId, meta)
    await append(participantId, content, meta)
    evaluate()
    return reply
  }

  return handle
}

/** Run a conversation to a stop reason alone. */
export async function runTurns(request: ConversationRequest, deps: ConversationDeps): Promise<ConversationReport> {
  const conversation = await createConversation(request, deps)
  for (;;) {
    if (conversation.state().status !== "open") break
    try {
      const out = await conversation.propose()
      if (out.kind === "proposal") await conversation.accept(out.proposalId)
    } catch (err) {
      if (err instanceof ConversationError && (err.code === "conversation-stopped" || err.code === "interrupted")) break
      throw err
    }
  }
  return conversation.close()
}
