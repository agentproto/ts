/**
 * Hides the spans of a text that look like a credential, whatever name the text was given. One place, used wherever a person reads text a caller wrote:
 * the declared card of a workflow step, the command a rule read.
 */
import { REDACTED } from "./masked-preview.js"

/** What a token-shaped text looks like, whatever name it was given. The card hides these spans, in the card and in the preview. */
const SHAPES_BEFORE_TOKENS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
]
const SHAPES_AFTER_TOKENS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:api[-_ ]?key|token|secret|passw(?:or)?d|credential)s?\s*[:=]\s*\S{6,}/gi,
]

const isWordChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c)
const isTokenChar = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45

/**
 * Hides a three-part token (`eyJ…`, `.`, 8+, `.`, 8+, `.`, 4+, parts made of letters, digits, `_` and `-`) that starts at a word boundary.
 * Each part is the whole run of such characters, so a match is decided without backtracking: every character is looked at a bounded number of times
 * and the work grows in proportion to the text. Same spans as the expression `\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}`.
 */
function maskThreePartTokens(text: string): string {
  const runEnd = (from: number): number => {
    let i = from
    while (i < text.length && isTokenChar(text.charCodeAt(i))) i++
    return i
  }
  let out = ""
  let last = 0
  let at = 0
  let cachedFrom = -1
  let cachedEnd = -1
  let failedRun = -1
  for (;;) {
    const i = text.indexOf("eyJ", at)
    if (i === -1) break
    at = i + 1
    if (i > 0 && isWordChar(text[i - 1]!)) continue
    const p = i + 3
    // The first part is the run that holds this start: candidates inside one run share it.
    if (!(p >= cachedFrom && p <= cachedEnd)) {
      cachedFrom = p
      cachedEnd = runEnd(p)
    }
    const e1 = cachedEnd
    if (e1 - p < 8 || text[e1] !== "." || e1 === failedRun) continue
    const e2 = runEnd(e1 + 1)
    const e3 = e2 - (e1 + 1) >= 8 && text[e2] === "." ? runEnd(e2 + 1) : -1
    if (e3 === -1 || e3 - (e2 + 1) < 4) {
      failedRun = e1
      continue
    }
    out += text.slice(last, i) + REDACTED
    last = e3
    at = e3
  }
  return last === 0 ? text : out + text.slice(last)
}

/** Every step is linear in the length of the text: masking runs in linear time. */
export const maskSecrets = (text: string): string => {
  const hide = (t: string, shapes: readonly RegExp[]): string => shapes.reduce((acc, re) => acc.replace(re, REDACTED), t)
  return hide(maskThreePartTokens(hide(text, SHAPES_BEFORE_TOKENS)), SHAPES_AFTER_TOKENS)
}
