/**
 * Compound shell commands (AIP-7 §Rules, "Compound commands"): split at the
 * separators `;`, `&&`, `||`, `|`, `&` and newline, outside quotes.
 *
 * When the command cannot be read with certainty (command substitution,
 * process substitution, a redirection into a file, a here-document or
 * here-string, a subshell, a line continuation, an unbalanced quote, ANSI-C
 * or locale quoting `$'..'` / `$"..", an unquoted comment `#`, a descriptor
 * redirection that is not a plain copy) the
 * result carries `doubt: true` and a single part: the whole text. A text
 * pattern must then never make the result looser.
 */

/** `>&2`, `2>&1`, `>&-`, `<&3`: a descriptor copy or close, followed by a blank, a separator or the end. */
const DESCRIPTOR_COPY = /^(\d+|-)(?=$|[\s;&|)])/

export interface SplitCommand {
  parts: string[]
  doubt: boolean
}

/** `onConcurrent` is called for a `|`, `|&` or `&` separator: the parts around it run at the same time. */
export function splitCompound(command: string, onConcurrent?: () => void): SplitCommand {
  const parts: string[] = []
  let current = ""
  let doubt = false
  let quote: "'" | '"' | undefined
  const push = (): void => {
    const trimmed = current.trim()
    if (trimmed !== "") parts.push(trimmed)
    current = ""
  }
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]!
    const next = command[i + 1]
    if (quote === "'") {
      if (c === "'") quote = undefined
      current += c
      continue
    }
    if (quote === '"') {
      if (c === "\\" && next !== undefined) {
        current += c + next
        i += 1
        continue
      }
      if (c === "`" || (c === "$" && next === "(")) doubt = true
      if (c === '"') quote = undefined
      current += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      current += c
      continue
    }
    if (c === "\\") {
      if (next === "\n" || next === undefined) doubt = true
      current += c + (next ?? "")
      i += 1
      continue
    }
    // ANSI-C and locale quoting change where a quote ends: the scan cannot follow them.
    if (c === "$" && (next === "'" || next === '"')) {
      doubt = true
      current += c
      continue
    }
    // A comment hides the rest of the line from the shell, and an apostrophe in it from this scan.
    if (c === "#" && (current === "" || /\s/.test(current[current.length - 1]!))) {
      doubt = true
      current += c
      continue
    }
    if (c === "`" || (c === "$" && next === "(") || ((c === "<" || c === ">") && next === "(")) {
      doubt = true
      current += c
      continue
    }
    if (c === "(" || c === ")") {
      doubt = true
      current += c
      continue
    }
    if (c === "<" && next === "<") {
      doubt = true
      current += c
      continue
    }
    if (c === ">" || (c === "<" && next === "&")) {
      // `>&2` and `2>&1` copy a descriptor; `>&2foo` and `>file` write a file.
      const dup = next === "&" && DESCRIPTOR_COPY.test(command.slice(i + 2))
      if (!dup) doubt = true
      current += c
      continue
    }
    if (c === "&" && next === ">") {
      doubt = true
      current += c
      continue
    }
    if (c === ";" || c === "\n") {
      push()
      continue
    }
    if (c === "&" || c === "|") {
      // `2>&1` was kept whole above; here `&&`, `||`, `|&`, `|` and `&` all separate.
      if (c === "&" && (command[i - 1] === ">" || command[i - 1] === "<")) {
        current += c
        continue
      }
      if (next !== c) onConcurrent?.()
      if (next === c || (c === "|" && next === "&")) i += 1
      push()
      continue
    }
    current += c
  }
  if (quote !== undefined) doubt = true
  push()
  if (doubt) return { parts: [command.trim()], doubt: true }
  return { parts: parts.length > 0 ? parts : [""], doubt: false }
}
