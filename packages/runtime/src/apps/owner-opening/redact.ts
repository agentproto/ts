/**
 * AIP-53 owner opening: what an owner key reads never carries a signed link token or a button value in clear, whole or cut.
 *
 * A link token, a link session token (`apps/link-token.ts`) and the payload of a button value (`button-value.ts`) are all the base64url
 * form of a JSON object that starts with `{"v":1,"`, so they start with the same 11 characters. Removed:
 *  - a run of base64url characters that holds that start, signed or not;
 *  - a run that follows `obv1.`, with the `obv1.`;
 *  - a dot and 64 hex characters, with the run in front of them, whatever it is (so `name.<sha256>` goes too);
 *  - after a removed run that has no such signature, a dot and whatever hex characters follow it.
 * The dot may also be written percent-encoded or as a JSON escape. The work is done on the JSON form, in one pass that never goes back,
 * and the result still parses.
 */

const REMOVED = "[removed]"
const START = "eyJ2IjoxLCJ"
/** How deep the dot may be encoded: `%25252E` as a percent escape, four backslashes as a JSON one. */
const PERCENT_DEPTH = 2
const SLASHES = 4
const DOT = String.raw`(?:\.|%(?:25){0,${PERCENT_DEPTH}}2[Ee]|\\{1,${SLASHES}}u002[Ee])`
/** The length of the longest spelling `DOT` takes. */
const DOT_MAX = Math.max(`%${"25".repeat(PERCENT_DEPTH)}2E`.length, `${"\\".repeat(SLASHES)}u002E`.length)
/** One hex character of a signature: never the first of a payload, which starts with one (`e`). */
const HEX = `(?:(?!${START})[0-9a-fA-F])`
const SIGNATURE = `${DOT}${HEX}{64}`
const PARTIAL = new RegExp(`${DOT}${HEX}+`, "y")
/** A whole run with the signature that follows it when one does, or a signature with no run in front of it. */
const PIECE = new RegExp(`[A-Za-z0-9_-]+(${SIGNATURE})?|(${SIGNATURE})`, "g")
const BUTTON_PREFIX = new RegExp(`obv1${DOT}`, "g")
const ANY = new RegExp(`${START}|obv1|${SIGNATURE}`)

/**
 * Where a removal matched at `at` begins in fact, so that what stands before it stays and still parses.
 *
 * A run of base64url characters after a backslash may start inside a JSON escape (`\n`, `\u001b`), at this level (an odd number of
 * backslashes) or in a JSON text held by a string (an even number, which on its face could also be literal backslashes). Its letters stay
 * only when they can be an escape: no removed value starts with one (`eyJ`, `obv1`).
 *
 * A dot written as a JSON escape takes its own backslashes only, the lowest power of two of the run of them.
 */
function removalStart(text: string, at: number): number {
  if (text[at] === "\\") {
    let before = at
    while (text[before - 1] === "\\") before--
    const letter = text.indexOf("u", at)
    const slashes = letter - before
    return letter - Math.min(slashes & -slashes, SLASHES)
  }
  if (text[at - 1] !== "\\") return at
  return at + (/^(?:u[0-9a-fA-F]{4}|[nrtbf])/.exec(text.slice(at, at + 5))?.[0].length ?? 0)
}

/**
 * Where the `obv1.` of the run at `at` starts, when it has one: the dot ends right where the run begins, or inside it (an encoded dot
 * ends in characters that are base64url too, `%2E`).
 */
function buttonStart(text: string, at: number): number | undefined {
  const from = Math.max(0, at - "obv1".length - DOT_MAX)
  for (const m of text.slice(from, at + DOT_MAX).matchAll(BUTTON_PREFIX)) {
    const end = from + m.index + m[0].length
    if (end >= at && from + m.index < at) return from + m.index
  }
  return undefined
}

function redactText(text: string): string {
  if (!ANY.test(text)) return text
  let out = ""
  let kept = 0
  PIECE.lastIndex = 0
  for (let m = PIECE.exec(text); m !== null; m = PIECE.exec(text)) {
    const from = buttonStart(text, m.index)
    const button = from !== undefined
    if (!button && m[1] === undefined && m[2] === undefined && !m[0].includes(START)) continue
    const start = Math.max(kept, from ?? removalStart(text, m.index))
    out += text.slice(kept, start) + REMOVED
    kept = m.index + m[0].length
    if (m[1] === undefined && m[2] === undefined) {
      PARTIAL.lastIndex = kept
      const rest = PARTIAL.exec(text)
      if (rest !== null) PIECE.lastIndex = kept += rest[0].length
    }
  }
  return out + text.slice(kept)
}

const redactString = (value: string): string => JSON.parse(redactText(JSON.stringify(value))) as string

/**
 * The same removal, string by string, so that two keys of the answer's own objects that lose their value do not become one. A JSON text
 * inside a string is one string here: two such keys written in it still do.
 */
function walk(value: unknown): unknown {
  if (typeof value === "string") return redactString(value)
  if (Array.isArray(value)) return value.map(walk)
  if (value === null || typeof value !== "object") return value
  const taken = new Set(Object.keys(value))
  let number = 0
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const cleaned = redactString(key)
      let name = cleaned
      if (cleaned !== key) {
        while (taken.has(name)) name = `${cleaned} ${++number}`
        taken.add(name)
      }
      return [name, walk(child)]
    }),
  )
}

/** The answer with every such value removed. Returns the value given when there is none. */
export function redactOwnerResult<T>(result: T): T {
  const text = JSON.stringify(result)
  if (text === undefined || redactText(text) === text) return result
  try {
    return walk(JSON.parse(text)) as T
  } catch {
    // Nested too deep to walk: the removal on the JSON text stands.
    return JSON.parse(redactText(text)) as T
  }
}
