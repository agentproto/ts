/**
 * Relayed text, rendered as plain words.
 *
 * Some agent CLIs read an at-sign reference in their input as an instruction
 * to attach a file, not as words for the model. A zero-width space after the
 * at-sign keeps the text readable and removes that meaning. Only the rendered
 * copy changes: stored messages and transcripts keep the original.
 */

/** The agent CLI reads a reference only where the at-sign opens the text or
 *  follows a space or an ideographic stop. Anywhere else (an e-mail address, a
 *  quoted package name) it is words, and is left byte for byte. */
const REFERENCE_AT = /(?<![^\s\u3002\u3001\uFF1F\uFF01])@(?![\s\u200b]|$)/g

export function plainText(text: string): string {
  return text.replace(REFERENCE_AT, "@\u200b")
}

/** The same for a text handed over on its own, outside any envelope: a leading
 *  slash is not read as a command either. */
export function plainPrompt(text: string): string {
  const safe = plainText(text)
  return safe.trimStart().startsWith("/") && !safe.startsWith("\u200b") ? `\u200b${safe}` : safe
}

/** JSON of a structured payload, read as text by the CLI: the same rule on the
 *  serialised form, so quoted names stay exact. */
export function plainJson(value: unknown): string {
  return plainText(JSON.stringify(value))
}
