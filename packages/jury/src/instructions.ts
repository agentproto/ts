import { evidenceMark } from "./citations.js"
import type { Ballot, Criterion, QuoteCheck, ResolvedJuryRequest } from "./types.js"

function criterionText(c: Criterion): string {
  const { min, max, step } = c.scale
  const lines = [`- ${c.id} — ${c.label}. Scale ${min} to ${max}, step ${step}.`]
  if (c.description) lines.push(`  ${c.description}`)
  for (const [level, text] of Object.entries(c.anchors ?? {})) lines.push(`  ${level}: ${text}`)
  if (c.evidence === "quote") lines.push('  Evidence: "quotes", copied word for word from the subject.')
  if (c.evidence === "region") lines.push('  Evidence: "region", a description of the area you are judging.')
  return lines.join("\n")
}

export function subjectBlock(req: ResolvedJuryRequest): string {
  const out = [`Subject: ${req.subject.title}`]
  if (req.subject.context) out.push(`Context (background only, not part of the subject: do not quote it): ${req.subject.context}`)
  for (const p of req.subject.parts) {
    const head = `--- part ${p.id}${p.label ? ` (${p.label})` : ""} ---`
    out.push(p.kind === "text" ? `${head}\n${p.text}` : `${head}\n[${p.kind} at ${p.path} — open it from the working directory]`)
  }
  return out.join("\n\n")
}

const BLIND_FORMAT = `Answer with one JSON object and nothing else:
{"scores":[{"criterion":"<id>","score":<number>,"reason":"<why>","quotes":["<exact quotation>"],"region":"<area>"}]}
Give exactly one entry per criterion. "quotes" and "region" only where the criterion asks for evidence.
If you cannot read part of the subject, answer {"unreadable":"<which part>"} instead of scoring.`

/** Instructions, facts, subject and criteria for the blind round. */
export function blindInstructions(req: ResolvedJuryRequest): string {
  const parts = [
    "You are one juror on a panel. Score the subject below against each criterion on your own. You do not know who the other jurors are and you cannot see their scores. Base every score on the subject; give a reason for each.",
  ]
  if (req.facts?.length) {
    parts.push(`Established facts (checked by script, do not dispute them):\n${req.facts.map((f) => `- ${f.id}: ${f.text}`).join("\n")}`)
  }
  parts.push(subjectBlock(req))
  parts.push(`Criteria:\n${req.criteria.map(criterionText).join("\n")}`)
  parts.push(BLIND_FORMAT)
  return parts.join("\n\n")
}

export type RevealRow = {
  readonly label: string
  readonly self: boolean
  readonly score: number
  readonly reason: string
  readonly check: QuoteCheck
}

export type RevealCriterion = {
  readonly criterion: Criterion
  /** Rows already in the order this reader should see them. */
  readonly rows: readonly RevealRow[]
}

/** Cuts every reason to the same cap so length does not persuade. */
export function equalizeReasons(reasons: readonly string[], maxChars: number, minChars = 80): string[] {
  const shortest = Math.min(...reasons.map((r) => r.length))
  const cap = Math.min(maxChars, Math.max(minChars, shortest))
  return reasons.map((r) => (r.length <= cap ? r : `${r.slice(0, cap - 1).trimEnd()}…`))
}

const DEBATE_FORMAT = `Answer with one JSON object and nothing else:
{"responses":[{"criterion":"<id>","action":"keep"|"revise","score":<number>,"argument":"<why>","replyTo":"<juror letter>","quotes":["<exact quotation>"]}]}
Give exactly one response per open criterion, every time. "keep" restates your current score; "revise" gives a different one. Point at the subject or at another juror's argument. Evidence marks tell you whether a quotation was found in the subject: weigh the evidence, not the confidence of the tone.`

/** The reveal shown to one reader: open criteria only, anonymised. */
export function revealInstructions(round: number, items: readonly RevealCriterion[], maxChars: number): string {
  const blocks = items.map(({ criterion, rows }) => {
    const reasons = equalizeReasons(rows.map((r) => r.reason), maxChars)
    const lines = rows.map(
      (r, i) => `  ${r.self ? "You" : `Juror ${r.label}`}: ${r.score} ${evidenceMark(r.check)} — ${reasons[i]}`
    )
    return `${criterion.id} (${criterion.label}, ${criterion.scale.min} to ${criterion.scale.max}):\n${lines.join("\n")}`
  })
  return [
    `Debate round ${round}. These criteria are still open; the others are closed. All jurors answer at the same time, nobody speaks first.`,
    blocks.join("\n\n"),
    DEBATE_FORMAT,
  ].join("\n\n")
}

/** One retry: same table again, nothing more. */
export function retryInstructions(errors: readonly string[]): string {
  return `Your last answer could not be used:\n${errors.map((e) => `- ${e}`).join("\n")}\nSend the same table again as one JSON object, nothing more.`
}

/** Prior ballots of this juror, for a session started fresh after a resume. */
export function ownHistory(blind: Ballot | undefined, lines: readonly string[]): string {
  const parts: string[] = []
  if (blind) {
    parts.push(
      `Your blind ballot:\n${blind.entries.map((e) => `- ${e.criterion}: ${e.score} — ${e.reason}`).join("\n")}`
    )
  }
  if (lines.length) parts.push(`Your later answers:\n${lines.join("\n")}`)
  return parts.join("\n\n")
}

const CHAIR_FORMAT = `Answer with one JSON object and nothing else:
{"rulings":[{"criterion":"<id>","score":<number>,"justification":"<why, and why you differ from the jurors who disagree>"}]}
Give exactly one ruling per open criterion.`

export function chairInstructions(
  req: ResolvedJuryRequest,
  items: readonly RevealCriterion[],
  maxChars: number
): string {
  const blocks = items.map(({ criterion, rows }) => {
    const reasons = equalizeReasons(rows.map((r) => r.reason), maxChars)
    return `${criterion.id} (${criterion.label}, ${criterion.scale.min} to ${criterion.scale.max}):\n${rows
      .map((r, i) => `  Juror ${r.label}: ${r.score} ${evidenceMark(r.check)} — ${reasons[i]}`)
      .join("\n")}`
  })
  return [
    "You chair this panel. The jurors below could not agree on these criteria. Read them, check the subject yourself, and set the score for each.",
    subjectBlock(req),
    blocks.join("\n\n"),
    CHAIR_FORMAT,
  ].join("\n\n")
}
