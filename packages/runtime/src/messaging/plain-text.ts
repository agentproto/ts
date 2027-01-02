/**
 * Relayed text, rendered as plain words.
 *
 * Some agent CLIs read an at-sign reference in their input as an instruction
 * to attach a file, not as words for the model. A zero-width space after the
 * at-sign keeps the text readable and removes that meaning. Only the rendered
 * copy changes: stored messages and transcripts keep the original.
 */

/** An at-sign that follows a letter, a digit or an underscore, as in an e-mail
 *  address, is left alone so the address stays exact. Any other one is marked. */
const REFERENCE_AT = /(?<![A-Za-z0-9_])@(?!\u200b)/g

export function plainText(text: string): string {
  return text.replace(REFERENCE_AT, "@\u200b")
}

/** The same for a text handed over on its own, outside any envelope: a leading
 *  slash is not read as a command either. */
export function plainPrompt(text: string): string {
  const safe = plainText(text)
  return safe.trimStart().startsWith("/") && !safe.startsWith("\u200b") ? `\u200b${safe}` : safe
}

/** JSON of a structured payload, every key and string value made plain BEFORE
 *  it is escaped, so a line break written as `\n` cannot hide what follows it. */
export function plainJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") return plainText(item)
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [plainText(key), entry]))
  })
}
