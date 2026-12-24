/**
 * The other commands a command line runs, read out of how the line is written (quotes, substitutions, launchers in front, a command
 * given to a shell as a string). A rule of `deny` or `ask` is also matched against these texts; an `allow` never is: it recognises
 * nothing more than the text as written. `splitCompound` is not used here and is not changed: what an `allow` relies on stays as it was.
 *
 * Tables follow the BSD tools on macOS (`man env nice xargs caffeinate`) and the common GNU ones (`timeout`, `stdbuf`, `ionice`, `setsid`
 * and the long options). A letter that exists in only one of them is read as the tool that has it.
 */

/**
 * `doubtful`: the text could not be read with certainty, so what it finds is a question for a person, never a refusal.
 */
export interface CommandReading {
  text: string
  doubtful: boolean
  /** What was set aside to get here, for the explanation (`sudo > bash -c`). Empty when only the way the program is written changed. */
  via: string
}

/** Bounds: a longer line, a deeper nesting or more readings than this is read as doubtful, never skipped. */
/** `work`: the total text the readings of one line may produce, however they are reached; past it the rest is read leniently, once. */
export const READING_LIMITS = { chars: 16_384, depth: 4, readings: 256, reserve: 256, launchers: 8, work: 131_072 } as const

// ── A shell line read into its simple commands ──────────────────────────────────────────────────

interface ScanCommand {
  words: string[]
  /** The text of the here-documents given to this command as its input. */
  bodies: string[]
}
interface Scan {
  commands: ScanCommand[]
  /** A quote, a substitution or a nesting that could not be followed to its end. */
  uncertain: boolean
  /** Where a `)` or a backtick that was waited for was found. */
  end: number
}

/** Words that only introduce a command: the command is the next word. */
const PREFIX_WORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{"])
/** Words that only close a construct, with nothing to run. */
const CLOSING_WORDS: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"])
/** What a substitution leaves in a word: its value is not known, and it expands. */
const SUBSTITUTED = "$_"

/** The simple commands of a line, with the ones inside substitutions and subshells. Linear in the length of the line: each character is read by one frame. */
function scanShell(text: string, start: number, closer: ")" | "`" | undefined, depth: number): Scan {
  const commands: ScanCommand[] = []
  let uncertain = false
  if (depth > READING_LIMITS.depth) return { commands, uncertain: true, end: text.length }
  let i = start
  let cmd: ScanCommand = { words: [], bodies: [] }
  let cur = ""
  let inWord = false
  let quoted = false
  /** What the next word is: the target of a redirection (`skip`), or the delimiter of a here-document. */
  let next: "skip" | "here" | { strip: boolean } | undefined
  const pending: { cmd: ScanCommand; delim: string; quoted: boolean; strip: boolean }[] = []
  let parens = 0
  let inTest = false
  let cases = 0
  let inPattern = false

  const absorb = (r: Scan): number => {
    commands.push(...r.commands)
    if (r.uncertain) uncertain = true
    return r.end
  }
  const endWord = (): void => {
    if (!inWord) return
    const w = cur
    const wasQuoted = quoted
    cur = ""
    inWord = false
    quoted = false
    if (next !== undefined) {
      if (next === "here") cmd.bodies.push(w)
      else if (next !== "skip") pending.push({ cmd, delim: w, quoted: wasQuoted, strip: next.strip })
      next = undefined
      return
    }
    if (inPattern) {
      if (w === "esac" && !wasQuoted) { inPattern = false; cases -= 1 }
      return
    }
    if (inTest) {
      if (w === "]]" && !wasQuoted) inTest = false
      else cmd.words.push(w)
      return
    }
    if (cmd.words.length === 0 && !wasQuoted) {
      if (PREFIX_WORDS.has(w) || CLOSING_WORDS.has(w)) {
        if (w === "esac" && cases > 0) cases -= 1
        return
      }
      if (w === "[[") { inTest = true; return }
    }
    if (cmd.words[0] === "case" && !wasQuoted && w === "in" && cmd.words.length >= 2) {
      cases += 1
      inPattern = true
      cmd = { words: [], bodies: [] }
      return
    }
    cmd.words.push(w)
  }
  const endCommand = (): void => {
    endWord()
    if (cmd.words.length > 0) commands.push(cmd)
    cmd = { words: [], bodies: [] }
    next = undefined
  }
  /** The delimiter line of each here-document asked for on the line that just ended, and what is read of its body. */
  const heredocs = (from: number): number => {
    let at = from
    for (const h of pending.splice(0)) {
      const bodyStart = at
      let bodyEnd = text.length
      let after = text.length
      while (at < text.length) {
        const nl = text.indexOf("\n", at)
        const lineEnd = nl < 0 ? text.length : nl
        const line = text.slice(at, lineEnd)
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) { bodyEnd = at; after = nl < 0 ? text.length : nl + 1; break }
        at = nl < 0 ? text.length : nl + 1
      }
      at = after
      const body = text.slice(bodyStart, bodyEnd)
      h.cmd.bodies.push(body)
      if (h.quoted) continue
      // An unquoted delimiter: the body is text, except for the substitutions in it.
      for (let k = 0; k < body.length;) {
        if (body[k] === "\\") k += 2
        else if (body.startsWith("$(", k) && !body.startsWith("$((", k)) k = absorb(scanShell(body, k + 2, ")", depth + 1))
        else if (body[k] === "`") k = absorb(scanShell(body, k + 1, "`", depth + 1))
        else k += 1
      }
    }
    return at
  }
  const substitution = (open: number): number => {
    // `$((` is arithmetic: no command in it, only the parentheses to balance.
    if (text.startsWith("$((", open)) {
      let level = 0
      let k = open + 1
      for (; k < text.length; k += 1) {
        if (text[k] === "(") level += 1
        else if (text[k] === ")") { level -= 1; if (level === 0) break }
      }
      if (k >= text.length) uncertain = true
      cur += SUBSTITUTED
      inWord = true
      return k + 1
    }
    const end = absorb(scanShell(text, open + 2, ")", depth + 1))
    cur += SUBSTITUTED
    inWord = true
    return end
  }
  const redirect = (at: number, length: number): number => {
    const op = text.slice(at, at + length)
    next = op === "<<<" ? "here" : op === "<<" || op === "<<-" ? { strip: op === "<<-" } : "skip"
    return at + length
  }

  while (i < text.length) {
    const c = text[i]!
    if (c === "\n") {
      endCommand()
      i = heredocs(i + 1)
      continue
    }
    if (c === " " || c === "\t" || c === "\r") { endWord(); i += 1; continue }
    if (c === "\\") {
      const n = text[i + 1]
      if (n === undefined) { uncertain = true; i += 1; continue }
      if (n === "\n") { i += 2; continue }
      cur += n
      inWord = true
      quoted = true
      i += 2
      continue
    }
    if (c === "'") {
      const close = text.indexOf("'", i + 1)
      inWord = true
      quoted = true
      if (close < 0) { uncertain = true; cur += text.slice(i + 1); i = text.length; continue }
      cur += text.slice(i + 1, close)
      i = close + 1
      continue
    }
    if (c === '"') {
      inWord = true
      quoted = true
      i += 1
      let closed = false
      while (i < text.length) {
        const d = text[i]!
        if (d === '"') { closed = true; i += 1; break }
        if (d === "\\") {
          const n = text[i + 1]
          if (n === undefined) { i += 1; break }
          cur += n === '"' || n === "\\" || n === "$" || n === "`" ? n : d + n
          i += 2
        } else if (d === "$" && text[i + 1] === "(") i = substitution(i)
        else if (d === "`") { i = absorb(scanShell(text, i + 1, "`", depth + 1)); cur += SUBSTITUTED }
        else { cur += d; i += 1 }
      }
      if (!closed) uncertain = true
      continue
    }
    if (c === "$") {
      const n = text[i + 1]
      if (n === "(") { i = substitution(i); continue }
      if (n === "'") {
        // `$'…'`: escapes are resolved by the shell, so the value is not known (kept raw, and it expands).
        let k = i + 2
        while (k < text.length && text[k] !== "'") k += text[k] === "\\" ? 2 : 1
        if (k >= text.length) uncertain = true
        cur += text.slice(i, k + 1)
        inWord = true
        quoted = true
        i = k + 1
        continue
      }
      cur += c
      inWord = true
      i += 1
      continue
    }
    if (c === "`") {
      if (closer === "`") { endCommand(); return { commands, uncertain, end: i + 1 } }
      i = absorb(scanShell(text, i + 1, "`", depth + 1))
      cur += SUBSTITUTED
      inWord = true
      continue
    }
    if (c === "#" && !inWord) {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (inTest) { cur += c; inWord = true; i += 1; continue }
    if (c === ";") {
      endCommand()
      i += 1
      if (cases > 0 && (text[i] === ";" || text[i] === "&")) {
        i += text[i] === ";" && text[i + 1] === "&" ? 2 : 1
        inPattern = true
      }
      continue
    }
    if (c === "&") {
      if (text[i + 1] === ">") {
        endWord()
        i = redirect(i, text[i + 2] === ">" ? 3 : 2)
        continue
      }
      endCommand()
      i += text[i + 1] === "&" ? 2 : 1
      continue
    }
    if (c === "|") {
      if (inPattern) { i += 1; continue }
      endCommand()
      i += text[i + 1] === "|" || text[i + 1] === "&" ? 2 : 1
      continue
    }
    if (c === "<" || c === ">") {
      // A number right before the operator is the file descriptor, not a word.
      if (inWord && !quoted && /^\d+$/.test(cur)) { cur = ""; inWord = false } else endWord()
      if (text[i + 1] === "(") {
        i = absorb(scanShell(text, i + 2, ")", depth + 1))
        cur += SUBSTITUTED
        inWord = true
        continue
      }
      const three = text.slice(i, i + 3)
      const two = text.slice(i, i + 2)
      const length = three === "<<-" || three === "<<<" ? 3 : two === "<<" || two === ">>" || two === ">&" || two === "<&" || two === ">|" || two === "<>" ? 2 : 1
      i = redirect(i, length)
      continue
    }
    if (c === "(") {
      endWord()
      if (inPattern) { i += 1; continue }
      // `name() {`: a function being defined runs nothing.
      const defined = cmd.words.length === 1 && /^\s*\)/.exec(text.slice(i + 1, i + 40))
      if (defined) { cmd = { words: [], bodies: [] }; i += 1 + defined[0].length; continue }
      endCommand()
      parens += 1
      i += 1
      continue
    }
    if (c === ")") {
      if (inPattern) { endWord(); inPattern = false; i += 1; continue }
      if (closer === ")" && parens === 0) { endCommand(); return { commands, uncertain, end: i + 1 } }
      endCommand()
      if (parens > 0) parens -= 1
      i += 1
      continue
    }
    cur += c
    inWord = true
    i += 1
  }
  endCommand()
  if (closer !== undefined) uncertain = true
  return { commands, uncertain, end: text.length }
}

// ── What only carries a command ─────────────────────────────────────────────────────────────────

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
  /** Short options that only look something up (`command -v rm`, `sudo -l`): no command is run. */
  lookup?: string
  /** Long options that only look something up. */
  longLookup?: readonly string[]
}

const LAUNCHERS: ReadonlyMap<string, LauncherSpec> = new Map<string, LauncherSpec>([
  ["sudo", { value: "ughpCTrtUDR", flag: "AbEeHiKklnPSsVvB", shellFlag: "si", lookup: "lvVK", longValue: ["user", "group", "host", "prompt", "chdir", "role", "type", "close-from", "other-user", "command-timeout"], longFlag: ["askpass", "background", "preserve-env", "login", "non-interactive", "shell", "stdin", "reset-timestamp", "remove-timestamp", "set-home", "preserve-groups", "bell"], longLookup: ["list", "validate", "version", "help"] }],
  ["doas", { value: "uC", flag: "nsL" }],
  ["env", { value: "uCPS", flag: "i0v", splitValue: "S", longValue: ["unset", "chdir", "split-string"], longFlag: ["ignore-environment", "null", "debug"] }],
  ["time", { value: "fo", flag: "pvalV", longValue: ["format", "output"], longFlag: ["portability", "verbose", "append"] }],
  ["nohup", { value: "", flag: "" }],
  ["command", { value: "", flag: "p", lookup: "vV" }],
  ["exec", { value: "a", flag: "cl" }],
  ["builtin", { value: "", flag: "" }],
  ["setsid", { value: "", flag: "cfw", longFlag: ["ctty", "fork", "wait"] }],
  ["nice", { value: "n", flag: "", longValue: ["adjustment"] }],
  ["ionice", { value: "cnpPu", flag: "t", longValue: ["class", "classdata", "pid", "pgid", "uid"], longFlag: ["ignore"] }],
  ["timeout", { value: "sk", flag: "v", positional: 1, longValue: ["signal", "kill-after"], longFlag: ["foreground", "preserve-status", "verbose"] }],
  ["stdbuf", { value: "ioe", flag: "", longValue: ["input", "output", "error"] }],
  ["xargs", { value: "IniPLsdEaJRS", flag: "0rtpxo", longValue: ["replace", "max-args", "max-procs", "max-lines", "max-chars", "delimiter", "eof", "arg-file"], longFlag: ["null", "no-run-if-empty", "verbose", "interactive", "exit", "open-tty"] }],
  ["caffeinate", { value: "tw", flag: "dimsu" }],
])

/** Programs with options that come before the subcommand (`git -C dir push`): the same line without them is also read. */
interface ProgramSpec {
  value: readonly string[]
  flag: readonly string[]
}
const PROGRAMS: ReadonlyMap<string, ProgramSpec> = new Map<string, ProgramSpec>([
  ["git", { value: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"], flag: ["--no-pager", "-p", "--paginate", "-P", "--bare", "--no-replace-objects", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-advice"] }],
  ["pnpm", { value: ["-C", "--dir", "--filter", "-F", "--workspace-dir", "--reporter", "--loglevel"], flag: ["-w", "--workspace-root", "-r", "--recursive", "-s", "--silent", "--color", "--no-color", "--if-present", "--stream", "--aggregate-output", "--no-bail", "--parallel", "--sequential", "--fail-if-no-match"] }],
  ["npm", { value: ["--prefix", "-C", "--workspace", "-w", "--registry", "--userconfig", "--loglevel"], flag: ["-g", "--global", "-s", "--silent", "--no-color", "--json", "-f", "--force", "--ignore-scripts"] }],
  ["gh", { value: ["-R", "--repo", "--hostname"], flag: [] }],
  ["docker", { value: ["-H", "--host", "-c", "--context", "-l", "--log-level", "--config"], flag: ["-D", "--debug", "--tls", "--tlsverify"] }],
  ["kubectl", { value: ["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server", "--as", "--token"], flag: [] }],
])

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

const quoteWord = (w: string): string => (/[\s'"\\]/.test(w) || w === "" ? `'${w.replace(/'/g, "'\\''")}'` : w)
const baseName = (w: string): string => w.slice(w.lastIndexOf("/") + 1)
/** A program name that expands before it is found: its value is not the text. Only the last segment counts: `~/bin/rm` runs a program called `rm`. */
const expands = (w: string): boolean => w !== "[" && /[$`*?[\]{}~]/.test(w)

type Consumed = { rest: string[]; shell?: string; split?: string; lookup?: true } | "unknown"

/** The words of a launcher's own options and positionals consumed; `unknown` when one of them is not known (its value, if any, cannot be told from the command). */
function consumeLauncher(words: string[], spec: LauncherSpec): Consumed {
  let i = 0
  let shell = false
  let lookup = false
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
      if (spec.longLookup?.includes(name)) { lookup = true; i += 1; continue }
      return "unknown"
    }
    if (w.startsWith("-") && w.length > 1) {
      let used = 1
      for (let k = 1; k < w.length; k += 1) {
        const ch = w[k]!
        if (spec.lookup?.includes(ch)) { lookup = true; continue }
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
  return { rest, ...(shell ? { shell: rest.join(" ") } : {}), ...(split !== undefined ? { split } : {}), ...(lookup ? { lookup: true as const } : {}) }
}

/**
 * The command string a shell is given with `-c` (`-c`, `-lc`, `-euo pipefail -c`...), or `undefined` when it runs a script or reads stdin.
 * Options that take a value (`-o name`, `-O name`, `--rcfile file`) are stepped over.
 */
function shellCommandString(args: string[]): string | undefined {
  let sawC = false
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]!
    if (w === "--") return sawC ? args[i + 1] : undefined
    if (w === "--rcfile" || w === "--init-file") { i += 1; continue }
    if (w.startsWith("--")) continue
    if (w.startsWith("-") || w.startsWith("+")) {
      if (w.includes("c") && w[0] === "-") sawC = true
      // `-o`/`-O` in a cluster take the next word as their value; `+o` too.
      for (const ch of w.slice(1)) if (ch === "o" || ch === "O") i += 1
      continue
    }
    return sawC ? w : undefined
  }
  return undefined
}

/** The words after a program's own global options, or `undefined` when there are none, or `"unknown"` when one of them is not known. */
function afterGlobals(words: string[], spec: ProgramSpec): string[] | "unknown" | undefined {
  let i = 1
  while (i < words.length && words[i]!.startsWith("-")) {
    const w = words[i]!
    const eq = w.indexOf("=")
    const name = eq > 0 && w.startsWith("--") ? w.slice(0, eq) : w
    if (spec.value.includes(name)) i += eq > 0 && w.startsWith("--") ? 1 : 2
    else if (spec.flag.includes(name)) i += 1
    // `-C/repo` and `-Cdir`: a short option with its value attached.
    else if (/^-[A-Za-z]./.test(w) && spec.value.includes(w.slice(0, 2))) i += 1
    else return "unknown"
  }
  return i === 1 ? undefined : [words[0]!, ...words.slice(i)]
}

/**
 * The texts, other than the parts themselves, a command line is also read as. Pure, linear in the length of the line, bounded by
 * `READING_LIMITS`: what goes beyond a bound is read leniently and is doubtful. Never throws: whatever goes wrong is read as doubtful.
 */
export function commandReadings(command: string, parts: readonly string[]): CommandReading[] {
  const out: CommandReading[] = []
  const seen = new Set<string>([...parts, command, command.trim()])
  let overflow = false
  // Past the bound the readings are not skipped: a reserve is kept for the lenient pass that reads what is left as doubtful.
  let limit: number = READING_LIMITS.readings
  let work = 0
  const spend = (n: number): boolean => { work += n; return work > READING_LIMITS.work }
  const add = (text: string, doubtful: boolean, via: string[]): void => {
    if (seen.has(text)) return
    if (spend(text.length)) { overflow = true; return }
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
  /** A line that could not be followed: cut where a command may start, quotes ignored, and every command found is doubtful. */
  const lenient = (text: string, via: string[], _depth: number): void => {
    if (spend(text.length)) { overflow = true; return }
    // Flat: the words are only looked at from each position on, nothing inside them is opened again.
    const depth = READING_LIMITS.depth + 1
    for (const piece of text.split(/[;&|\n()`]|\$\(/)) {
      const words = piece.trim().split(/\s+/).map(w => w.replace(/['"\\]/g, "")).filter(w => w !== "")
      if (words.length > 0) peel(words, true, via, depth)
    }
  }
  const sub = (text: string, doubtful: boolean, via: string[], depth: number): void => {
    if (spend(text.length)) { overflow = true; return }
    if (depth > READING_LIMITS.depth || text.length > READING_LIMITS.chars) return lenient(text.slice(0, READING_LIMITS.chars), via, READING_LIMITS.depth)
    commands(text, doubtful, via, depth)
  }
  function commands(text: string, doubtful: boolean, via: string[], depth: number): void {
    if (spend(text.length)) { overflow = true; return }
    const scan = scanShell(text, 0, undefined, 0)
    const uncertain = doubtful || scan.uncertain
    for (const c of scan.commands) {
      peel(c.words, uncertain, via, depth)
      // What is given to a shell as its input is a script.
      if (c.bodies.length > 0 && c.words.some(w => SHELLS.has(baseName(w)))) for (const b of c.bodies) sub(b, uncertain, [...via, "here-document"], depth + 1)
    }
    if (scan.uncertain) lenient(text, via, depth)
  }
  function peel(given: string[], doubtful: boolean, via: string[], depth: number): void {
    let words = given
    const here = [...via]
    if (depth > READING_LIMITS.depth) return anywhere(words, here)
    for (let step = 0; step < READING_LIMITS.launchers; step += 1) {
      let i = 0
      while (i < words.length && ASSIGNMENT.test(words[i]!)) i += 1
      words = words.slice(i)
      if (words.length === 0) return
      // A program that expands is not a name: its value is unknown.
      if (expands(baseName(words[0]!))) { anywhere(words, here); return }
      emit(words, doubtful, here)
      const name = baseName(words[0]!)
      const program = PROGRAMS.get(name)
      if (program !== undefined) {
        const stripped = afterGlobals(words, program)
        if (stripped === "unknown") for (let k = 1; k < Math.min(words.length, 8); k += 1) { if (!words[k]!.startsWith("-")) emit([words[0]!, ...words.slice(k)], true, here) }
        else if (stripped !== undefined) emit(stripped, doubtful, here)
      }
      const spec = LAUNCHERS.get(name)
      if (spec !== undefined) {
        const taken = consumeLauncher(words.slice(1), spec)
        here.push(name)
        if (taken === "unknown") { anywhere(words.slice(1), here); return }
        if (taken.lookup === true) return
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
  try {
    if (command.length > READING_LIMITS.chars) lenient(command, [], READING_LIMITS.depth)
    else commands(command, false, [], 0)
    if (overflow) {
      // One last flat pass over the line itself, not charged to the budget: what was skipped is read as doubtful, never left out.
      limit = READING_LIMITS.readings + READING_LIMITS.reserve
      work = 0
      lenient(command.slice(0, READING_LIMITS.chars), ["too many readings"], READING_LIMITS.depth)
    }
  } catch {
    // A reading that cannot be made is not a reason to fail the answer: what the line is cannot be told, so it is read leniently.
    try { lenient(command.slice(0, READING_LIMITS.chars), ["unreadable"], READING_LIMITS.depth) } catch { /* nothing more can be read */ }
  }
  return out
}
