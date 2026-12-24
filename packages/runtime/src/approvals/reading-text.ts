/**
 * The one sentence about a command a rule read: the command (masked, then cut), how it was reached and whether the line could be read with certainty.
 * Used wherever a person reads it (the request's card, the daemon line of the session, the explanation of a policy).
 */
import { maskedPreview } from "./masked-preview.js"

export interface ReadingFact {
  text: string
  doubtful: boolean
  via: string
}

/** The longest command shown. */
export const READING_SHOWN_CHARS = 200

/** The command as shown: secret-shaped spans hidden first, then cut with its true length. */
export function shownCommand(text: string): string {
  const masked = String(maskedPreview(text))
  return masked.length > READING_SHOWN_CHARS ? `${masked.slice(0, READING_SHOWN_CHARS)}... (${text.length} chars)` : masked
}

export function readingText(r: ReadingFact): string {
  return `\`${shownCommand(r.text)}\`${r.via !== "" ? ` (through ${r.via})` : ""}${r.doubtful ? "; the line could not be read with certainty, so a person decides" : ""}`
}
