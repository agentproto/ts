/**
 * Resolve the semantic turn end of a call from host configuration.
 *
 * A host stores a `turnEnd` spec (mode, a short VAD silence, a language and
 * tuning overrides). This module validates that spec and returns the pieces
 * the estimator and the reply hold need, or `null` when the engine's own VAD
 * keeps the turn. It holds no scenario shape of its own: the caller passes the
 * raw spec and the language it resolved elsewhere.
 *
 *   { mode: "silence" } (or no spec) -> null: the engine VAD owns the turn
 *   { mode: "semantic", vadMs: 600, lang: "fr", openMs: 4500, ... }
 *     -> { lang, vadSilenceMs, estimator, hold }
 */
import { invalidInput } from "./config-error.js"
import { SEMANTIC_TURN_END_DEFAULTS, type SemanticTurnEndOptions } from "./semantic-turn-end.js"

/** The hold settings a reply hold accepts, resolved from the spec. */
export interface SemanticTurnEndHoldSettings {
  transcriptTimeoutMs?: number
  maxHoldMs?: number
}

export interface ResolvedSemanticTurnEnd {
  /** ISO-style language tag or base language for the word tables. */
  lang: string
  /** The short VAD silence the engine runs while the estimator decides. */
  vadSilenceMs: number
  /** Tuning overrides passed to `createSemanticTurnEnd`. */
  estimator: SemanticTurnEndOptions
  /** Reply-hold overrides. */
  hold: SemanticTurnEndHoldSettings
}

export interface SemanticTurnEndSpec {
  mode?: "semantic" | "silence"
  vadMs?: number
  lang?: string
  transcriptTimeoutMs?: number
  maxHoldMs?: number
  [tuningKey: string]: unknown
}

const OPTION_KEYS = Object.keys(SEMANTIC_TURN_END_DEFAULTS).filter((k) => k !== "lang")
const KNOWN = new Set(["mode", "vadMs", "lang", "transcriptTimeoutMs", "maxHoldMs", ...OPTION_KEYS])

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Validate a `turnEnd` spec. `where` names it in error messages. Returns null
 * when the mode is `silence` (or the spec is absent), else the resolved
 * settings. Throws `VoiceConfigError` naming the offending key.
 */
export function resolveSemanticTurnEnd(
  raw: SemanticTurnEndSpec | null | undefined,
  { lang: fallbackLang = "en", where = "turnEnd" }: { lang?: string; where?: string } = {},
): ResolvedSemanticTurnEnd | null {
  if (raw === undefined || raw === null) return null
  if (!isRecord(raw)) throw invalidInput(where, `${where} must be an object`)
  for (const k of Object.keys(raw)) {
    if (!KNOWN.has(k)) throw invalidInput(`${where}.${k}`, `${where}.${k} is not a known key`)
  }
  if (raw.mode !== "semantic" && raw.mode !== "silence")
    throw invalidInput(`${where}.mode`, `${where}.mode must be "semantic" or "silence"`)
  if (raw.mode === "silence") return null

  const numIn = (key: string, min: number, max: number): number | undefined => {
    const v = raw[key]
    if (v === undefined) return undefined
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
      throw invalidInput(`${where}.${key}`, `${where}.${key} must be a number between ${min} and ${max}`)
    return v
  }

  const vadSilenceMs = numIn("vadMs", 200, 3000) ?? 600
  const estimator: SemanticTurnEndOptions = {}
  for (const k of OPTION_KEYS) {
    const v = numIn(k, 0, k === "shortWords" ? 200 : 20000)
    if (v !== undefined) (estimator as Record<string, number>)[k] = v
  }
  const lang = raw.lang ?? fallbackLang
  const hold: SemanticTurnEndHoldSettings = {}
  const transcriptTimeoutMs = numIn("transcriptTimeoutMs", 100, 10000)
  if (transcriptTimeoutMs !== undefined) hold.transcriptTimeoutMs = transcriptTimeoutMs
  const maxHoldMs = numIn("maxHoldMs", 1000, 30000)
  if (maxHoldMs !== undefined) hold.maxHoldMs = maxHoldMs
  return {
    lang: typeof lang === "string" ? lang : "en",
    vadSilenceMs,
    estimator,
    hold,
  }
}
