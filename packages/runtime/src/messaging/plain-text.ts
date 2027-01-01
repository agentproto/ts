/**
 * Relayed text, rendered as plain words.
 *
 * Some agent CLIs read an at-sign reference in their input as an instruction
 * to attach a file, not as words for the model. A zero-width space after the
 * at-sign keeps the text readable and removes that meaning. Only the rendered
 * copy changes: stored messages and transcripts keep the original.
 */

/** An at-sign stuck to the local part of an e-mail address is not read as a
 *  reference and is left alone, so the address stays exact. */
const REFERENCE_AT = /(?<![A-Za-z0-9._%+-])@(?!\u200b)/g

export function plainText(text: string): string {
  return text.replace(REFERENCE_AT, "@\u200b")
}

/** JSON of a structured payload, every string value made plain BEFORE it is
 *  escaped, so a line break written as `\n` cannot hide what follows it. */
export function plainJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? plainText(item) : item))
}
