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

// ── The commands a part really runs ──────────────────────────────────────────────────────────────

/**
 * Another text a command line can be read as: the command a part really runs once what only carries it is set aside (a launcher in front,
 * an assignment in front, the way the program is named, a command given to a shell as a string). A rule of `deny` or `ask` is also matched
 * against these texts; an `allow` never is: it recognises nothing more than the text as written. `doubtful`: the text could not be
 * split with certainty, so what it finds is a question for a person, never a refusal.
 */
export interface CommandReading {
  text: string
  doubtful: boolean
  /** What was set aside to get here, for the explanation (`sudo > bash -c`). Empty when only the way the program is written changed. */
  via: string
}

/** Bounds: a longer line, a deeper nesting or more readings than this is read as doubtful, never skipped. */
export const READING_LIMITS = { chars: 16_384, depth: 4, readings: 256, reserve: 256, launchers: 8 } as const

interface LauncherSpec {
  /** Short options that take a value, one letter each (`-u root`, `-uroot`). */
  value: string
  /** Short options that take none. */
  flag: string
  /** Long options that take a value (`--user root`, `--user=root`). */
  longValue?: readonly string[]
  /** Long options that take none. */
  longFlag?: readonly string[]
  /** Words after the options that belong to the launcher, not to the command (`timeout 5 cmd`). */
  positional?: number
  /** A short option whose value is itself a command line. */
  splitValue?: string
  /** Short options that make the rest a command line given to a shell. */
  shellFlag?: string
}

const LAUNCHERS: Record<string, LauncherSpec> = {
  sudo: { value: "ughpCTrtUDR", flag: "AbEeHiKklnPSsVvB", shellFlag: "si", longValue: ["user", "group", "host", "prompt", "chdir", "role", "type", "close-from", "other-user", "command-timeout"], longFlag: ["askpass", "background", "preserve-env", "login", "non-interactive", "shell", "stdin", "reset-timestamp", "remove-timestamp", "set-home", "list", "validate", "version", "help", "preserve-groups", "bell"] },
  doas: { value: "uC", flag: "nsL" },
  env: { value: "uC", flag: "i0v", splitValue: "S", longValue: ["unset", "chdir", "split-string"], longFlag: ["ignore-environment", "null", "debug"] },
  time: { value: "fo", flag: "pvalV", longValue: ["format", "output"], longFlag: ["portability", "verbose", "append"] },
  nohup: { value: "", flag: "" },
  command: { value: "", flag: "p" },
  exec: { value: "a", flag: "cl" },
  builtin: { value: "", flag: "" },
  setsid: { value: "", flag: "cfw", longFlag: ["ctty", "fork", "wait"] },
  nice: { value: "n", flag: "", longValue: ["adjustment"] },
  ionice: { value: "cnpPu", flag: "t", longValue: ["class", "classdata", "pid", "pgid", "uid"], longFlag: ["ignore"] },
  timeout: { value: "sk", flag: "v", positional: 1, longValue: ["signal", "kill-after"], longFlag: ["foreground", "preserve-status", "verbose"] },
  stdbuf: { value: "ioe", flag: "", longValue: ["input", "output", "error"] },
  xargs: { value: "IniPLsdEaJRS", flag: "0rtpxo", longValue: ["replace", "max-args", "max-procs", "max-lines", "max-chars", "delimiter", "eof", "arg-file"], longFlag: ["null", "no-run-if-empty", "verbose", "interactive", "exit", "open-tty"] },
  caffeinate: { value: "tw", flag: "dimsu" },
}
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const REDIRECTION = /^\d*[<>]/

/** The words of one part as a POSIX shell reads them (quotes and escapes resolved), or `undefined` when they cannot be known with certainty. */
export function shellWords(part: string): string[] | undefined {
  const words: string[] = []
  let cur = ""
  let inWord = false
  let quote: "'" | '"' | undefined
  for (let i = 0; i < part.length; i += 1) {
    const c = part[i]!
    if (quote === "'") {
      if (c === "'") quote = undefined
      else cur += c
      continue
    }
    if (quote === '"') {
      if (c === "\\") {
        const next = part[i + 1]
        if (next === undefined) return undefined
        if (next === '"' || next === "\\" || next === "$" || next === "`") cur += next
        else cur += c + next
        i += 1
      } else if (c === '"') quote = undefined
      else cur += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      inWord = true
      continue
    }
    if (c === "\\") {
      const next = part[i + 1]
      if (next === undefined || next === "\n") return undefined
      cur += next
      inWord = true
      i += 1
      continue
    }
    if (/\s/.test(c)) {
      if (inWord) words.push(cur)
      cur = ""
      inWord = false
      continue
    }
    cur += c
    inWord = true
  }
  if (quote !== undefined) return undefined
  if (inWord) words.push(cur)
  return words
}

const quoteWord = (w: string): string => (/[\s'"\\]/.test(w) || w === "" ? `'${w.replace(/'/g, "'\\''")}'` : w)
const baseName = (w: string): string => w.slice(w.lastIndexOf("/") + 1)
/** A head that expands before the program is found: its value is not the text. */
const expands = (w: string): boolean => /[$`*?[\]{}~]/.test(w)

type Consumed = { rest: string[]; shell?: string; split?: string } | "unknown"

/** The words of a launcher's own options and positionals consumed; `unknown` when one of them is not known (its value, if any, cannot be told from the command). */
function consumeLauncher(words: string[], spec: LauncherSpec): Consumed {
  let i = 0
  let shell = false
  let split: string | undefined
  let positional = spec.positional ?? 0
  while (i < words.length) {
    const w = words[i]!
    if (w === "--") { i += 1; break }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=")
      const name = w.slice(2, eq < 0 ? undefined : eq)
      if (spec.longValue?.includes(name)) { i += eq < 0 ? 2 : 1; continue }
      if (spec.longFlag?.includes(name)) { i += 1; continue }
      return "unknown"
    }
    if (w.startsWith("-") && w.length > 1) {
      let k = 1
      let used = 1
      for (; k < w.length; k += 1) {
        const ch = w[k]!
        if (spec.flag.includes(ch)) { if (spec.shellFlag?.includes(ch)) shell = true; continue }
        if (spec.value.includes(ch)) {
          const attached = w.slice(k + 1)
          const value = attached !== "" ? attached : words[i + 1]
          if (attached === "") used = 2
          if (value === undefined) return "unknown"
          if (spec.splitValue?.includes(ch)) split = value
          break
        }
        return /^-\d+$/.test(w) && spec.value.includes("n") ? { rest: words.slice(i + 1) } : "unknown"
      }
      i += used
      continue
    }
    if (positional > 0) { positional -= 1; i += 1; continue }
    break
  }
  const rest = words.slice(i)
  return { rest, ...(shell ? { shell: rest.join(" ") } : {}), ...(split !== undefined ? { split } : {}) }
}

/** The command string a shell is given with `-c` (`-c`, `-lc`, `-ec`...), or `undefined` when it runs a script or reads stdin. */
function shellCommandString(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]!
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) return args[i + 1]
    if (w === "-o" || w === "+o") { i += 1; continue }
    if (w.startsWith("-") || w.startsWith("+")) continue
    return undefined
  }
  return undefined
}

/**
 * The texts, other than the parts themselves, a command line is also read as. Pure, linear in the length of the line, bounded by
 * `READING_LIMITS`: what goes beyond a bound is read leniently and is doubtful.
 */
export function commandReadings(command: string, split: SplitCommand): CommandReading[] {
  const out: CommandReading[] = []
  const seen = new Set<string>([...split.parts, command, command.trim()])
  let overflow = false
  // Past the bound the readings are not skipped: a reserve is kept for the lenient pass that reads what is left as doubtful.
  let limit: number = READING_LIMITS.readings
  const add = (text: string, doubtful: boolean, via: string[]): void => {
    if (seen.has(text)) return
    if (out.length >= limit) { overflow = true; return }
    seen.add(text)
    out.push({ text, doubtful, via: via.join(" > ") })
  }
  /** Every text a program and its words are read as: the program named by its last path segment, and the bare command also with its trailing space (`cmd *` matches it in Claude Code). */
  const emit = (words: string[], doubtful: boolean, via: string[]): void => {
    const name = baseName(words[0]!)
    if (name === "") return
    const text = [name, ...words.slice(1).map(quoteWord)].join(" ")
    add(text, doubtful, via)
    if (words.length === 1) add(`${text} `, doubtful, via)
  }
  /** Anything that may be the command: from each word on. The way out of a launcher whose options are not known. */
  const anywhere = (words: string[], via: string[]): void => {
    for (let i = 0; i < Math.min(words.length, READING_LIMITS.launchers * 2); i += 1) if (words[i] !== "" && !words[i]!.startsWith("-")) emit(words.slice(i), true, via)
  }
  const lenient = (text: string, via: string[], depth: number): void => {
    for (const piece of text.split(/[;&|\n()`]|\$\(/)) {
      const words = piece.trim().split(/\s+/).map(w => w.replace(/['"\\]/g, "")).filter(w => w !== "")
      if (words.length > 0) peel(words, true, via, depth)
    }
  }
  const sub = (text: string, doubtful: boolean, via: string[], depth: number): void => {
    if (depth > READING_LIMITS.depth) return lenient(text, via, READING_LIMITS.depth)
    const inner = splitCompound(text)
    if (inner.doubt) return lenient(text, via, depth)
    for (const part of inner.parts) {
      const words = shellWords(part)
      if (words === undefined) lenient(part, via, depth)
      else peel(words, doubtful, via, depth)
    }
  }
  function peel(given: string[], doubtful: boolean, via: string[], depth: number): void {
    let words = given
    const here = [...via]
    for (let step = 0; step < READING_LIMITS.launchers; step += 1) {
      let i = 0
      while (i < words.length && (ASSIGNMENT.test(words[i]!) || REDIRECTION.test(words[i]!))) i += 1
      words = words.slice(i)
      if (words.length === 0) return
      // A head that expands is not a name: its value is unknown.
      if (expands(words[0]!)) { anywhere(words, here); return }
      emit(words, doubtful, here)
      const name = baseName(words[0]!)
      const spec = LAUNCHERS[name]
      if (spec !== undefined) {
        const taken = consumeLauncher(words.slice(1), spec)
        here.push(name)
        if (taken === "unknown") { anywhere(words.slice(1), here); return }
        if (taken.shell !== undefined) { sub(taken.shell, doubtful, here, depth + 1); return }
        if (taken.split !== undefined) sub(taken.split, doubtful, here, depth + 1)
        words = taken.rest
        continue
      }
      if (SHELLS.has(name)) {
        const text = shellCommandString(words.slice(1))
        if (text !== undefined) sub(text, doubtful, [...here, `${name} -c`], depth + 1)
        return
      }
      if (name === "eval") { sub(words.slice(1).join(" "), doubtful, [...here, "eval"], depth + 1); return }
      if (name === "find") {
        for (let k = 1; k < words.length; k += 1) {
          if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[k]!)) continue
          let end = k + 1
          while (end < words.length && words[end] !== ";" && words[end] !== "+") end += 1
          peel(words.slice(k + 1, end), doubtful, [...here, "find -exec"], depth + 1)
          k = end
        }
      }
      return
    }
    // Launchers all the way down: past the bound, whatever follows may be the command.
    anywhere(words, here)
  }
  if (command.length > READING_LIMITS.chars) lenient(command, [], READING_LIMITS.depth)
  else if (split.doubt) lenient(command, [], 0)
  else {
    for (const part of split.parts) {
      const words = shellWords(part)
      if (words === undefined) lenient(part, [], 0)
      else peel(words, false, [], 0)
    }
  }
  if (overflow) {
    limit = READING_LIMITS.readings + READING_LIMITS.reserve
    lenient(command.slice(0, READING_LIMITS.chars), ["too many readings"], READING_LIMITS.depth)
  }
  return out
}
