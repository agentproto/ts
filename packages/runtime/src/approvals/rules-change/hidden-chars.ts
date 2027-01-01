/**
 * Characters that do not show as themselves on a screen: controls, format and direction marks, invisible fillers, lone surrogates,
 * private or unassigned code points, and every space that is not the plain one. A block that holds one cannot be read as it is.
 */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Z}/u

/** The first such character in a text, written `U+XXXX`, or undefined. */
export function hiddenCharIn(text: string): string | undefined {
  const found = HIDDEN.exec(text)?.[0]
  return found === undefined ? undefined : `U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`
}

/** The same, over every key and every string of a JSON value. */
export function hiddenCharInBlock(block: unknown): string | undefined {
  const todo: unknown[] = [block]
  while (todo.length > 0) {
    const value = todo.pop()
    if (typeof value === "string") {
      const found = hiddenCharIn(value)
      if (found !== undefined) return found
    } else if (Array.isArray(value)) {
      for (const item of value) todo.push(item)
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) todo.push(key, item)
    }
  }
  return undefined
}
