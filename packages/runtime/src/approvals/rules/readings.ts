/**
 * The other commands a command line runs, read out of how the line is written (quotes, substitutions, launchers in front, a command
 * given to a shell as a string). A rule of `deny`, `ask` or `notify` is also matched against these texts; an `allow` never is: it recognises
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
  /**
   * Set when the part could not be read with certainty (an option no table establishes, an ambiguous prefix, a bound reached). It does not say where a command is: it keeps
   * the line as written and its words once the quotes are removed, and a rule plays on it, as a question, when the program it names appears anywhere in either.
   */
  uncertain?: { raw: string; words: string; nameHidden: boolean }
  /** What was set aside to get here, for the explanation (`sudo > bash -c`). Empty when only the way the program is written changed. */
  via: string
}

/** The opening of an ANSI-C quote (`$'`), with quotes and backslashes between the dollar and the quote (`$\\'`, `$"'"'`): what follows it is not decoded when a bound stops the careful reading. */
const ANSI_C_OPENING = /\$[\\"']*'/

/** Bounds: a longer line, a deeper nesting or more readings than this is read as doubtful, never skipped. */
/** `work`: the total text the readings of one line may produce, however they are reached; past it the rest is read leniently, once. */
export const READING_LIMITS = { chars: 16_384, depth: 4, readings: 256, reserve: 256, launchers: 8, work: 131_072, hard: 1_048_576, heads: 1024 } as const

// ── A shell line read into its simple commands ──────────────────────────────────────────────────

/** What the searches for the end of an arithmetic expansion may still look at, for the line being read (reset by `commandReadings`). */
let arithLeft = 0

interface ScanCommand {
  words: string[]
  /** The text of the here-documents given to this command as its input. */
  bodies: string[]
  /** `time` and the options it took (`-p`, `--`), when the command was written after the reserved word `time`: the command itself starts after them. */
  time?: string[]
  /** `time` was seen and nothing but its options and `!` since: the next word still starts the command. */
  timeOpen?: boolean
}
interface Scan {
  commands: ScanCommand[]
  /** A quote, a substitution or a nesting that could not be followed to its end. */
  uncertain: boolean
  /** Where a `)` or a backtick that was waited for was found. */
  end: number
  /** For a `${ … }`: its closing `}` was found. */
  closed?: boolean
}

/** Words that only introduce a command: the command is the next word. */
const PREFIX_WORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "coproc"])
/** Words that declare variables: what follows is names and values. */
const DECLARERS: ReadonlySet<string> = new Set(["declare", "local", "typeset", "readonly", "export"])
/** Words that only close a construct, with nothing to run. */
const CLOSING_WORDS: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"])
/** What a substitution leaves in a word: its value is not known, and it expands. */
const SUBSTITUTED = "$_"

const ANSI_ESCAPES: Readonly<Record<string, string>> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" }

/** The text of a `$'…'` word with its escapes resolved (`\n`, `\xHH`, `\NNN`, `\uHHHH`, `\UHHHHHHHH`); an unknown escape stays as written. */
function ansiC(body: string): string {
  let out = ""
  for (let k = 0; k < body.length; k += 1) {
    const ch = body[k]!
    if (ch !== "\\" || k + 1 >= body.length) { out += ch; continue }
    const n = body[k + 1]!
    const hex = n === "x" ? /^[0-9a-fA-F]{1,2}/.exec(body.slice(k + 2)) : n === "u" ? /^[0-9a-fA-F]{1,4}/.exec(body.slice(k + 2)) : n === "U" ? /^[0-9a-fA-F]{1,8}/.exec(body.slice(k + 2)) : null
    const oct = /^[0-7]{1,3}$/.test(n) ? /^[0-7]{1,3}/.exec(body.slice(k + 1)) : null
    if (hex) { out += String.fromCodePoint(Math.min(parseInt(hex[0], 16), 0x10ffff)); k += 1 + hex[0].length } else if (oct) { out += String.fromCharCode(parseInt(oct[0], 8) & 255); k += oct[0].length } else if (n in ANSI_ESCAPES) { out += ANSI_ESCAPES[n]; k += 1 } else out += ch
  }
  return out
}

/**
 * The index of the next character at or after `k`: a backslash before a newline is a line continuation (before a CR LF it is not: it protects the CR, and the newline ends the command), and the shell removes it before it recognises anything (a sign, a word, a keyword),
 * so it is no character. The one way the scanner moves on. Not applied inside single quotes or a comment, which are read to their own end.
 */
function nextAt(str: string, k: number): number {
  while (str[k] === "\\" && str[k + 1] === "\n") k += 2
  return k
}
/** The index after `token` when it is written at `k` with continuations allowed between its characters (`$\<newline>(`), or -1. */
function tokenAt(str: string, k: number, token: string): number {
  let at = nextAt(str, k)
  for (const ch of token) {
    if (str[at] !== ch) return -1
    at = nextAt(str, at + 1)
  }
  return at
}

/** The index of the next sign after blanks (spaces, tabs) and line continuations, however many; a real newline is not crossed. */
function afterBlanks(str: string, k: number): number {
  for (;;) {
    k = nextAt(str, k)
    if (str[k] === " " || str[k] === "\t") k += 1
    else return k
  }
}
/** The index of the character before `k`, line continuations skipped backwards (a backslash before a newline, the backslash not itself escaped). */
function prevAt(str: string, k: number): number {
  let j = k - 1
  while (j >= 1 && str[j] === "\n") {
    let n = 0
    while (j - 1 - n >= 0 && str[j - 1 - n] === "\\") n += 1
    if (n % 2 === 1) j -= 2
    else break
  }
  return j
}
/**
 * The blanks of a shell are the space and the tab (and the newline that separates commands). `\r`, `\f`, `\v` and the Unicode spaces are letters of a word:
 * no JavaScript `\s`, `trim` or `split(/\s/)` decides where a shell's word ends.
 */
const BLANKS = /[ \t\n]+/
const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\n"
/** The text without the blanks at both ends, by two walks over the ends (a pattern on `[ \t\n]+$` would try each run of blanks again from each of its characters). */
function shellTrim(s: string): string {
  let a = 0
  let b = s.length
  while (a < b && isBlank(s[a])) a += 1
  while (b > a && isBlank(s[b - 1])) b -= 1
  return s.slice(a, b)
}
/** What may stand right before the `#` that starts a comment: a blank, a newline or a metacharacter (`( ) ; & | < >`). */
const BEFORE_COMMENT = " \t\n();&|<>"
/**
 * The one place that says where a comment starts: a `#` that begins a word, that is, at the start of the text or right after a real blank, a newline or a
 * metacharacter that is not itself escaped, line continuations being removed first. Shared by the main reading, arrays and every other reader.
 */
function commentStartsAt(str: string, k: number, arrayFrom?: number): boolean {
  if (str[k] !== "#") return false
  const p = prevAt(str, k)
  if (p < 0) return true
  // In the elements of an array only a blank or a newline separates words (a metacharacter there is a syntax error): the first element follows the `(`.
  if (arrayFrom !== undefined && !" \t\n".includes(str[p]!)) return p < arrayFrom
  if (!BEFORE_COMMENT.includes(str[p]!)) return false
  let n = 0
  while (p - 1 - n >= 0 && str[p - 1 - n] === "\\") n += 1
  return n % 2 === 0
}
/** The `${` at `open` opens a command substitution without a subshell (bash 5.3: `${ cmd; }`, `${<newline>cmd; }`, `${| cmd; }`): the index of its first character, or -1. */
function funsubAt(str: string, open: number): number {
  const t = tokenAt(str, open, "${")
  if (t < 0) return -1
  const c = str[t]
  return c === " " || c === "\t" || c === "\n" ? t : c === "|" ? t + 1 : -1
}

/** Words that start a compound command, after the name of a `coproc` (`{`, `(`, `((` and `[[` are read by their signs). */
const COMPOUND_WORDS: readonly string[] = ["if", "while", "until", "for", "select", "case"]
/** Whether a compound command starts at the next sign after `k` (blanks and continuations skipped, no real newline crossed): then the word before it was the name of a `coproc`. */
function compoundAt(str: string, k: number): boolean {
  const at = afterBlanks(str, k)
  if (str[at] === "(" || tokenAt(str, at, "[[") >= 0) return true
  const brace = tokenAt(str, at, "{")
  if (brace >= 0) return str[brace] === " " || str[brace] === "\t" || str[brace] === "\n"
  return COMPOUND_WORDS.some(w => { const e = tokenAt(str, at, w); return e >= 0 && (e >= str.length || /[ \t\n;&|()<>]/.test(str[e]!)) })
}

/** Whether a line ends with an odd number of backslashes: the last one escapes the newline that follows. */
function oddBackslashes(line: string): boolean {
  let n = 0
  while (n < line.length && line[line.length - 1 - n] === "\\") n += 1
  return n % 2 === 1
}

/** The simple commands of a line, with the ones inside substitutions and subshells. Linear in the length of the line: each character is read by one frame. */
function scanShell(text: string, start: number, closer: ")" | "}" | undefined, depth: number): Scan {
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
  /** In `[[ … ]]`: the next word is the pattern of `=~`, which runs to a blank outside its parentheses. */
  let regexNext = false
  /** In `[[ … ]]`: the word being read is such a pattern, and how deep in its parentheses it is. */
  let regexWord = false
  let regexDepth = 0
  let cases = 0
  let inPattern = false
  /** Whether the word that comes is the name of a `coproc`. */
  let coprocNamed = false
  /** Closing a `${ … }`: where its `}` was found, and the `{ … }` groups opened inside it. */
  let closedAt: number | undefined
  let braces = 0
  /** `time` stays on the command that replaces `cmd` (a function, a `case`): a rule on `time` still sees it. */
  const fresh = (): ScanCommand => (cmd.time !== undefined ? { words: [], bodies: [], time: cmd.time } : { words: [], bodies: [] })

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
    // The words of `[[ … ]]` are operands, never a command; the substitutions in them were read where they stood.
    if (inTest) {
      if (w === "]]" && !wasQuoted && !regexWord) inTest = false
      regexWord = false
      regexNext = !wasQuoted && w === "=~"
      return
    }
    if (cmd.words.length === 0 && !wasQuoted) {
      if (PREFIX_WORDS.has(w) || CLOSING_WORDS.has(w)) {
        if (closer === "}" && closedAt === undefined) {
          if (w === "{") braces += 1
          else if (w === "}") { if (braces > 0) braces -= 1; else closedAt = i }
        }
        if (w !== "!") cmd.timeOpen = false
        if (w === "esac" && cases > 0) cases -= 1
        coprocNamed = w === "coproc"
        return
      }
      if (w === "[[") { inTest = true; return }
    }
    // `coproc NAME { … }`: the name is not a command either, however it is written (`'p'`, `p'q'`, `\p`).
    if (coprocNamed && cmd.words.length === 0) {
      coprocNamed = false
      if (compoundAt(text, i)) return
    }
    // `time`, unquoted and at the start of a command, is a reserved word: after it, its options and `!`, the command starts over (a keyword, `coproc` or `function` is then read as one).
    // The words are kept in front of the command it carries, so a rule written on `time` and a rule written on the command both play.
    if (!wasQuoted && cmd.words.length === 0) {
      if (w === "time") { cmd.time = [...(cmd.time ?? []), "time"]; cmd.timeOpen = true; return }
      if (cmd.timeOpen === true) {
        if (w === "-p" || w === "--") { cmd.time!.push(w); return }
        cmd.timeOpen = false
      }
    }
    if (cmd.words.length === 1 && cmd.words[0] === "function" && !wasQuoted) {
      cmd = fresh()
      return
    }
    if (cmd.words[0] === "case" && !wasQuoted && w === "in" && cmd.words.length >= 2) {
      cases += 1
      inPattern = true
      cmd = fresh()
      return
    }
    cmd.words.push(w)
  }
  /** Whether the word being read is the `esac` that closes a `case`: what comes right after it is then read as after any command. */
  const endsCase = (): boolean => {
    if (!inPattern || !inWord || quoted || cur !== "esac") return false
    endWord()
    return true
  }
  const endCommand = (): void => {
    endWord()
    if (cmd.words.length > 0 || cmd.time !== undefined) commands.push(cmd.time !== undefined ? { words: [...cmd.time, ...cmd.words], bodies: cmd.bodies } : cmd)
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
        let line = text.slice(at, nl < 0 ? text.length : nl)
        let next = nl < 0 ? text.length : nl + 1
        // Unquoted, the lines are joined at a continuation before the line is compared with the delimiter; quoted, nothing is joined.
        if (!h.quoted) {
          while (next < text.length && oddBackslashes(line)) {
            const more = text.indexOf("\n", next)
            line = line.slice(0, -1) + text.slice(next, more < 0 ? text.length : more)
            next = more < 0 ? text.length : more + 1
          }
        }
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) { bodyEnd = at; after = next; break }
        at = next
      }
      at = after
      const body = text.slice(bodyStart, bodyEnd)
      h.cmd.bodies.push(body)
      if (h.quoted) continue
      // An unquoted delimiter: the body is text, except for the substitutions in it.
      expansions(body, depth + 1)
    }
    return at
  }
  /**
   * The end of an arithmetic expansion `$(( … ))` or command `(( … ))` whose body starts at `from`: the index of the first `)` of the closing `))`, or -1
   * when the first parenthesis left open is not followed by another one: `$((cmd) ; cmd2)` is then a subshell inside a substitution, read as commands.
   */
  const arithmeticEnd = (str: string, from: number): { end: number; after: number } | undefined => {
    let level = 0
    for (let k = from; k < str.length; k += 1) {
      // A search that does not end where it began is bounded for the whole line, so a line of open parentheses is not searched again from each one.
      arithLeft -= 1
      if (arithLeft < 0) return undefined
      const ch = str[k]!
      if (ch === "\\") k += 1
      else if (ch === "'" || ch === "`") { const close = str.indexOf(ch, k + 1); if (close < 0) return undefined; k = close }
      else if (ch === '"') { k = skipDouble(str, k + 1, depth + 1) - 1 }
      // A command substitution is read as commands, so the parentheses of a `case` pattern inside it do not count as the expression's own.
      else if (ch === "$" && str[k + 1] === "(" && str[k + 2] !== "(" && depth < READING_LIMITS.depth) { const inner = scanShell(str, k + 2, ")", depth + 1); arithLeft -= inner.end - k; if (arithLeft < 0 || inner.end > str.length) return undefined; k = inner.end - 1 }
      else if (ch === "(") level += 1
      else if (ch === ")") {
        if (level > 0) level -= 1
        else { const after = tokenAt(str, k, "))"); return after >= 0 ? { end: k, after } : undefined }
      }
    }
    return undefined
  }
  /** A `$(` at `open` of `str`: its commands are collected, and the index after it is returned. */
  const readSub = (str: string, open: number, d: number): number => {
    if (d > READING_LIMITS.depth) { uncertain = true; return str.length }
    const arith = tokenAt(str, open, "$((")
    if (arith >= 0) {
      const found = arithmeticEnd(str, arith)
      if (found !== undefined) { expansions(str.slice(arith, found.end), d + 1); return found.after }
    }
    return absorb(scanShell(str, tokenAt(str, open, "$("), ")", d))
  }
  /**
   * The command in backticks that opens at `open` of `str`: inside, a backslash before a backtick, a `$` or another backslash only protects it from
   * the outer reading, so the body is read with those backslashes taken off (this is how a command in backticks holds another one). Returns the index after the closing backtick.
   */
  function backtick(str: string, open: number, d: number): number {
    let k = open + 1
    let body = ""
    while (k < str.length && str[k] !== "`") {
      const ch = str[k]!
      if (ch === "\\" && k + 1 < str.length) {
        const n = str[k + 1]!
        body += n === "`" || n === "$" || n === "\\" ? n : ch + n
        k += 2
      } else { body += ch; k += 1 }
    }
    if (k >= str.length) uncertain = true
    absorb(scanShell(body, 0, undefined, d))
    return Math.min(k + 1, str.length)
  }
  /**
   * The `${ … }` at `open` of `str` (the `$` is at `open`): the commands in it are collected, and the index after its `}` is returned. `quoted`: inside double
   * quotes, where a `<(` is no process substitution. A `${ ` with a blank, a newline or `|` after it is code, read like `$( … )` up to the `}` that closes it.
   */
  const readBraced = (str: string, open: number, d: number, quoted = false): number => {
    const fun = funsubAt(str, open)
    if (fun >= 0) {
      if (d > READING_LIMITS.depth) { uncertain = true; return str.length }
      const body = scanShell(str, fun, "}", d)
      // A `}` that closes it was found: it is code. Without one it is not read as code (a shell that finds none reads the text as a parameter expansion would).
      if (body.closed === true) return absorb(body)
    }
    let level = 1
    let k = tokenAt(str, open, "${")
    while (k < str.length) {
      const ch = str[k]!
      if (ch === "\\") k += 2
      else if (ch === "'") { const close = str.indexOf("'", k + 1); if (close < 0) break; k = close + 1 }
      else if (ch === '"') k = skipDouble(str, k + 1, d + 1)
      else if (ch === "`") k = backtick(str, k, d + 1)
      else if (ch === "$" && tokenAt(str, k, "$(") >= 0) k = readSub(str, k, d + 1)
      else if (ch === "$" && tokenAt(str, k, "${") >= 0) { if (funsubAt(str, k) >= 0) k = readBraced(str, k, d + 1, quoted); else { level += 1; k = tokenAt(str, k, "${") } }
      else if (!quoted && (ch === "<" || ch === ">") && tokenAt(str, k, `${ch}(`) >= 0) k = absorb(scanShell(str, tokenAt(str, k, `${ch}(`), ")", d + 1))
      else if (ch === "}") { level -= 1; k += 1; if (level === 0) return k }
      else k += 1
    }
    uncertain = true
    return str.length
  }
  /** From just after an opening double quote: the substitutions in it are collected, and the index after the closing quote is returned. */
  function skipDouble(str: string, from: number, d: number): number {
    let k = from
    while (k < str.length) {
      const ch = str[k]!
      if (ch === '"') return k + 1
      if (ch === "\\") k += 2
      else if (ch === "$" && tokenAt(str, k, "$(") >= 0) k = readSub(str, k, d)
      else if (ch === "$" && tokenAt(str, k, "${") >= 0) k = readBraced(str, k, d, true)
      else if (ch === "`") k = backtick(str, k, d)
      else k += 1
    }
    uncertain = true
    return str.length
  }
  /** Every substitution in a text that is not itself code (the body of a here-document, the inside of an arithmetic expansion). */
  function expansions(str: string, d: number): void {
    for (let k = 0; k < str.length;) {
      if (str[k] === "\\") k += 2
      else if (str[k] === "$" && tokenAt(str, k, "$(") >= 0) k = readSub(str, k, d)
      else if (str[k] === "$" && tokenAt(str, k, "${") >= 0) k = readBraced(str, k, d, true)
      else if (str[k] === "`") k = backtick(str, k, d)
      else k += 1
    }
  }
  /** From just after the `(` of an array assignment: the substitutions in it are collected, and the index after its `)` is returned. */
  const arrayEnd = (str: string, from: number, d: number): number => {
    let k = from
    while (k < str.length) {
      const ch = str[k]!
      if (ch === ")") return k + 1
      if (ch === "\\") k += 2
      else if (ch === "'") { const close = str.indexOf("'", k + 1); if (close < 0) break; k = close + 1 }
      else if (ch === '"') k = skipDouble(str, k + 1, d)
      else if (ch === "$" && tokenAt(str, k, "$(") >= 0) k = readSub(str, k, d)
      else if (ch === "$" && tokenAt(str, k, "${") >= 0) k = readBraced(str, k, d)
      else if (ch === "`") k = backtick(str, k, d)
      else if ((ch === "<" || ch === ">") && tokenAt(str, k, `${ch}(`) >= 0) k = absorb(scanShell(str, tokenAt(str, k, `${ch}(`), ")", d))
      else if (commentStartsAt(str, k, from)) { while (k < str.length && str[k] !== "\n") k += 1 }
      else k += 1
    }
    uncertain = true
    return str.length
  }
  const substitution = (open: number): number => {
    const end = readSub(text, open, depth + 1)
    cur += SUBSTITUTED
    inWord = true
    return end
  }
  const redirect = (op: string, end: number): number => {
    next = op === "<<<" ? "here" : op === "<<" || op === "<<-" ? { strip: op === "<<-" } : "skip"
    return end
  }

  while (i < text.length) {
    // A line continuation is removed before anything is recognised.
    i = nextAt(text, i)
    if (i >= text.length || closedAt !== undefined) break
    const c = text[i]!
    if (c === "\n") {
      endCommand()
      i = heredocs(i + 1)
      continue
    }
    if (c === " " || c === "\t") {
      if (regexWord && regexDepth > 0) { cur += c; i += 1; continue }
      endWord()
      i += 1
      continue
    }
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
          if (nextAt(text, i) !== i) { i = nextAt(text, i); continue }
          cur += n === '"' || n === "\\" || n === "$" || n === "`" ? n : d + n
          i += 2
        } else if (d === "$" && tokenAt(text, i, "$(") >= 0) i = substitution(i)
        else if (d === "$" && tokenAt(text, i, "${") >= 0) { i = readBraced(text, i, depth + 1, true); cur += SUBSTITUTED }
        else if (d === "`") { i = backtick(text, i, depth + 1); cur += SUBSTITUTED }
        else { cur += d; i += 1 }
      }
      if (!closed) uncertain = true
      continue
    }
    if (c === "$") {
      if (tokenAt(text, i, "$(") >= 0) { i = substitution(i); continue }
      if (tokenAt(text, i, "${") >= 0) { i = readBraced(text, i, depth + 1); cur += SUBSTITUTED; inWord = true; continue }
      // `$"…"` is the string between the quotes, translated: the `$` is not part of the word.
      if (text[nextAt(text, i + 1)] === '"') { i = nextAt(text, i + 1); continue }
      const ansi = tokenAt(text, i, "$'")
      if (ansi >= 0) {
        // `$'…'`: the escapes are resolved the way the shell does, so the word is what it will be.
        let k = ansi
        while (k < text.length && text[k] !== "'") k += text[k] === "\\" ? 2 : 1
        if (k >= text.length) uncertain = true
        cur += ansiC(text.slice(ansi, k))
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
      i = backtick(text, i, depth + 1)
      cur += SUBSTITUTED
      inWord = true
      continue
    }
    // In a `${ … }`, a `}` where a command could start closes it, whatever follows it (`}}`, `}x`, `;}` all do, in bash 5.3).
    if (c === "}" && closer === "}" && closedAt === undefined && !inWord && cmd.words.length === 0 && braces === 0 && !inTest && !inPattern && next === undefined) { closedAt = i + 1; break }
    if (c === "#" && !inWord && commentStartsAt(text, i)) {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (inTest) {
      // The pattern of `=~` is one word: its parentheses and bars are its own.
      if (regexNext && !regexWord) { regexWord = true; regexNext = false; regexDepth = 0 }
      if (regexWord) {
        const inside = regexDepth > 0
        if (c === "(") regexDepth += 1
        else if (c === ")" && inside) regexDepth -= 1
        if (inside || (c !== ";" && c !== "&" && c !== "|" && c !== "(" && c !== ")" && c !== "<" && c !== ">")) { cur += c; inWord = true; i += 1; continue }
      }
      // Elsewhere in `[[ … ]]` the operators and the grouping end a word, so `]]` right behind one is the end of the test.
      if (c === "(" || c === ")" || c === "&" || c === "|" || c === "<" || c === ">") {
        const before = inTest
        // A `<(` or `>(` is a process substitution, read where it stands.
        if ((c === "<" || c === ">") && tokenAt(text, i, `${c}(`) >= 0) { endWord(); i = absorb(scanShell(text, tokenAt(text, i, `${c}(`), ")", depth + 1)); cur += SUBSTITUTED; inWord = true; continue }
        endWord()
        // What ended the test itself is then read as after any command.
        if (before && !inTest) continue
        i += 1
        continue
      }
      if (c !== ";") { cur += c; inWord = true; i += 1; continue }
      // A `;` ends the word before it (the `]]` that closes the test, if it is that) and, in a test that is left open, the test.
      endWord()
      inTest = false
    }
    if (c === ";") {
      endCommand()
      i = nextAt(text, i + 1)
      if (cases > 0 && (text[i] === ";" || text[i] === "&")) {
        const joined = tokenAt(text, i, ";&")
        i = text[i] === ";" && joined >= 0 ? joined : nextAt(text, i + 1)
        inPattern = true
      }
      continue
    }
    if (c === "&") {
      const both = tokenAt(text, i, "&>")
      if (both >= 0) {
        endWord()
        const append = tokenAt(text, i, "&>>")
        i = redirect(append >= 0 ? "&>>" : "&>", append >= 0 ? append : both)
        continue
      }
      endCommand()
      const and = tokenAt(text, i, "&&")
      i = and >= 0 ? and : nextAt(text, i + 1)
      continue
    }
    if (c === "|") {
      if (inPattern && !endsCase()) { i += 1; continue }
      endCommand()
      const pair = Math.max(tokenAt(text, i, "||"), tokenAt(text, i, "|&"))
      i = pair >= 0 ? pair : nextAt(text, i + 1)
      continue
    }
    if (c === "<" || c === ">") {
      // A number right before the operator is the file descriptor, not a word.
      if (inWord && !quoted && /^\d+$/.test(cur)) { cur = ""; inWord = false } else endWord()
      if (tokenAt(text, i, `${c}(`) >= 0) {
        i = absorb(scanShell(text, tokenAt(text, i, `${c}(`), ")", depth + 1))
        cur += SUBSTITUTED
        inWord = true
        continue
      }
      // The longest operator written here, continuations allowed inside it.
      const op = ["<<-", "<<<", "<<", ">>", ">&", "<&", ">|", "<>"].find(o => tokenAt(text, i, o) >= 0) ?? c
      i = redirect(op, op === c ? nextAt(text, i + 1) : tokenAt(text, i, op))
      continue
    }
    if (c === "(") {
      endWord()
      if (inPattern) { i += 1; continue }
      // `(( … ))` at the start of a command is arithmetic: nothing runs, but the substitutions in it do.
      const forLoop = cmd.words.length === 1 && cmd.words[0] === "for"
      const arithOpen = tokenAt(text, i, "((")
      if (arithOpen >= 0 && (cmd.words.length === 0 || forLoop)) {
        const found = arithmeticEnd(text, arithOpen)
        if (found !== undefined) { expansions(text.slice(arithOpen, found.end), depth + 1); if (forLoop) cmd = { words: [], bodies: [] }; i = found.after; continue }
      }
      // `name=( … )`, `declare -a name=( … )`: the elements of an array are values, not commands; the substitutions in them are read.
      const last = cmd.words[cmd.words.length - 1]
      if (last !== undefined && text[prevAt(text, i)] === "=" && /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/.test(last) && cmd.words.slice(0, -1).every((w) => DECLARERS.has(w) || w.startsWith("-") || w.includes("="))) {
        i = arrayEnd(text, i + 1, depth + 1)
        continue
      }
      // `name() {`: a function being defined runs nothing.
      const closing = cmd.words.length === 1 ? afterBlanks(text, i + 1) : -1
      if (closing >= 0 && text[closing] === ")") { cmd = fresh(); i = closing + 1; continue }
      endCommand()
      parens += 1
      i += 1
      continue
    }
    if (c === ")") {
      if (inPattern && !endsCase()) { endWord(); inPattern = false; i += 1; continue }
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
  if (closedAt !== undefined) return { commands, uncertain, end: closedAt, closed: true }
  if (closer !== undefined || inTest || inPattern || cases > 0) uncertain = true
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
  /** The long option that does the same (`env --split-string`). */
  splitLong?: string
  /** Short options whose value, if any, is only the rest of the same word (`xargs -i`, `-I{}`): the next word is never its value. */
  optional?: string
  /** Short options that make the rest a command line given to a shell. */
  shellFlag?: string
  /** Short options that only look something up (`command -v rm`, `sudo -l`): no command is run. */
  lookup?: string
  /** Long options that only look something up. */
  longLookup?: readonly string[]
  /** GNU `getopt_long` programs accept a unique prefix of a long option (`env --split`). Set only where the table lists every long option of the program. */
  prefixLong?: true
}

const LAUNCHERS: ReadonlyMap<string, LauncherSpec> = new Map<string, LauncherSpec>([
  ["sudo", { value: "ughpCTrtUDR", flag: "AbEeHiKklnPSsVvB", shellFlag: "si", lookup: "lvVKe", longValue: ["user", "group", "host", "prompt", "chdir", "chroot", "role", "type", "close-from", "other-user", "command-timeout"], longFlag: ["askpass", "background", "preserve-env", "login", "non-interactive", "shell", "stdin", "reset-timestamp", "remove-timestamp", "set-home", "preserve-groups", "bell"], longLookup: ["list", "validate", "version", "help", "edit"] }],
  ["doas", { value: "uC", flag: "nsL" }],
  // GNU coreutils `env --help` lists every long option below; the signal ones take their value only attached (`=SIG`), so they are flags here.
  ["env", { value: "uCPSa", flag: "i0v", splitValue: "S", splitLong: "split-string", longValue: ["unset", "chdir", "split-string", "argv0", "env0-from"], longFlag: ["ignore-environment", "null", "debug", "block-signal", "default-signal", "ignore-signal", "list-signal-handling"], longLookup: ["help", "version"], prefixLong: true }],
  ["time", { value: "fo", flag: "pvalV", longValue: ["format", "output"], longFlag: ["portability", "verbose", "append"] }],
  ["nohup", { value: "", flag: "" }],
  ["command", { value: "", flag: "p", lookup: "vV" }],
  ["exec", { value: "a", flag: "cl" }],
  ["builtin", { value: "", flag: "" }],
  ["setsid", { value: "", flag: "cfw", longFlag: ["ctty", "fork", "wait"] }],
  ["nice", { value: "n", flag: "", longValue: ["adjustment"] }],
  ["ionice", { value: "cnpPu", flag: "t", longValue: ["class", "classdata", "pid", "pgid", "uid"], longFlag: ["ignore"] }],
  ["timeout", { value: "sk", flag: "vfp", positional: 1, longValue: ["signal", "kill-after"], longFlag: ["foreground", "preserve-status", "verbose"] }],
  ["stdbuf", { value: "ioe", flag: "", longValue: ["input", "output", "error"] }],
  ["xargs", { value: "InPLsdEaJRS", flag: "0rtpxo", optional: "ile", longValue: ["max-args", "max-procs", "max-chars", "delimiter", "arg-file", "process-slot-var"], longFlag: ["replace", "max-lines", "eof", "null", "no-run-if-empty", "verbose", "interactive", "exit", "open-tty", "show-limits", "version", "help"] }],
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

/** The long option a name stands for: exact, or for a program that takes the unique prefix of one, that prefix. An ambiguous or unknown prefix is `undefined` (not established). */
function longName(spec: LauncherSpec, name: string): string | undefined {
  const all = [...(spec.longValue ?? []), ...(spec.longFlag ?? []), ...(spec.longLookup ?? [])]
  if (all.includes(name)) return name
  const found = spec.prefixLong === true && name !== "" ? all.filter(n => n.startsWith(name)) : []
  return found.length === 1 ? found[0] : undefined
}

type Consumed = { rest: string[]; shell?: string; lookup?: true; doubt?: true; tails?: string[] } | "unknown"

/**
 * The words of a launcher's own options and positionals consumed; `unknown` when one of them is not known (its value, if any, cannot be told from the command).
 * The value of `env -S` / `--split-string` is split as `env` splits it and put back IN PLACE of the option and its value, and the options are read again
 * from there: `env -S 'echo hi' -S 'echo bye'` runs `echo` with `hi -S echo bye` (GNU env 9.12 and macOS `env` both print that). Bounded: past the bound, `unknown`.
 */
function consumeLauncher(given: string[], spec: LauncherSpec): Consumed {
  let words = given
  let i = 0
  let shell = false
  let lookup = false
  let doubt = false
  let splits = 0
  const tails: string[] = []
  let positional = spec.positional ?? 0
  /** Put the split value of the option read at `i` (it took `used` words) in its place. Undefined: past the bound. */
  const putBack = (value: string, used: number): boolean => {
    if ((splits += 1) > READING_LIMITS.launchers) return false
    const split = envSplit(value)
    if (split.unsure) doubt = true
    if (split.tail !== undefined) { doubt = true; tails.push(split.tail) }
    words = [...words.slice(0, i), ...split.words, ...words.slice(i + used)]
    return true
  }
  outer: while (i < words.length) {
    const w = words[i]!
    if (w === "--") {
      i += 1
      // The words that belong to the launcher come after `--` as well (`timeout -- 5 cmd`).
      while (positional > 0 && i < words.length) { positional -= 1; i += 1 }
      break
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=")
      const name = longName(spec, w.slice(2, eq < 0 ? undefined : eq))
      if (name === undefined) return "unknown"
      if (spec.longValue?.includes(name)) {
        const value = eq >= 0 ? w.slice(eq + 1) : words[i + 1]
        if (value === undefined) return "unknown"
        if (name === spec.splitLong) {
          if (!putBack(value, eq < 0 ? 2 : 1)) return "unknown"
          continue
        }
        i += eq < 0 ? 2 : 1
        continue
      }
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
        if (spec.optional?.includes(ch)) break
        if (spec.value.includes(ch)) {
          const attached = w.slice(k + 1)
          const value = attached !== "" ? attached : words[i + 1]
          if (value === undefined) return "unknown"
          if (spec.splitValue?.includes(ch)) {
            if (!putBack(value, attached !== "" ? 1 : 2)) return "unknown"
            continue outer
          }
          if (attached === "") used = 2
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
  return { rest, ...(shell ? { shell: rest.join(" ") } : {}), ...(lookup ? { lookup: true as const } : {}), ...(doubt ? { doubt: true as const } : {}), ...(tails.length > 0 ? { tails } : {}) }
}

/** What the arguments of a shell say it will do. */
interface ShellInvocation {
  /** The shell only checks the syntax (`-n`, `-o noexec`): nothing it is given runs. */
  noexec: boolean
  /** The command line given with `-c` (a shell whose `-c` takes the first word after the options). */
  commandString?: string
  /** Command lines given as the value of an option (fish `-c`, `--command`, `-C`, `--init-command`): each is read like a `-c` line. */
  lines: string[]
  /** A command was given as the value of an option, so what follows the options is not a script (fish `-c`). */
  commanded: boolean
  /** Words that may be a command line because the role of the option they follow is not established by this shell's table: read as doubtful. */
  maybe: string[]
  /** The script file it runs. */
  scriptFile?: string
  /** It reads its commands from its input. */
  readsInput: boolean
  /** An option that is not in the table of this shell, or a value missing: the answer is not certain. */
  unsure: boolean
  /** The words after the options. */
  rest: string[]
}

/**
 * What one shell documents of its options, from its own manual (bash(1) INVOCATION, zsh(1) and zshoptions(1), fish(1), dash(1), ksh(1)). A role is
 * established only by being in the table of THAT shell: an option, a letter or a value that is not there is `unsure`, and what it may carry is read as a
 * line, doubtful. Silent roles: a script file, the arguments after a `-c` line, the value of `-o`/`-O`/`--rcfile`/`--init-file` and the like.
 */
interface ShellSpec {
  /** Short options with no value (`-e`). `c`, `s`, `n` are read apart. */
  flag: string
  /** Short options whose value is a name or a file, never a command (`-o noexec`). */
  value: string
  /** Short options whose value is a command line (fish `-c`, `-C`). */
  line: string
  longFlag: readonly string[]
  longValue: readonly string[]
  longLine: readonly string[]
}

const BASH_SPEC: ShellSpec = {
  flag: "abefhiklmnprstuvxBCDEHIPT",
  value: "oO",
  line: "",
  longFlag: ["debug", "debugger", "dump-po-strings", "dump-strings", "help", "login", "noediting", "noprofile", "norc", "posix", "pretty-print", "protected", "restricted", "verbose", "version"],
  longValue: ["rcfile", "init-file"],
  longLine: [],
}
const DASH_SPEC: ShellSpec = { flag: "abCefhIilmnpsuvxEVq", value: "o", line: "", longFlag: [], longValue: [], longLine: [] }
const SHELL_SPECS: Readonly<Record<string, ShellSpec>> = {
  bash: BASH_SPEC,
  // `sh` is bash on macOS and on some systems, dash or another on the rest: both tables are accepted.
  sh: { flag: BASH_SPEC.flag + "IVq", value: "o", line: "", longFlag: BASH_SPEC.longFlag, longValue: BASH_SPEC.longValue, longLine: [] },
  dash: DASH_SPEC,
  ash: DASH_SPEC,
  // zshoptions(1), "Single Letter Options"; `-o`/`-O` take an option name; the GNU-style long options of zsh name an option and are not in the table.
  zsh: { flag: "0123456789BCDEFGHIJKLMNPQRSTUVWXYZadefghiklmnprstuvwxy", value: "oO", line: "", longFlag: ["help", "version"], longValue: [], longLine: [] },
  ksh: { flag: "abefhikmnprstuvxBCDEHIPTl", value: "o", line: "", longFlag: [], longValue: [], longLine: [] },
  // fish(1): `-c`/`--command` and `-C`/`--init-command` are command lines, repeatable; `-d -D -f -o -p` and their long forms take a name or a file.
  fish: {
    flag: "ilnNPvh", value: "dDfop", line: "cC",
    longFlag: ["interactive", "login", "no-config", "no-execute", "private", "version", "help", "print-rusage-self", "print-debug-categories"],
    longValue: ["debug", "debug-output", "features", "debug-stack-frames", "profile", "profile-startup"],
    longLine: ["command", "init-command"],
  },
}

/**
 * The one reading of the options of a shell, by the table of that shell: which ones take a value, `--` and `-` that end them, `-c` (the first word after the options
 * is the command line, the rest are its arguments; for fish the value of `-c`), `-s` (the input is read, the words are arguments), a script file,
 * `-n`/`+n`/`-o noexec`/`+o noexec` (the last one wins). A letter group is read letter by letter; a letter or a long option that is not in the table is `unsure`
 * and what is attached to it (`-Xrm x`, `--opt=rm x`) may be a line.
 */
function shellInvocation(shell: string, args: string[]): ShellInvocation {
  const fish = shell === "fish"
  const spec = SHELL_SPECS[shell] ?? DASH_SPEC
  let c = false
  let s = false
  let noexec = false
  let unsure = false
  let commanded = false
  const lines: string[] = []
  const maybe: string[] = []
  let i = 0
  /** The value of an option read at `args[i]`: attached (`-Cx`, `--opt=x`) or the next word, which is then consumed. */
  const valueOf = (attached: string | undefined): string | undefined => {
    if (attached !== undefined && attached !== "") return attached
    i += 1
    const next = args[i]
    if (next === undefined) unsure = true
    return next
  }
  for (; i < args.length; i += 1) {
    const w = args[i]!
    if (w === "--" || w === "-") { i += 1; break }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=")
      const name = w.slice(2, eq < 0 ? undefined : eq)
      const attached = eq < 0 ? undefined : w.slice(eq + 1)
      if (spec.longLine.includes(name)) {
        const value = eq >= 0 ? attached : valueOf(undefined)
        if (value !== undefined) lines.push(value)
        if (name === "command") { c = true; commanded = true }
      } else if (spec.longValue.includes(name)) {
        if (eq < 0) valueOf(undefined)
      } else if (name === "no-execute" && fish) noexec = true
      else if (!spec.longFlag.includes(name)) {
        unsure = true
        if (attached !== undefined && attached !== "") maybe.push(attached)
      }
      continue
    }
    // `+x` is an option for the other shells, and an ordinary word for fish.
    if (w[0] !== "-" && !(w[0] === "+" && !fish)) break
    const on = w[0] === "-"
    for (let k = 1; k < w.length; k += 1) {
      const ch = w[k]!
      const attached = w.slice(k + 1)
      if (spec.line.includes(ch)) {
        const value = valueOf(attached)
        if (value !== undefined) lines.push(value)
        if (ch === "c") { c = true; commanded = true }
        break
      }
      if (spec.value.includes(ch)) {
        // A name or a file. fish takes what is attached as the value (`-ofile`); bash and the others take the next word whatever follows the letter in the group
        // (`-oe pipefail` is `-o pipefail -e`, checked with bash 3.2 and 5).
        if (fish) {
          valueOf(attached)
          break
        }
        // zsh takes the name attached to the letter (`-onullglob`); bash rejects that form, so there the next word stays the value.
        if (shell === "zsh" && attached !== "") {
          if (ch === "o" && attached === "noexec") noexec = on
          break
        }
        const value = valueOf(undefined)
        if (ch === "o" && value === "noexec") noexec = on
        continue
      }
      if (ch === "c" && !fish) c = on || c
      else if (ch === "s" && !fish) s = on || s
      else if (ch === "n") noexec = on
      else if (!spec.flag.includes(ch)) {
        // Not in the table of this shell: it may take a value, and what is attached to it, or follows it, may be a line.
        unsure = true
        if (attached !== "") maybe.push(attached)
        break
      }
    }
  }
  const rest = args.slice(i)
  const base = { noexec, unsure, rest, lines, commanded, maybe }
  if (c && !fish) return { ...base, ...(rest[0] !== undefined ? { commandString: rest[0] } : {}), readsInput: false }
  if (commanded) return { ...base, readsInput: false }
  if (s || rest.length === 0) return { ...base, readsInput: !noexec }
  return { ...base, scriptFile: rest[0]!, readsInput: false }
}

/** The options of `xargs` whose value is optional (`-l`, `-i`, `-e`, `--max-lines`, `--replace`, `--eof`): the manual of findutils says so, but another `xargs` may take the next word. */
const XARGS_OPTIONAL: ReadonlySet<string> = new Set(["-l", "-i", "-e", "--max-lines", "--replace", "--eof"])

/** The words of an `xargs` line without each lone number that follows one of its options with an optional value, or `undefined` when there is none: a program called `2` does not exist, so the line is also read without it. */
function withoutOptionalNumbers(words: string[]): string[] | undefined {
  const out: string[] = [words[0]!]
  let found = false
  for (let i = 1; i < words.length; i += 1) {
    out.push(words[i]!)
    if (XARGS_OPTIONAL.has(words[i]!) && /^\d+$/.test(words[i + 1] ?? "")) { found = true; i += 1 }
  }
  return found ? out : undefined
}

const ENV_ESCAPES: Readonly<Record<string, string>> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "#": "#", $: "$", '"': '"', "'": "'", "\\": "\\" }

/**
 * The words `env -S` makes of its value, by its own rules (GNU coreutils `env -S`, FreeBSD and macOS `env`, which agree on what is read here), not by those of a shell:
 * blanks separate; single quotes keep everything but `\\` and `\'`; double quotes keep everything but the escapes; `\_` separates outside quotes and is a blank inside;
 * `\c` ends the string; an argument that starts with `#` ends it; `${NAME}` is a value that is not known; `;`, `&&`, `|`, `<`, `>` are ordinary characters.
 * What neither manual allows (a lone `$`, an unknown escape, a quote left open) is read as best it can and is `unsure`.
 */
function envSplit(text: string): { words: string[]; unsure: boolean; tail?: string } {
  const words: string[] = []
  let cur = ""
  let inWord = false
  let unsure = false
  let tail: string | undefined
  const endWord = (): void => { if (inWord) { words.push(cur); cur = ""; inWord = false } }
  /** A `${NAME}` at `at`: the index after it, or -1. */
  const braced = (at: number): number => (text[at + 1] === "{" ? text.indexOf("}", at + 2) : -1)
  let i = 0
  scan: while (i < text.length) {
    const ch = text[i]!
    if (/[ \t\n\v\f\r]/.test(ch)) { endWord(); i += 1; continue }
    if (ch === "#" && !inWord) {
      // Both `env` programs checked (macOS, GNU 9.12) end the comment with the value, not with the line. What follows a newline is read as one more line, doubtful: another `env` may think otherwise.
      const nl = text.indexOf("\n", i)
      if (nl >= 0 && shellTrim(text.slice(nl + 1)) !== "") tail = text.slice(nl + 1)
      break
    }
    if (ch === "\\") {
      const n = text[i + 1]
      i += 2
      if (n === undefined) { unsure = true; break }
      if (n === "c") break scan
      if (n === "_") { endWord(); continue }
      if (n in ENV_ESCAPES) cur += ENV_ESCAPES[n]!
      else { unsure = true; cur += n === " " || n === "\t" ? n : `\\${n}` }
      inWord = true
      continue
    }
    if (ch === "'") {
      inWord = true
      i += 1
      while (i < text.length && text[i] !== "'") {
        if (text[i] === "\\" && (text[i + 1] === "\\" || text[i + 1] === "'")) { cur += text[i + 1]; i += 2 } else { cur += text[i]; i += 1 }
      }
      if (i >= text.length) unsure = true
      i += 1
      continue
    }
    if (ch === '"') {
      inWord = true
      i += 1
      while (i < text.length && text[i] !== '"') {
        const d = text[i]!
        if (d === "\\") {
          const n = text[i + 1]
          if (n === "_") cur += " "
          else if (n !== undefined && n in ENV_ESCAPES) cur += ENV_ESCAPES[n]!
          else { unsure = true; if (n === "c") break scan; cur += `\\${n ?? ""}` }
          i += 2
        } else if (d === "$") {
          const close = braced(i)
          if (close < 0) { unsure = true; cur += d; i += 1 } else { cur += SUBSTITUTED; i = close + 1 }
        } else { cur += d; i += 1 }
      }
      if (i >= text.length) unsure = true
      i += 1
      continue
    }
    if (ch === "$") {
      const close = braced(i)
      inWord = true
      if (close < 0) { unsure = true; cur += ch; i += 1 } else { cur += SUBSTITUTED; i = close + 1 }
      continue
    }
    cur += ch
    inWord = true
    i += 1
  }
  endWord()
  return { words, unsure, ...(tail !== undefined ? { tail } : {}) }
}

/** One word list read through the launchers in front of it: the one place the program that really runs is found. */
interface Chain {
  /** The words at each level: the command as given (assignments set aside), then what is left after each launcher. Each is a reading of its own. */
  levels: { words: string[]; via: string[] }[]
  /** How the chain ended. */
  end:
    | { kind: "program"; words: string[]; via: string[] }
    /** A launcher gave a command line to a shell (`sudo -s rest`): `text` is that line, empty for a shell with no command. */
    | { kind: "line"; text: string; via: string[] }
    /** The name of the program is only known at run time. */
    | { kind: "expands"; words: string[]; via: string[] }
    /** A launcher option that is not in the tables: what follows may or may not be the command. */
    | { kind: "unknown"; words: string[]; via: string[] }
    | { kind: "deep"; words: string[]; via: string[] }
    /** Nothing runs (a lookup, no word left). */
    | { kind: "none" }
  /** Whether what is given to the chain as input reaches the program it ends in (`xargs` keeps it for itself). */
  inputReaches: boolean
  /** Other ways the same words may be read: the line as it is without a number that may be the optional value of an option (`xargs --max-lines 2 rm x`). */
  alts: string[][]
  /** Command lines a launcher carried that could not be spliced in front of the command: read as lines of their own. */
  lines: string[]
  /** A launcher gave a value that was not read with certainty (`env -S` with a quote left open): what is found is doubtful. */
  doubt: boolean
}

function resolveChain(given: string[]): Chain {
  const levels: Chain["levels"] = []
  const lines: string[] = []
  const via: string[] = []
  let inputReaches = true
  let doubt = false
  const alts: string[][] = []
  let words = given
  for (let step = 0; step < READING_LIMITS.launchers; step += 1) {
    let i = 0
    while (i < words.length && ASSIGNMENT.test(words[i]!)) i += 1
    words = words.slice(i)
    if (words.length === 0) return { levels, end: { kind: "none" }, inputReaches, lines, doubt, alts }
    // A program that expands is not a name: its value is unknown.
    if (expands(baseName(words[0]!))) return { levels, end: { kind: "expands", words, via: [...via] }, inputReaches, lines, doubt, alts }
    levels.push({ words, via: [...via] })
    const name = baseName(words[0]!)
    const spec = LAUNCHERS.get(name)
    if (spec === undefined) return { levels, end: { kind: "program", words, via: [...via] }, inputReaches, lines, doubt, alts }
    const taken = consumeLauncher(words.slice(1), spec)
    via.push(name)
    if (taken === "unknown") return { levels, end: { kind: "unknown", words: words.slice(1), via: [...via] }, inputReaches, lines, doubt, alts }
    if (taken.lookup === true) return { levels, end: { kind: "none" }, inputReaches, lines, doubt, alts }
    if (name === "xargs") {
      inputReaches = false
      const alt = withoutOptionalNumbers(words)
      if (alt !== undefined) alts.push(alt)
    }
    if (taken.doubt === true) doubt = true
    for (const tail of taken.tails ?? []) lines.push(tail)
    if (taken.shell !== undefined) return { levels, end: { kind: "line", text: taken.shell, via: [...via] }, inputReaches, lines, doubt, alts }
    words = taken.rest
  }
  // Launchers all the way down: past the bound, whatever follows may be the command.
  return { levels, end: { kind: "deep", words, via: [...via] }, inputReaches, lines, doubt, alts }
}

/**
 * Whether what is given as input to the command (a here-document, a here-string) is read as a script: the program the chain ends in is a shell
 * that reads its commands from its input, and the input reaches it. `maybe`: a part of the chain could not be followed.
 */
function inputIsScript(given: string[], depth = 0): "yes" | "no" | "maybe" {
  if (depth > READING_LIMITS.depth) return "maybe"
  const chain = resolveChain(given)
  if (chain.doubt) return "maybe"
  const worst = (list: ("yes" | "no" | "maybe")[]): "yes" | "no" | "maybe" => (list.includes("yes") ? "yes" : list.includes("maybe") ? "maybe" : "no")
  const ofLine = (text: string): "yes" | "no" | "maybe" => {
    const scan = scanShell(text, 0, undefined, 0)
    const inner = worst(scan.commands.map(c => inputIsScript(c.words, depth + 1)))
    return scan.uncertain && inner === "no" ? "maybe" : inner
  }
  const lines = chain.lines.map(ofLine)
  const end = chain.end
  let here: "yes" | "no" | "maybe"
  switch (end.kind) {
    case "none": here = "no"; break
    case "expands": case "unknown": case "deep": here = "maybe"; break
    // A shell asked for with no command reads its input; with one, the line it runs is judged like any command line.
    case "line": here = end.text === "" ? "yes" : ofLine(end.text); break
    case "program": {
      const shell = baseName(end.words[0]!)
      if (!SHELLS.has(shell)) { here = "no"; break }
      const inv = shellInvocation(shell, end.words.slice(1))
      here = inv.unsure ? "maybe" : inv.readsInput ? "yes" : "no"
      break
    }
  }
  if (!chain.inputReaches && here !== "maybe") here = "no"
  return worst([here, ...lines])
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
  /** The text of the line being read, as written: what an uncertain part keeps. */
  let lineText = command
  let uncertainParts = 0
  /** Why the flat pass is being made, for the part it makes uncertain (it always reads past the depth). */
  let lenientWhy = "nesting too deep"
  /** The text a rule searches in and whether it holds an ANSI-C opening, for the last line an uncertain part was kept for (a line gives many parts: it is worked out once). */
  let plainOf = { raw: "\u0000none", text: "", hidden: false }
  const seen = new Set<string>([...parts, command, shellTrim(command)])
  let overflow = false
  // Past the bound the readings are not skipped: a reserve is kept for the lenient pass that reads what is left as doubtful.
  let limit: number = READING_LIMITS.readings
  let work = 0
  /** The programs of the readings that were not kept (`add`). */
  const heads = new Set<string>()
  const workLimit = READING_LIMITS.work + 4 * Math.min(command.length, READING_LIMITS.hard)
  const spend = (n: number): boolean => { work += n; return work > workLimit }
  const add = (text: string, doubtful: boolean, via: string[]): void => {
    if (seen.has(text)) return
    if (spend(text.length) || out.length >= limit) {
      // Past a bound a distinct text is not kept, but the program it runs is: it is read as the bare command, doubtful, so a rule on that program still plays.
      overflow = true
      if (heads.size < READING_LIMITS.heads) heads.add(text.split(" ", 1)[0]!)
      return
    }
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
  const lenient = (text: string, via: string[], _depth: number, why: string): void => {
    const before = lenientWhy
    lenientWhy = why
    // Flat: the words are only looked at from each position on, nothing inside them is opened again.
    const depth = READING_LIMITS.depth + 1
    try {
      for (const piece of text.slice(0, READING_LIMITS.hard).split(/[;&|\n()`]|\$\(/)) {
        const words = shellTrim(piece).split(BLANKS).map(w => w.replace(/['"\\]/g, "")).filter(w => w !== "")
        // Each piece keeps the whole text as the line it was met in: a name or a `$'` that straddles two pieces is seen in it.
        if (words.length > 0) { lineText = text; peel(words, true, via, depth) }
      }
    } finally { lenientWhy = before }
  }
  const sub = (text: string, doubtful: boolean, via: string[], depth: number): void => {
    if (depth > READING_LIMITS.depth || text.length > READING_LIMITS.hard) return lenient(text, via, READING_LIMITS.depth, depth > READING_LIMITS.depth ? "nesting too deep" : "line too long")
    commands(text, doubtful, via, depth)
  }
  function commands(text: string, doubtful: boolean, via: string[], depth: number): void {
    const scan = scanShell(text, 0, undefined, 0)
    const uncertain = doubtful || scan.uncertain
    for (const c of scan.commands) {
      lineText = text
      peel(c.words, uncertain, via, depth)
      // What is given as input to a shell that reads its commands from it is a script; to any other command it is text.
      if (c.bodies.length > 0) {
        const reads = inputIsScript(c.words)
        if (reads !== "no") for (const b of c.bodies) sub(b, uncertain || reads === "maybe", [...via, "here-document"], depth + 1)
      }
    }
    if (scan.uncertain) lenient(text, via, depth, "quoting that could not be read")
  }
  /** A part that could not be read with certainty: kept as written and as words, whatever was found in it (set once, in `peel`, on every way out). */
  const keepUncertain = (words: string[], via: string[], raw: string, why: string): void => {
    if (uncertainParts >= READING_LIMITS.readings) { overflow = true; return }
    uncertainParts += 1
    const joined = words.join(" ")
    // What a rule searches in: the words, and the line as written with its continuations (backslash, newline) and then its quotes and backslashes removed, as a shell would join the name.
    if (raw !== plainOf.raw) {
      // With the lines joined as a shell joins them, and also with a backslash before CR LF joined (it is not, but being wide costs nothing here).
      const lf = raw.replace(/\\\n/g, "")
      const crlf = raw.replace(/\\\r?\n/g, "")
      const strip = (t: string): string => t.replace(/['"\\]/g, "")
      plainOf = { raw, text: lf === crlf ? strip(lf) : `${strip(lf)}\n${strip(crlf)}`, hidden: ANSI_C_OPENING.test(lf) || ANSI_C_OPENING.test(crlf) }
    }
    // A name written as `$'...'` is not decoded when a bound stopped the careful reading: it cannot be ruled out, whatever the words say. Said once, here.
    out.push({ text: joined, doubtful: true, via: [...via, why].join(" > "), uncertain: { raw, words: `${joined}\n${plainOf.text}`, nameHidden: plainOf.hidden } })
  }
  function peel(given: string[], doubtful: boolean, via: string[], depth: number): void {
    // The line this part was met in: reading it can read other lines (`-c`), which replace `lineText`.
    const raw = lineText
    const state: { why?: string } = {}
    try { peelOf(given, doubtful, via, depth, state) } finally { if (state.why !== undefined) keepUncertain(given, via, raw, state.why) }
  }
  /** `state.why`: set where something could not be read with certainty (the first reason stays), which makes the part uncertain. */
  function peelOf(given: string[], doubtful: boolean, via: string[], depth: number, state: { why?: string }): void {
    const unsure = (why: string): void => { state.why ??= why }
    if (depth > READING_LIMITS.depth) { unsure(lenientWhy); return anywhere(given, via) }
    const chain = resolveChain(given)
    if (chain.doubt) { doubtful = true; unsure("env -S that could not be read") }
    for (const alt of chain.alts) peel(alt, doubtful, via, depth + 1)
    for (const level of chain.levels) emit(level.words, doubtful, [...via, ...level.via])
    for (const line of chain.lines) sub(line, doubtful, via, depth + 1)
    const end = chain.end
    switch (end.kind) {
      case "none": return
      case "expands": return anywhere(end.words, [...via, ...end.via])
      case "unknown": unsure("an option that is not known"); return anywhere(end.words, [...via, ...end.via])
      case "deep": unsure("too many launchers"); return anywhere(end.words, [...via, ...end.via])
      case "line": return end.text === "" ? undefined : sub(end.text, doubtful, [...via, ...end.via], depth + 1)
      case "program": break
    }
    const words = end.words
    const here = [...via, ...end.via]
    const name = baseName(words[0]!)
    const program = PROGRAMS.get(name)
    if (program !== undefined) {
      const stripped = afterGlobals(words, program)
      if (stripped === "unknown") { unsure("an option that is not known"); for (let k = 1; k < Math.min(words.length, 8); k += 1) if (!words[k]!.startsWith("-")) emit([words[0]!, ...words.slice(k)], true, here) }
      else if (stripped !== undefined) emit(stripped, doubtful, here)
    }
    if (SHELLS.has(name)) {
      const inv = shellInvocation(name, words.slice(1))
      if (inv.unsure) unsure("an option that is not known")
      // A shell that only checks the syntax runs nothing, unless its options are not all known.
      if (inv.noexec && !inv.unsure) return
      const shown = [...here, `${name} -c`]
      if (inv.commandString !== undefined) sub(inv.commandString, doubtful || inv.unsure, shown, depth + 1)
      for (const line of inv.lines) sub(line, doubtful || inv.unsure, shown, depth + 1)
      // What an option the table of this shell does not know may carry is read as a line, doubtful.
      for (const w of inv.maybe.slice(0, 8)) sub(w, true, [...here, `${name} (unknown options)`], depth + 1)
      // Options that are not known: every word after them may be the line, so each is read, as doubtful.
      if (inv.commandString === undefined && !inv.commanded && inv.unsure) for (const w of inv.rest.slice(0, 8)) sub(w, true, [...here, `${name} (unknown options)`], depth + 1)
      return
    }
    // A trap's command runs later, but it is a command line given as text.
    if (name === "trap" && words[1] !== undefined && !words[1].startsWith("-")) return sub(words[1], doubtful, [...here, "trap"], depth + 1)
    if (name === "eval") return sub(words.slice(1).join(" "), doubtful, [...here, "eval"], depth + 1)
    if (name === "find") {
      for (let k = 1; k < words.length; k += 1) {
        if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[k]!)) continue
        let stop = k + 1
        while (stop < words.length && words[stop] !== ";" && words[stop] !== "+") stop += 1
        peel(words.slice(k + 1, stop), doubtful, [...here, "find -exec"], depth + 1)
        k = stop
      }
    }
  }
  try {
    arithLeft = 4 * Math.min(command.length, READING_LIMITS.hard) + 4096
    if (command.length > READING_LIMITS.hard) {
      lenient(command, [], READING_LIMITS.depth, "line too long")
      // Only the first part of the line was read: the line as a whole is kept as an uncertain part, so a name past the bound, or one that was not decoded, still asks.
      keepUncertain([command], [], command, "line too long")
    }
    else commands(command, false, [], 0)
    if (overflow) {
      // One last flat pass over the line itself, not charged to the budget: what was skipped is read as doubtful, never left out.
      limit = READING_LIMITS.readings + READING_LIMITS.reserve
      work = 0
      lenient(command, [], READING_LIMITS.depth, "too many readings")
      // A bound was reached: the whole line is kept as an uncertain part, whatever the readings above found.
      uncertainParts = 0
      keepUncertain([command], [], command, "too many readings")
      for (const head of heads) {
        const text = `${head} `
        if (head !== "" && !seen.has(text)) { seen.add(text); out.push({ text, doubtful: true, via: "too many readings" }) }
      }
    }
  } catch {
    // A reading that cannot be made is not a reason to fail the answer: what the line is cannot be told, so it is read leniently.
    try {
      lenient(command, [], READING_LIMITS.depth, "unreadable")
      uncertainParts = 0
      keepUncertain([command], [], command, "unreadable")
    } catch { /* nothing more can be read */ }
  }
  return out
}
