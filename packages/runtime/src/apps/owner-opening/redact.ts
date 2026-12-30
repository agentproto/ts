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
const DOT = String.raw`(?:\.|%(?:25){0,2}2[Ee]|\\{1,4}u002[Ee])`
/** One hex character of a signature: never the first of a payload, which starts with one (`e`). */
const HEX = `(?:(?!${START})[0-9a-fA-F])`
const SIGNATURE = `${DOT}${HEX}{64}`
const PARTIAL = new RegExp(`${DOT}${HEX}+`, "y")
/** A whole run with the signature that follows it when one does, or a signature with no run in front of it. */
const PIECE = new RegExp(`[A-Za-z0-9_-]+(${SIGNATURE})?|(${SIGNATURE})`, "g")
const BUTTON_PREFIX = new RegExp(`obv1${DOT}`, "g")
const ANY = new RegExp(`${START}|obv1|${SIGNATURE}`)

/** How many characters of the run belong to a JSON escape written just before it (`\n`, `\u001b`): they stay, or the text no longer parses. */
function escaped(text: string, at: number): number {
  // A match that starts with a backslash is the dot itself, taken whole: nothing of it belongs to an escape before it.
  if (text[at - 1] !== "\\" || text[at] === "\\") return 0
  return /^u[0-9a-fA-F]{4}/.test(text.slice(at, at + 5)) ? 5 : 1
}

/**
 * Where the `obv1.` of the run at `at` starts, when it has one: the dot ends right where the run begins, or just inside it (an encoded
 * dot ends in characters that are base64url too, `%2E`). The longest way to write `obv1.` is 4 characters and a dot of 10.
 */
function buttonStart(text: string, at: number): number | undefined {
  const from = Math.max(0, at - 16)
  for (const m of text.slice(from, at + 5).matchAll(BUTTON_PREFIX)) {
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
    const start = Math.max(kept, from ?? m.index + escaped(text, m.index))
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

/** The same removal, string by string: two keys of one object that lose their value must not become one. */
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
  return walk(JSON.parse(text)) as T
}
