/**
 * `JSON.parse` keeps the last of two equal keys without a word, so that
 * `"effect":"deny","effect":"allow"` reads as an allow. This finds them without
 * a second parser: in text `JSON.parse` accepted, a string followed by a colon
 * is a key, and a duplicate leaves the parsed value with fewer keys than that.
 */

function writtenKeys(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue
    for (i++; text[i] !== '"'; i++) if (text[i] === "\\") i++
    let next = i + 1
    while (text[next] === " " || text[next] === "\n" || text[next] === "\r" || text[next] === "\t") next++
    if (text[next] === ":") count++
  }
  return count
}

function parsedKeys(value: unknown): number {
  let count = 0
  // A stack of its own: the depth of the file must not be the depth of the calls.
  const stack = [value]
  while (stack.length > 0) {
    const item = stack.pop()
    if (typeof item !== "object" || item === null) continue
    const values = Object.values(item)
    if (!Array.isArray(item)) count += values.length
    for (const v of values) stack.push(v)
  }
  return count
}

/** Whether an object of `text`, at any depth, names a key twice. `value` is `JSON.parse(text)`. */
export function hasDuplicateKey(text: string, value: unknown): boolean {
  return writtenKeys(text) !== parsedKeys(value)
}
