import { checkEvidence } from "./citations.js"
import type { Ballot, BallotEntry, Criterion, DebateResponse, DropClass, QuoteCheck } from "./types.js"

/** Pulls the first JSON object out of free text: a code fence, or balanced braces. */
export function extractJson(text: string): unknown | undefined {
  const candidates: string[] = []
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  for (let m = fence.exec(text); m; m = fence.exec(text)) candidates.push((m[1] ?? "").trim())
  candidates.push(text.trim())
  for (const c of candidates) {
    const direct = tryParse(c)
    if (direct !== undefined) return direct
    const inner = firstBalanced(c)
    if (inner) {
      const parsed = tryParse(inner)
      if (parsed !== undefined) return parsed
    }
  }
  return undefined
}

function tryParse(s: string): unknown | undefined {
  try {
    const v = JSON.parse(s)
    return v && typeof v === "object" ? v : undefined
  } catch {
    return undefined
  }
}

function firstBalanced(s: string): string | undefined {
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0
    let inStr = false
    for (let i = start; i < s.length; i++) {
      const ch = s[i]
      if (inStr) {
        if (ch === "\\") i++
        else if (ch === '"') inStr = false
      } else if (ch === '"') inStr = true
      else if (ch === "{") depth++
      else if (ch === "}" && --depth === 0) {
        const piece = s.slice(start, i + 1)
        if (tryParse(piece) !== undefined) return piece
        break
      }
    }
  }
  return undefined
}

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly class: DropClass; readonly errors: readonly string[] }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")

export function scoreProblem(criterion: Criterion, score: unknown): string | undefined {
  if (typeof score !== "number" || !Number.isFinite(score)) return `${criterion.id}: score must be a number`
  const { min, max, step } = criterion.scale
  if (score < min - 1e-9 || score > max + 1e-9) return `${criterion.id}: score ${score} outside ${min}..${max}`
  const k = (score - min) / step
  if (Math.abs(k - Math.round(k)) > 1e-6) return `${criterion.id}: score ${score} is not on the step ${step}`
  return undefined
}

function quotesOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((q): q is string => typeof q === "string" && q.trim() !== "").map((q) => q.trim()) : []
}

/**
 * Reads and validates a blind ballot as a whole: any missing, duplicated or
 * unknown criterion, any off-scale score, any missing reason or required
 * evidence rejects the entire ballot.
 */
export function parseBallot(
  text: string,
  jurorId: string,
  criteria: readonly Criterion[],
  haystack: string
): Parsed<Ballot> {
  if (!text.trim()) return { ok: false, class: "empty", errors: ["empty answer"] }
  const raw = extractJson(text)
  if (!isObj(raw)) return { ok: false, class: "invalid-json", errors: ["no JSON object found"] }
  if (raw.unreadable) {
    return { ok: false, class: "unreadable", errors: [str(raw.unreadable) || "part of the subject was unreadable"] }
  }
  const list = raw.scores
  if (!Array.isArray(list)) return { ok: false, class: "schema", errors: ["`scores` must be an array"] }
  const errors: string[] = []
  const byId = new Map<string, BallotEntry>()
  const known = new Map(criteria.map((c) => [c.id, c]))
  for (const item of list) {
    if (!isObj(item)) {
      errors.push("each score must be an object")
      continue
    }
    const cid = str(item.criterion)
    const c = known.get(cid)
    if (!c) {
      errors.push(`unknown criterion "${cid}"`)
      continue
    }
    if (byId.has(cid)) {
      errors.push(`${cid}: duplicated`)
      continue
    }
    const problem = scoreProblem(c, item.score)
    if (problem) errors.push(problem)
    const reason = str(item.reason)
    if (!reason) errors.push(`${cid}: reason is required`)
    const quotes = quotesOf(item.quotes)
    const region = str(item.region)
    if (c.evidence === "quote" && quotes.length === 0) errors.push(`${cid}: a quotation is required`)
    if (c.evidence === "region" && !region) errors.push(`${cid}: a described region is required`)
    byId.set(cid, {
      criterion: cid,
      score: item.score as number,
      reason,
      quotes,
      ...(region ? { region } : {}),
      quoteCheck: checkEvidence(c.evidence, quotes, haystack),
    })
  }
  for (const c of criteria) if (!byId.has(c.id)) errors.push(`${c.id}: missing`)
  if (errors.length) return { ok: false, class: "schema", errors }
  return { ok: true, value: { jurorId, entries: criteria.map((c) => byId.get(c.id) as BallotEntry) } }
}

export type DebateContext = {
  readonly jurorId: string
  readonly criteria: readonly Criterion[]
  /** Criteria still open this round. */
  readonly open: readonly string[]
  /** This juror's current score per open criterion. */
  readonly current: ReadonlyMap<string, number>
  /** Anonymous label (upper case) to juror id. */
  readonly labels: ReadonlyMap<string, string>
  readonly haystack: string
}

/** Reads and validates a debate answer: exactly the open criteria, each once. */
export function parseDebate(text: string, ctx: DebateContext): Parsed<DebateResponse[]> {
  if (!text.trim()) return { ok: false, class: "empty", errors: ["empty answer"] }
  const raw = extractJson(text)
  if (!isObj(raw)) return { ok: false, class: "invalid-json", errors: ["no JSON object found"] }
  const list = raw.responses
  if (!Array.isArray(list)) return { ok: false, class: "schema", errors: ["`responses` must be an array"] }
  const errors: string[] = []
  const out = new Map<string, DebateResponse>()
  const open = new Set(ctx.open)
  const byId = new Map(ctx.criteria.map((c) => [c.id, c]))
  for (const item of list) {
    if (!isObj(item)) {
      errors.push("each response must be an object")
      continue
    }
    const cid = str(item.criterion)
    const c = byId.get(cid)
    if (!c || !open.has(cid)) {
      errors.push(`"${cid}" is not an open criterion`)
      continue
    }
    if (out.has(cid)) {
      errors.push(`${cid}: duplicated`)
      continue
    }
    const action = item.action
    if (action !== "keep" && action !== "revise") {
      errors.push(`${cid}: action must be "keep" or "revise"`)
      continue
    }
    const problem = scoreProblem(c, item.score)
    if (problem) {
      errors.push(problem)
      continue
    }
    const score = item.score as number
    const before = ctx.current.get(cid)
    if (action === "keep" && before !== undefined && Math.abs(score - before) > 1e-9) {
      errors.push(`${cid}: "keep" must restate your current score ${before}`)
      continue
    }
    if (action === "revise" && before !== undefined && Math.abs(score - before) <= 1e-9) {
      errors.push(`${cid}: "revise" must change your score (${before})`)
      continue
    }
    const quotes = quotesOf(item.quotes)
    const label = str(item.replyTo ?? item.reply_to).toUpperCase().replace(/^JUROR\s+/, "")
    const replyTo = ctx.labels.get(label) ?? null
    const check: QuoteCheck = quotes.length ? checkEvidence("quote", quotes, ctx.haystack) : "none"
    const argument = str(item.argument)
    out.set(cid, {
      jurorId: ctx.jurorId,
      criterion: cid,
      action,
      score,
      ...(argument ? { argument } : {}),
      replyTo: replyTo === ctx.jurorId ? null : replyTo,
      quotes,
      quoteCheck: check,
    })
  }
  for (const cid of ctx.open) if (!out.has(cid)) errors.push(`${cid}: missing`)
  if (errors.length) return { ok: false, class: "schema", errors }
  return { ok: true, value: ctx.open.map((cid) => out.get(cid) as DebateResponse) }
}

export type ChairRuling = { readonly criterion: string; readonly score: number; readonly justification: string }

/** Reads the chair's rulings: exactly the open criteria, each with a justification. */
export function parseChair(text: string, criteria: readonly Criterion[], open: readonly string[]): Parsed<ChairRuling[]> {
  if (!text.trim()) return { ok: false, class: "empty", errors: ["empty answer"] }
  const raw = extractJson(text)
  if (!isObj(raw)) return { ok: false, class: "invalid-json", errors: ["no JSON object found"] }
  const list = raw.rulings
  if (!Array.isArray(list)) return { ok: false, class: "schema", errors: ["`rulings` must be an array"] }
  const errors: string[] = []
  const out = new Map<string, ChairRuling>()
  const byId = new Map(criteria.map((c) => [c.id, c]))
  for (const item of list) {
    if (!isObj(item)) {
      errors.push("each ruling must be an object")
      continue
    }
    const cid = str(item.criterion)
    const c = byId.get(cid)
    if (!c || !open.includes(cid)) {
      errors.push(`"${cid}" is not an open criterion`)
      continue
    }
    if (out.has(cid)) {
      errors.push(`${cid}: duplicated`)
      continue
    }
    const problem = scoreProblem(c, item.score)
    if (problem) errors.push(problem)
    const justification = str(item.justification)
    if (!justification) errors.push(`${cid}: justification is required`)
    out.set(cid, { criterion: cid, score: item.score as number, justification })
  }
  for (const cid of open) if (!out.has(cid)) errors.push(`${cid}: missing`)
  if (errors.length) return { ok: false, class: "schema", errors }
  return { ok: true, value: open.map((cid) => out.get(cid) as ChairRuling) }
}
