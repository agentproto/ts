/**
 * Text from a requester is rendered as text, never as HTML. This file also
 * removes what lets a line lie about itself on screen: bidirectional
 * overrides and isolates, invisible joiners, and control characters.
 */

/** Bidi controls, zero-width and invisible format characters, and C0/C1 controls (newline and tab apart). */
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g

/** Text with the hidden characters removed. Line breaks are kept. */
export function stripHidden(text: string): string {
  return text.replace(HIDDEN, "")
}

/** One clean line: hidden characters removed, whitespace folded, cut to `max` characters with an ellipsis. */
export function cleanText(text: string, max: number): string {
  const one = stripHidden(text).replace(/\s+/g, " ").trim()
  return clip(one, max).text
}

/** One clean line, and whether it was cut. */
export function cleanLine(text: string, max: number): { text: string; cut: boolean } {
  return clip(stripHidden(text).replace(/\s+/g, " ").trim(), max)
}

/** A clean block (line breaks kept), and whether it was cut. */
export function cleanBlock(text: string, max: number): { text: string; cut: boolean } {
  return clip(stripHidden(text).trim(), max)
}

/** Cut to `max` characters (by code point) and say so. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  const chars = Array.from(text)
  if (chars.length <= max) return { text, cut: false }
  return { text: `${chars.slice(0, max).join("")}…`, cut: true }
}

/** The one rule for a link: absolute `https:`, a host, no credentials in the address. */
export function safeHttpsUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "") {
      return undefined
    }
    return url
  } catch {
    return undefined
  }
}
