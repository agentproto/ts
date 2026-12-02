/**
 * Semantic turn end: "has the speaker really finished?", decided on what was
 * said and how it was said, not on silence alone.
 *
 * Pure functions: no network, no provider, no clock of their own (the caller
 * passes the silence it measured). Languages are data (`./turn-end-lang.ts`).
 *
 *   describeUtterance(text, { lang })   what a transcript tells about its end
 *   createSemanticTurnEnd(options)      verdict "wait" | "commit" with a reason
 *
 * A host with no native turn-end event pairs this with `createLogicalTurnEnd`
 * (a bare silence window) for the no-transcript case, and `createReplyHold`
 * (./reply-hold.ts) to keep the reply back until the verdict commits.
 */
import {
  TURN_END_LANGUAGES,
  normalizeTurnEndText,
  turnEndBaseLanguage,
} from "./turn-end-lang.js"

const TERMINAL = /[.!?]["')\]»]*\s*$/
const ELLIPSIS = /(\.\.\.|…)["')\]»]*\s*$/

const tokens = (normalized: string): string[] =>
  normalized
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)

/**
 * Does the token list contain `phrase` (a normalised, space-separated phrase,
 * `x'` meaning an elided word) ending at index `end` (inclusive)?
 */
function phraseEndsAt(toks: readonly string[], phrase: string, end: number): boolean {
  const p = phrase.split(" ")
  const start = end - p.length + 1
  if (start < 0) return false
  for (let i = 0; i < p.length; i++) {
    const t = toks[start + i]!
    const w = p[i]!
    if (w.endsWith("'") ? !(t === w || t.startsWith(w)) : t !== w) return false
  }
  return true
}

const endsWithAny = (toks: readonly string[], phrases: readonly string[], tail = 0): boolean => {
  for (let back = 0; back <= tail; back++) {
    const end = toks.length - 1 - back
    if (end < 0) break
    if (phrases.some((p) => phraseEndsAt(toks, p, end))) return true
  }
  return false
}

const containsAny = (toks: readonly string[], phrases: readonly string[]): boolean => {
  for (let end = 0; end < toks.length; end++)
    if (phrases.some((p) => phraseEndsAt(toks, p, end))) return true
  return false
}

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

/** What a (partial or final) transcript says about its own end. */
export interface UtteranceDescription {
  /** Number of words spoken. */
  words: number
  /** The text stops where a sentence cannot stop (a link word, a hesitation
   *  sound, a comma, an ellipsis): more is coming. */
  endsWithLink: boolean
  /** The last sentence is closed (`.`, `!`, `?`) and not trailing off. */
  clauseEnd: boolean
  /** The speaker hands the floor back ("that's all", "voilà"). */
  endSignal: boolean
  /** The last sentences announce thinking time. */
  thinking: boolean
  /** The last sentence closes an answer (a verdict, a wrap-up). */
  closure: boolean
  /** Words of the last sentence. */
  lastSentenceWords: number
}

/**
 * Describe a (partial or final) transcript. An unknown language keeps the
 * structural fields (words, clauseEnd, trailing comma or ellipsis) and leaves
 * the word-list fields false.
 */
export function describeUtterance(
  text: unknown,
  { lang }: { lang?: string } = {},
): UtteranceDescription {
  const raw = String(text ?? "").trim()
  const data = TURN_END_LANGUAGES[turnEndBaseLanguage(lang) ?? ""] ?? null
  const sentences = sentencesOf(raw)
  const last = sentences.at(-1) ?? ""
  const lastToks = tokens(normalizeTurnEndText(last))
  const allToks = tokens(normalizeTurnEndText(raw))
  const ellipsis = ELLIPSIS.test(raw)
  const commaEnd = /[,;:\u2014-]["')\]]*\s*$/.test(raw)
  const clauseEnd = raw !== "" && TERMINAL.test(raw) && !ellipsis
  let endsWithLink = ellipsis || commaEnd
  let thinking = false
  let endSignal = false
  let closure = false
  if (data && lastToks.length) {
    if (!clauseEnd && !ellipsis && !commaEnd)
      endsWithLink = endsWithAny(lastToks, data.links) || endsWithAny(lastToks, data.fillers)
    else if (endsWithAny(lastToks, data.fillers))
      endsWithLink = true // "..., uh." / "uh,": a hesitation sound is never an end
    // thinking time: in the last sentence, or the one before when the last is short
    const recent =
      lastToks.length < 5 && sentences.length > 1
        ? tokens(normalizeTurnEndText(sentences.slice(-2).join(" ")))
        : lastToks
    thinking = containsAny(recent, data.thinking)
    endSignal = clauseEnd && endsWithAny(lastToks, data.endSignals, 2)
    closure = clauseEnd && !endsWithLink && containsAny(lastToks.slice(-6), data.closures)
  }
  return {
    words: allToks.length,
    endsWithLink,
    clauseEnd,
    endSignal,
    thinking,
    closure,
    lastSentenceWords: lastToks.length,
  }
}

/** Tuning defaults of the semantic turn end. `lang` is not a number. */
export const SEMANTIC_TURN_END_DEFAULTS = Object.freeze({
  lang: "en",
  /** Silence needed before a commit, by what the text says. */
  explicitEndMs: 250, // the speaker said "that's all"
  closedMs: 500, // a closed answer that wraps up
  completeMs: 800, // a closed sentence, no wrap-up cue
  shortOpenMs: 4500, // a short answer with no closing cue: more may come
  openMs: 4500, // trailing off, hesitation sound, "let me think"
  noTextMs: 1500, // no transcript: silence alone
  maxWaitMs: 5000, // never wait longer than this, whatever the text says
  shortWords: 14, // below this a closed answer without a closing cue stays open
  learnedShortMs: 1400, // short-answer hold once the speaker never paused in the last turns
  cleanTurnsToLearn: 2, // turns in a row that ended with no thinking pause
  adaptiveFactor: 1.15, // margin over the longest pause the speaker already resumed after
})

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

export type SemanticTurnEndOptions = {
  lang?: string
} & Partial<Mutable<Omit<typeof SEMANTIC_TURN_END_DEFAULTS, "lang">>>

/** A resolved settings object: every numeric default filled in. */
export interface SemanticTurnEndSettings {
  lang: string
  explicitEndMs: number
  closedMs: number
  completeMs: number
  shortOpenMs: number
  openMs: number
  noTextMs: number
  maxWaitMs: number
  shortWords: number
  learnedShortMs: number
  cleanTurnsToLearn: number
  adaptiveFactor: number
}

/** What the estimator was given for one verdict. */
export interface SemanticTurnEndInput {
  text?: string
  silenceMs?: number
  /** The engine's own detector: true when its VAD or semantic detector
   *  believes the speaker stopped. It can confirm a close, never override a
   *  text that is still open. Omitted = unknown. */
  engineEnded?: boolean
}

export interface SemanticTurnEndVerdict {
  action: "wait" | "commit"
  reason: string
  /** The silence this text asks for. */
  holdMs: number
  /** What is left of it given the silence already measured. */
  waitMs: number
  description: UtteranceDescription | null
}

export interface SemanticTurnEnd {
  readonly options: SemanticTurnEndSettings
  describe(text: unknown): UtteranceDescription
  /** Tell the estimator the speaker went on after a pause of that length. */
  noteResume(pauseMs: number): void
  /** A turn was committed; `paused` is true when the speaker resumed after a
   *  thinking pause inside it. Turns without one teach a shorter hold for
   *  short answers; a pause forgets it. */
  noteTurnEnd(paused: boolean): void
  reset(): void
  verdict(input?: SemanticTurnEndInput): SemanticTurnEndVerdict
}

const num = (v: unknown, d: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d

/**
 * The semantic turn-end estimator. `verdict({ text, silenceMs, engineEnded })`
 * returns `{ action, reason, holdMs, waitMs, description }`.
 *
 * The delay adapts: `noteResume(pauseMs)` tells the estimator the speaker went
 * on after a pause of that length, and the hold of an ambiguous end never
 * drops below the longest such pause (times `adaptiveFactor`).
 */
export function createSemanticTurnEnd(options: SemanticTurnEndOptions = {}): SemanticTurnEnd {
  const o = { ...SEMANTIC_TURN_END_DEFAULTS } as SemanticTurnEndSettings
  o.lang = options.lang ?? o.lang
  for (const k of Object.keys(SEMANTIC_TURN_END_DEFAULTS) as (keyof typeof SEMANTIC_TURN_END_DEFAULTS)[]) {
    if (k === "lang") continue
    o[k] = num(options[k], SEMANTIC_TURN_END_DEFAULTS[k])
  }
  let longestResumedMs = 0
  let cleanStreak = 0

  function hold(d: UtteranceDescription): { ms: number; reason: string } {
    if (d.endSignal) return { ms: o.explicitEndMs, reason: "explicit-end" }
    if (d.thinking) return { ms: o.openMs, reason: "thinking-time" }
    if (d.endsWithLink) return { ms: o.openMs, reason: "unfinished-sentence" }
    if (!d.clauseEnd) return { ms: o.openMs, reason: "no-closing-punctuation" }
    if (d.closure) return { ms: o.closedMs, reason: "closing-phrase" }
    if (d.words < o.shortWords)
      return cleanStreak >= o.cleanTurnsToLearn && o.cleanTurnsToLearn > 0
        ? { ms: Math.min(o.shortOpenMs, o.learnedShortMs), reason: "short-answer-learned" }
        : { ms: o.shortOpenMs, reason: "short-answer-no-closing" }
    return { ms: o.completeMs, reason: "complete-sentence" }
  }

  return {
    options: o,
    describe: (text: unknown) => describeUtterance(text, { lang: o.lang }),
    noteResume(pauseMs: number) {
      if (Number.isFinite(pauseMs) && pauseMs > longestResumedMs) longestResumedMs = pauseMs
    },
    noteTurnEnd(paused: boolean) {
      cleanStreak = paused ? 0 : cleanStreak + 1
    },
    reset() {
      longestResumedMs = 0
      cleanStreak = 0
    },
    verdict({ text, silenceMs, engineEnded }: SemanticTurnEndInput = {}): SemanticTurnEndVerdict {
      const s = num(silenceMs, 0)
      const clean = String(text ?? "").trim()
      let h: { ms: number; reason: string }
      let described: UtteranceDescription | null = null
      if (!clean) h = { ms: o.noTextMs, reason: "no-text" }
      else {
        described = describeUtterance(clean, { lang: o.lang })
        h = hold(described)
        // Adaptive delay: an ambiguous end waits at least as long as the
        // longest pause this speaker already resumed after. Only a sentence
        // that closes without a closing cue and is barely longer than a short
        // answer: a long closed answer or a closing phrase is a real end
        // whatever the speaker did before.
        if (
          h.reason === "complete-sentence" &&
          described.words < o.shortWords * 1.5 &&
          longestResumedMs > 0 &&
          h.ms < longestResumedMs * o.adaptiveFactor
        )
          h = {
            ms: Math.min(o.maxWaitMs, longestResumedMs * o.adaptiveFactor),
            reason: `${h.reason}+adaptive`,
          }
        // The engine's own detector confirms a closed answer: no need to
        // wait for the full complete-sentence delay.
        if (engineEnded === true && h.reason === "complete-sentence")
          h = { ms: o.closedMs, reason: "complete-sentence+engine" }
      }
      const holdMs = Math.min(o.maxWaitMs, h.ms)
      const waitMs = Math.max(0, holdMs - s)
      return {
        action: waitMs === 0 ? "commit" : "wait",
        reason: h.reason,
        holdMs,
        waitMs,
        description: described,
      }
    },
  }
}
