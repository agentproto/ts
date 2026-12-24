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
/** How much of a longer command is cleaned and scanned for secrets before it is cut: what is cut away is never shown. */
const SCAN_CHARS = 2_000

/** The command as shown, on one line: control, format and direction characters are removed first, then secret-shaped spans are hidden, then it is cut with its true length. */
export function shownCommand(text: string): string {
  const flat = oneLine(text.slice(0, SCAN_CHARS), Number.POSITIVE_INFINITY)
  const masked = maskSecrets(flat)
  if (text.length <= SCAN_CHARS && masked.length <= READING_SHOWN_CHARS) return masked
  return `${masked.slice(0, READING_SHOWN_CHARS)}... (${text.length} chars)`
}

export function readingText(r: ReadingFact): string {
  return `\`${shownCommand(r.text)}\`${r.via !== "" ? ` (through ${r.via})` : ""}${r.doubtful ? "; the line could not be read with certainty, so a person decides" : ""}`
}
