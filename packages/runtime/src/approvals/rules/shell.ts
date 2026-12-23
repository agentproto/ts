/**
 * Compound shell commands (AIP-7 §Rules, "Compound commands"): split at the
 * separators `;`, `&&`, `||`, `|`, `&` and newline, outside quotes.
 *
 * When the command cannot be read with certainty (command substitution,
 * process substitution, a redirection into a file, a here-document or
 * here-string, a subshell, a line continuation, an unbalanced quote) the
 * result carries `doubt: true` and a single part: the whole text. A text
 * pattern must then never make the result looser.
 */

export interface SplitCommand {
  parts: string[]
  doubt: boolean
}

export function splitCompound(command: string): SplitCommand {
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
    if (c === ">") {
      // `>&2` and `2>&1` duplicate a descriptor; anything else writes a file.
      const dup = next === "&" && /[\d-]/.test(command[i + 2] ?? "")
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
      if (command[i - 1] === ">" ) {
        current += c
        continue
      }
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
