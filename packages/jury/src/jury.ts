import { parseBallot, parseChair, parseDebate, type Parsed } from "./ballots.js"
import { resolveConsensus, resolveVote, spread, mean, median } from "./agreement.js"
import { subjectText } from "./citations.js"
import {
  blindInstructions,
  chairInstructions,
  ownHistory,
  retryInstructions,
  revealInstructions,
  type RevealCriterion,
} from "./instructions.js"
import { createMemoryJournal } from "./journal.js"
import { runRounds, type RoundDrop, type RoundOutput, type RoundRecord } from "./rounds.js"
import type {
  Change,
  FinalEntry,
  Influence,
  JurorCostSummary,
  JuryReport,
  JuryStatus,
  Position,
} from "./report.js"
import {
  JuryRequestSchema,
  PROTOCOL_VERSION,
  type Ballot,
  type Criterion,
  type DebateResponse,
  type DropClass,
  type JournalPort,
  type JournalTurn,
  type JurorCost,
  type JurorPhase,
  type JurorPort,
  type JurorReply,
  type JurorSpec,
  type JuryRequest,
  type QuoteCheck,
} from "./types.js"
import { anonymousLabel, fingerprint, hashString, seededRandom, shuffled } from "./util.js"

export class JuryRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "JuryRequestError"
  }
}

export type RunJuryOptions = {
  readonly juror: JurorPort
  /** Where turns are written. Defaults to an in-memory journal. */
  readonly journal?: JournalPort
  /** Continue from a journal left by an interrupted run. */
  readonly resume?: boolean
  readonly signal?: AbortSignal
  /** Seed for the anonymous labels and the per-reader shuffles. */
  readonly seed?: number
  readonly now?: () => number
}

type Cell = { score: number; reason: string; check: QuoteCheck }
type View = Map<string, Map<string, Cell>>

const parseJson = <T>(s: string): T => JSON.parse(s) as T

function sumCost(a: JurorCost | undefined, b: JurorCost | undefined): JurorCost | undefined {
  if (!a) return b
  if (!b) return a
  const add = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0))
  const inputTokens = add(a.inputTokens, b.inputTokens)
  const outputTokens = add(a.outputTokens, b.outputTokens)
  const usd = add(a.usd, b.usd)
  return {
    billing: a.billing === "metered" || b.billing === "metered" ? "metered" : "subscription",
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(usd !== undefined ? { usd } : {}),
  }
}

/** Runs one jury. Pure: every answer comes from the injected ports. */
export async function runJury(request: JuryRequest, opts: RunJuryOptions): Promise<JuryReport> {
  const parsed = JuryRequestSchema.safeParse(request)
  if (!parsed.success) {
    throw new JuryRequestError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
  }
  const req = parsed.data
  if (!req.jurors) {
    throw new JuryRequestError(`jury "${req.jury}" must be resolved to \`jurors\` by the host before calling the core`)
  }
  const { protocol, criteria } = req
  const now = opts.now ?? Date.now
  const startedAt = now()
  const journal = opts.journal ?? createMemoryJournal()
  const haystack = subjectText(req.subject.parts)
  const gridFp = fingerprint(criteria)
  const runFp = fingerprint({
    subject: req.subject,
    criteria,
    jurors: req.jurors,
    facts: req.facts ?? null,
    exclude: req.exclude ?? null,
  })
  const seed = opts.seed ?? hashString(runFp)
  const kind = protocol.kind
  const critById = new Map(criteria.map((c) => [c.id, c]))

  // ── journal header, resume check ──
  const existing = await journal.read()
  if (existing.length > 0) {
    if (!opts.resume) throw new JuryRequestError("the journal is not empty: pass `resume` to continue it")
    const head = existing.find((t) => t.meta?.kind === "start")
    if (!head || head.meta?.fingerprint !== runFp) {
      throw new JuryRequestError("the journal belongs to a different subject, criteria or jury")
    }
  } else {
    await journal.append({
      participantId: "jury",
      content: "",
      meta: { kind: "start", fingerprint: runFp, protocolVersion: PROTOCOL_VERSION },
    })
  }

  // ── abort plumbing ──
  const master = new AbortController()
  const onExternal = () => master.abort()
  if (opts.signal?.aborted) master.abort()
  opts.signal?.addEventListener("abort", onExternal)
  const total = protocol.totalTimeoutMs ? setTimeout(() => master.abort(), protocol.totalTimeoutMs) : undefined

  try {
    return await execute()
  } finally {
    opts.signal?.removeEventListener("abort", onExternal)
    if (total) clearTimeout(total)
  }

  async function execute(): Promise<JuryReport> {
    // ── policy: exclusions and exposure, before anything is sent ──
    const dropped: { jurorId: string; round: number; class: DropClass; message: string }[] = []
    const cleared: JurorSpec[] = []
    const excluded = new Set(req.exclude ?? [])
    for (const j of req.jurors as JurorSpec[]) {
      if ((j.model && excluded.has(j.model)) || (j.family && excluded.has(j.family)) || excluded.has(j.id)) {
        dropped.push({ jurorId: j.id, round: 0, class: "policy", message: "excluded from this jury" })
      } else if (req.subject.sensitivity === "private" && !protocol.allowExposure.includes(j.exposure)) {
        dropped.push({
          jurorId: j.id,
          round: 0,
          class: "policy",
          message: `a private subject may not be sent to a ${j.exposure} juror`,
        })
      } else cleared.push(j)
    }
    const chair = kind === "chair" ? cleared.find((j) => j.role === "chair") : undefined
    if (kind === "chair") {
      const chairs = (req.jurors as JurorSpec[]).filter((j) => j.role === "chair")
      if (chairs.length !== 1) throw new JuryRequestError("the chair protocol needs exactly one juror with role `chair`")
    }
    const panel = cleared.filter((j) => j !== chair && (kind === "chair" ? j.role !== "chair" : true))
    const specOf = new Map(panel.map((j) => [j.id, j]))
    const labelOrder = shuffled(panel.map((j) => j.id), seededRandom(seed))
    const labelOf = new Map(
      labelOrder.map((id, i) => [id, protocol.anonymize ? anonymousLabel(i) : id] as const)
    )
    const jurorByLabel = new Map([...labelOf].map(([id, label]) => [label.toUpperCase(), id] as const))

    const records: RoundRecord[] = []
    const sessions = new Map<string, { sessionIds: string[]; transcriptPaths: string[] }>()
    const called = new Set<string>()
    let stopReason: "cost-cap" | "no-movement" | undefined
    let interrupted = false
    let sentTo = new Set<string>()

    const trace = (id: string, meta?: Readonly<Record<string, unknown>>) => {
      const s = sessions.get(id) ?? { sessionIds: [], transcriptPaths: [] }
      if (typeof meta?.sessionId === "string" && !s.sessionIds.includes(meta.sessionId)) s.sessionIds.push(meta.sessionId)
      if (typeof meta?.transcriptPath === "string" && !s.transcriptPaths.includes(meta.transcriptPath)) {
        s.transcriptPaths.push(meta.transcriptPath)
      }
      sessions.set(id, s)
    }

    const spentUsd = () =>
      records.reduce(
        (sum, r) =>
          sum +
          [...r.turns.map((t) => t.meta), ...r.dropped.map((d) => d.meta)].reduce(
            (s, m) => s + ((m?.cost as JurorCost | undefined)?.usd ?? 0),
            0
          ),
        0
      )
    const overCap = () => protocol.maxCostUsd !== undefined && spentUsd() >= protocol.maxCostUsd

    // ── one juror, one turn: call, read, one retry ──
    async function invoke(call: Parameters<JurorPort["call"]>[0]): Promise<JurorReply> {
      const ac = new AbortController()
      const forward = () => ac.abort()
      master.signal.addEventListener("abort", forward)
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const guards: Promise<JurorReply>[] = [
        new Promise((res) => {
          onAbort = () => res({ ok: false, class: "spawn", message: "aborted" })
          master.signal.addEventListener("abort", onAbort)
        }),
      ]
      if (protocol.roundTimeoutMs) {
        guards.push(
          new Promise((res) => {
            timer = setTimeout(() => {
              ac.abort()
              res({ ok: false, class: "timeout", message: `no answer within ${protocol.roundTimeoutMs} ms` })
            }, protocol.roundTimeoutMs)
          })
        )
      }
      try {
        const answer = opts.juror
          .call({ ...call, ...(protocol.roundTimeoutMs ? { timeoutMs: protocol.roundTimeoutMs } : {}), signal: ac.signal })
          .catch((e): JurorReply => ({ ok: false, class: "spawn", message: e instanceof Error ? e.message : String(e) }))
        return await Promise.race([answer, ...guards])
      } finally {
        if (timer) clearTimeout(timer)
        master.signal.removeEventListener("abort", forward)
        if (onAbort) master.signal.removeEventListener("abort", onAbort)
      }
    }

    async function turn<T>(
      spec: JurorSpec,
      phase: JurorPhase,
      round: number,
      prompt: string,
      context: string,
      read: (text: string) => Parsed<T>,
      encode: (value: T) => string
    ): Promise<RoundOutput | RoundDrop> {
      sentTo.add(spec.id)
      const freshSession = !called.has(spec.id)
      called.add(spec.id)
      let cost: JurorCost | undefined
      let meta: Record<string, unknown> = {}
      let text = prompt
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await invoke({
          jurorId: spec.id,
          spec,
          round,
          phase,
          prompt: text,
          context,
          freshSession: attempt === 0 ? freshSession : false,
          retry: attempt === 1,
        })
        cost = sumCost(cost, reply.cost)
        if (reply.ok) {
          meta = {
            ...meta,
            ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
            ...(reply.transcriptPath ? { transcriptPath: reply.transcriptPath } : {}),
          }
        }
        const stamped = { ...meta, ...(cost ? { cost } : {}) }
        trace(spec.id, stamped)
        if (!reply.ok) return { dropped: reply.message ?? reply.class, class: reply.class, meta: stamped }
        const out = read(reply.text)
        if (out.ok) return { content: encode(out.value), meta: stamped }
        if (out.class === "unreadable" || out.class === "empty" || attempt === 1) {
          return { dropped: out.errors.join("; "), class: out.class, meta: stamped }
        }
        text = retryInstructions(out.errors)
      }
      return { dropped: "unreachable", class: "schema" }
    }

    const baseContext = blindInstructions(req)

    // ── round 0: blind ──
    const blindRun =
      panel.length < protocol.minJurors
        ? { rounds: [] as RoundRecord[], active: [] as string[], stoppedBy: "no-participants" as const }
        : await runRounds({
            participants: panel.map((j) => j.id),
            firstRound: 0,
            maxRounds: 1,
            journal,
            signal: master.signal,
            meta: { phase: "blind" },
            respond: (ctx) =>
              turn(
                specOf.get(ctx.participantId) as JurorSpec,
                "blind",
                0,
                baseContext,
                baseContext,
                (t) => parseBallot(t, ctx.participantId, criteria, haystack),
                (b) => JSON.stringify(b)
              ),
          })
    records.push(...blindRun.rounds)
    if (blindRun.stoppedBy === "interrupted") interrupted = true
    const blindRecord = blindRun.rounds[0]
    const ballots = new Map<string, Ballot>()
    for (const t of blindRecord?.turns ?? []) ballots.set(t.participantId, parseJson<Ballot>(t.content))
    for (const d of blindRecord?.dropped ?? []) {
      dropped.push({ jurorId: d.participantId, round: 0, class: (d.class ?? "schema") as DropClass, message: d.reason })
    }

    const baseView: View = new Map()
    for (const b of ballots.values()) {
      baseView.set(
        b.jurorId,
        new Map(b.entries.map((e) => [e.criterion, { score: e.score, reason: e.reason, check: e.quoteCheck }]))
      )
    }
    const applyDebate = (view: View, turns: readonly JournalTurn[]): View => {
      const next: View = new Map([...view].map(([k, v]) => [k, new Map(v)]))
      for (const t of turns) {
        for (const r of parseJson<DebateResponse[]>(t.content)) {
          const mine = next.get(r.jurorId)
          const old = mine?.get(r.criterion)
          mine?.set(r.criterion, {
            score: r.score,
            reason: r.argument ?? old?.reason ?? "",
            check: r.quotes.length ? r.quoteCheck : (old?.check ?? "none"),
          })
        }
      }
      return next
    }
    const scoresOf = (view: View, active: readonly string[], cid: string) =>
      active.flatMap((id) => {
        const c = view.get(id)?.get(cid)
        return c ? [c.score] : []
      })
    const debatable = (view: View, active: readonly string[]): string[] => {
      const bar = protocol.escalate === "always" ? protocol.tolerance : Math.max(protocol.escalateThreshold ?? 0, protocol.tolerance)
      return criteria.filter((c) => spread(scoresOf(view, active, c.id)) > bar + 1e-9).map((c) => c.id)
    }

    let active = blindRun.rounds.length ? [...blindRun.active] : []
    const enough = () => active.length >= protocol.minJurors

    // Criteria that would trigger an escalation, judged on the blind ballots.
    const escalationCriteria = enough()
      ? criteria
          .filter((c) => spread(scoresOf(baseView, active, c.id)) > (protocol.escalateThreshold ?? protocol.tolerance) + 1e-9)
          .map((c) => c.id)
      : []

    // ── debate rounds ──
    const debateRecords: RoundRecord[] = []
    let view = baseView
    const rowsFor = (reader: string, ids: readonly string[], v: View, open: readonly string[], round: number): RevealCriterion[] => {
      const order = shuffled(ids, seededRandom(hashString(`${seed}:${reader}:${round}`)))
      return open.map((cid) => ({
        criterion: critById.get(cid) as Criterion,
        rows: order.flatMap((id) => {
          const cell = v.get(id)?.get(cid)
          return cell
            ? [{ label: id === reader ? "You" : (labelOf.get(id) as string), self: id === reader, score: cell.score, reason: cell.reason, check: cell.check }]
            : []
        }),
      }))
    }

    if (kind !== "blind-only" && !interrupted && enough() && protocol.maxRounds > 0 && debatable(view, active).length > 0) {
      const run = await runRounds({
        participants: active,
        firstRound: 1,
        maxRounds: protocol.maxRounds,
        journal,
        signal: master.signal,
        meta: { phase: "debate" },
        // Count each round's cost as soon as it completes, so the cap can stop the debate.
        onRound: (record) => records.push(record),
        respond: async (ctx) => {
          const v = applyDebate(baseView, ctx.history)
          const open = debatable(v, ctx.active)
          const own = ctx.history
            .filter((t) => t.participantId === ctx.participantId)
            .flatMap((t) => parseJson<DebateResponse[]>(t.content).map((r) => `round ${t.meta?.round}: ${r.criterion} ${r.action} ${r.score}${r.argument ? ` — ${r.argument}` : ""}`))
          const context = `${baseContext}\n\n${ownHistory(ballots.get(ctx.participantId), own)}`
          const current = new Map(open.map((cid) => [cid, v.get(ctx.participantId)?.get(cid)?.score as number]))
          return turn(
            specOf.get(ctx.participantId) as JurorSpec,
            "debate",
            ctx.round,
            revealInstructions(ctx.round, rowsFor(ctx.participantId, ctx.active, v, open, ctx.round), protocol.reasonMaxChars),
            context,
            (t) => parseDebate(t, { jurorId: ctx.participantId, criteria, open, current, labels: jurorByLabel, haystack }),
            (r) => JSON.stringify(r)
          )
        },
        stop: ({ turns, history, active: still }) => {
          const v = applyDebate(baseView, history)
          if (still.length < protocol.minJurors) return true
          if (overCap()) {
            stopReason = "cost-cap"
            return true
          }
          if (debatable(v, still).length === 0) return true
          const moved = turns.some((t) => parseJson<DebateResponse[]>(t.content).some((r) => r.action === "revise"))
          if (!moved) {
            stopReason = "no-movement"
            return true
          }
          return false
        },
      })
      debateRecords.push(...run.rounds)
      if (run.stoppedBy === "interrupted") interrupted = true
      active = [...run.active]
      view = applyDebate(baseView, run.rounds.flatMap((r) => r.turns))
      for (const r of run.rounds) {
        for (const d of r.dropped) {
          dropped.push({ jurorId: d.participantId, round: r.round, class: (d.class ?? "schema") as DropClass, message: d.reason })
        }
      }
    }

    // ── chair ──
    const rulings = new Map<string, number>()
    // A chair removed by policy is already in `dropped`: the open criteria stay disagreements.
    if (kind === "chair" && !interrupted && enough()) {
      const open = criteria.filter((c) => !resolveConsensus(scoresOf(view, active, c.id), protocol.tolerance).agreed).map((c) => c.id)
      if (open.length > 0 && chair && !overCap()) {
        const spec = chair
        const round = protocol.maxRounds + 1
        const run = await runRounds({
          participants: [spec.id],
          firstRound: round,
          maxRounds: 1,
          journal,
          signal: master.signal,
          meta: { phase: "chair" },
          respond: () => {
            const prompt = chairInstructions(req, rowsFor(spec.id, active, view, open, round), protocol.reasonMaxChars)
            return turn(
              spec,
              "chair",
              round,
              prompt,
              prompt,
              (t) => parseChair(t, criteria, open),
              (r) => JSON.stringify(r)
            )
          },
        })
        records.push(...run.rounds)
        if (run.stoppedBy === "interrupted") interrupted = true
        for (const r of run.rounds) {
          for (const t of r.turns) for (const x of parseJson<{ criterion: string; score: number }[]>(t.content)) rulings.set(x.criterion, x.score)
          for (const d of r.dropped) {
            dropped.push({ jurorId: d.participantId, round: r.round, class: (d.class ?? "schema") as DropClass, message: d.reason })
          }
        }
      }
    }
    // ── report ──
    const valid = active.length >= protocol.minJurors
    const settled = valid && !interrupted
    const final: FinalEntry[] = criteria.map((c) => {
      const scores = scoresOf(view, active, c.id)
      const range = scores.length ? ([Math.min(...scores), Math.max(...scores)] as const) : null
      const none: FinalEntry = { criterion: c.id, score: null, agreed: false, method: null, range, dissent: [] }
      if (!settled) return none
      const cons = resolveConsensus(scores, protocol.tolerance)
      if (cons.agreed) return { ...none, score: cons.score, agreed: true, method: "consensus" }
      if (kind === "vote") {
        const vote = resolveVote(scores, protocol.tolerance)
        if (vote.agreed && vote.score !== null) {
          return { ...none, score: vote.score, agreed: true, method: "vote", dissent: positionsOutside(c.id, vote.score) }
        }
      }
      if (kind === "chair" && rulings.has(c.id)) {
        const score = rulings.get(c.id) as number
        return { ...none, score, agreed: true, method: "chair", dissent: positionsOutside(c.id, score) }
      }
      return none
    })
    function positionsOutside(cid: string, score: number): Position[] {
      return active.flatMap((id) => {
        const cell = view.get(id)?.get(cid)
        return cell && Math.abs(cell.score - score) > protocol.tolerance + 1e-9
          ? [{ jurorId: id, score: cell.score, reason: cell.reason }]
          : []
      })
    }

    const agreedCount = final.filter((f) => f.agreed).length
    const status: JuryStatus = interrupted
      ? "interrupted"
      : !valid
        ? "incomplete"
        : agreedCount === final.length
          ? "consensus"
          : agreedCount > 0
            ? "partial"
            : "split"

    const disagreements = final
      .filter((f) => !f.agreed && f.range)
      .map((f) => ({
        criterion: f.criterion,
        range: f.range as readonly [number, number],
        positions: active.flatMap((id) => {
          const cell = view.get(id)?.get(f.criterion)
          return cell ? [{ jurorId: id, score: cell.score, reason: cell.reason }] : []
        }),
      }))

    // changes and influence, folded round by round
    const changes: Change[] = []
    const byCriterion: Record<string, Record<string, Record<string, number>>> = {}
    let towardLongest = 0
    let fold: View = baseView
    for (const rec of debateRecords) {
      const before = fold
      const roundActive = [...new Set([...rec.turns.map((t) => t.participantId), ...rec.dropped.map((d) => d.participantId)])]
      for (const t of rec.turns) {
        for (const r of parseJson<DebateResponse[]>(t.content)) {
          const from = before.get(r.jurorId)?.get(r.criterion)?.score
          if (r.action !== "revise" || from === undefined) continue
          const others = roundActive.filter((id) => id !== r.jurorId && before.get(id)?.get(r.criterion))
          let toward: string | null = r.replyTo && others.includes(r.replyTo) ? r.replyTo : null
          if (!toward) {
            const dist = (id: string) => Math.abs((before.get(id)?.get(r.criterion)?.score as number) - r.score)
            const best = others.filter((id) => dist(id) < Math.abs(from - r.score)).sort((a, b) => dist(a) - dist(b))
            const first = best[0]
            toward = first !== undefined && (best.length === 1 || dist(first) < dist(best[1] as string)) ? first : null
          }
          changes.push({
            jurorId: r.jurorId,
            criterion: r.criterion,
            from,
            to: r.score,
            round: rec.round,
            reason: r.argument ?? null,
            unexplained: !r.argument,
            movedToward: toward,
          })
          if (toward) {
            const row = ((byCriterion[r.criterion] ??= {})[r.jurorId] ??= {})
            row[toward] = (row[toward] ?? 0) + 1
            const longest = [...others].sort(
              (a, b) => (before.get(b)?.get(r.criterion)?.reason.length ?? 0) - (before.get(a)?.get(r.criterion)?.reason.length ?? 0)
            )[0]
            if (longest === toward) towardLongest++
          }
        }
      }
      fold = applyDebate(before, rec.turns)
    }
    const influence: Influence = { byCriterion, movesTowardLongestReason: towardLongest, totalMoves: changes.length }

    const reference: Record<string, { mean: number; median: number }> = {}
    for (const c of criteria) {
      const s = [...ballots.values()].flatMap((b) => b.entries.filter((e) => e.criterion === c.id).map((e) => e.score))
      if (s.length) reference[c.id] = { mean: mean(s), median: median(s) }
    }

    const perJuror: Record<string, JurorCostSummary> = {}
    for (const r of records) {
      const metas = [
        ...r.turns.map((t) => [t.participantId, t.meta] as const),
        ...r.dropped.map((d) => [d.participantId, d.meta] as const),
      ]
      for (const [id, m] of metas) {
        const c = m?.cost as JurorCost | undefined
        if (typeof m?.sessionId === "string" || typeof m?.transcriptPath === "string") trace(id, m)
        if (!c) continue
        const old = perJuror[id] ?? { inputTokens: 0, outputTokens: 0, usd: 0, billing: "subscription" as const }
        perJuror[id] = {
          inputTokens: old.inputTokens + (c.inputTokens ?? 0),
          outputTokens: old.outputTokens + (c.outputTokens ?? 0),
          usd: old.usd + (c.usd ?? 0),
          billing: old.billing === "metered" || c.billing === "metered" ? "metered" : "subscription",
        }
      }
    }
    const sums = Object.values(perJuror)

    const blind: Record<string, JuryReport["blind"][string]> = {}
    for (const b of ballots.values()) {
      blind[b.jurorId] = b.entries.map((e) => ({
        criterion: e.criterion,
        score: e.score,
        reason: e.reason,
        quotes: e.quotes,
        quoteCheck: e.quoteCheck,
      }))
    }

    const byId = new Map(cleared.map((j) => [j.id, j]))
    const recipients = [...(chair ? [...panel, chair] : panel)]
      .filter((j) => sentTo.has(j.id) || ballots.has(j.id) || existing.some((t) => t.participantId === j.id))
      .map((j) => ({
        jurorId: j.id,
        exposure: (byId.get(j.id) as JurorSpec).exposure,
        ...(j.harness ? { harness: j.harness } : {}),
        ...(j.model ? { model: j.model } : {}),
      }))

    return {
      status,
      blind,
      debate: debateRecords.map((r) => ({
        round: r.round,
        responses: r.turns.flatMap((t) => parseJson<DebateResponse[]>(t.content)).map((x) => ({ ...x, unexplained: x.action === "revise" && !x.argument })),
      })),
      final,
      changes,
      influence,
      reference,
      disagreements,
      escalation: { triggered: escalationCriteria.length > 0, criteria: escalationCriteria },
      cost: {
        perJuror,
        totalUsd: sums.reduce((a, c) => a + c.usd, 0),
        totalInputTokens: sums.reduce((a, c) => a + c.inputTokens, 0),
        totalOutputTokens: sums.reduce((a, c) => a + c.outputTokens, 0),
        durationMs: now() - startedAt,
      },
      traces: {
        protocolVersion: PROTOCOL_VERSION,
        criteriaFingerprint: gridFp,
        instructionsFingerprint: fingerprint([baseContext.replace(req.subject.title, ""), revealInstructions(1, [], protocol.reasonMaxChars)]),
        sessions: Object.fromEntries(sessions),
      },
      dropped,
      recipients,
      ...(journal.location ? { journal: journal.location } : {}),
      ...(stopReason ? { stopReason } : {}),
    }
  }
}
