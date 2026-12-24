/**
 * The one sentence about a command a rule read: the command (masked, then cut), how it was reached and whether the line could be read with certainty.
 * Used wherever a person reads it (the request's card, the daemon line of the session, the explanation of a policy).
 */
import { maskSecrets } from "./mask-secrets.js"
import { oneLine } from "./readable-card.js"

export interface ReadingFact {
  text: string
  doubtful: boolean
  via: string
}

/** The longest command shown. */
export const READING_SHOWN_CHARS = 200
/** How many visible characters of a longer command are scanned for secrets: far past what is shown, so a secret that starts in what is shown is seen whole. */
const SCAN_CHARS = 4_000
/** The most of the raw text that is ever looked at, however much of it is invisible or blank: the work stays bounded on a line of 1 MiB. */
const RAW_CHARS = 1_048_576

/**
 * The command as shown, on one line: control, format and direction characters are removed first (invisible and blank characters do not use up the
 * scan), then the text is cut at the scan limit, then secret-shaped spans are hidden, then it is cut to what is shown, with its true length.
 * The last word of a text cut at the scan limit is dropped before anything else: a fragment cut there is never shown.
 */
export function shownCommand(text: string): string {
  let end = Math.min(text.length, SCAN_CHARS * 2)
  let flat = oneLine(text.slice(0, end), Number.POSITIVE_INFINITY)
  while (flat.length <= SCAN_CHARS && end < Math.min(text.length, RAW_CHARS)) {
    end = Math.min(end * 4, RAW_CHARS, text.length)
    flat = oneLine(text.slice(0, end), Number.POSITIVE_INFINITY)
  }
  const cutShort = flat.length > SCAN_CHARS || end < text.length
  const head = flat.slice(0, SCAN_CHARS)
  const scanned = cutShort ? head.slice(0, Math.max(0, head.lastIndexOf(" "))) : flat
  const masked = maskSecrets(scanned)
  if (!cutShort && masked.length <= READING_SHOWN_CHARS) return masked
  return `${masked.slice(0, READING_SHOWN_CHARS)}... (${text.length} chars)`
}

export function readingText(r: ReadingFact): string {
  return `\`${shownCommand(r.text)}\`${r.via !== "" ? ` (through ${r.via})` : ""}${r.doubtful ? "; the line could not be read with certainty, so a person decides" : ""}`
}
