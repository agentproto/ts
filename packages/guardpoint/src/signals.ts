import type { RulesPack } from "./pack.js"

export type SignalValue = boolean | number

export interface Attachment {
  name?: string
  kind?: string
  text?: string
  readInTurn?: boolean
  bytes?: number
}

export interface Projection {
  text: string
  sentences?: string[]
  attachments?: Attachment[]
  facts?: Record<string, SignalValue | string[]>
  addressee?: string
  truncated?: boolean
  [k: string]: unknown
}

export const LIMITS = {
  textChars: 32768,
  sentences: 2048,
  attachments: 64,
  attachmentChars: 32768,
  factKeys: 256,
  factItems: 512,
  factStringChars: 2048,
}

const DIRECTIVE_IGNORE_QUOTES = "#! ignore-quotes: true"
const DIRECTIVE_REGEX = "#! regex: true"
const DIRECTIVE_REGEX_FROM = /^#! regex-from:\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
const DIRECTIVE_SOURCE = /^#! source: attachments(?::([a-z0-9][a-z0-9._-]*))?$/
const DIRECTIVE_REQUIRE_WORDS = /^#! require-words:\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
const DIRECTIVE_REQUIRE_PHRASES = /^#! require-phrases:\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
const DIRECTIVE_UNLESS_LISTED = /^#! unless-listed:\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
const DIRECTIVE_ALONE = /^#! alone:\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
const MAX_REGEX_CHARS = 512
const LETTER = /\p{L}/u
const WORD = /[\p{L}\p{N}]+/gu
const MIN_WORD_LENGTH = 3

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function project(input: Projection): Projection {
  const source: Record<string, unknown> = isRecord(input) ? input : {}
  let truncated = source.truncated === true
  const out: Projection = { ...source, text: "" }

  if (typeof source.text === "string") {
    if (source.text.length > LIMITS.textChars) {
      out.text = source.text.slice(0, LIMITS.textChars)
      truncated = true
    } else {
      out.text = source.text
    }
  }

  if (source.sentences === undefined) {
    delete out.sentences
  } else if (Array.isArray(source.sentences)) {
    if (source.sentences.length > LIMITS.sentences) truncated = true
    out.sentences = source.sentences.slice(0, LIMITS.sentences).map(item => {
      const sentence = typeof item === "string" ? item : String(item)
      if (sentence.length > LIMITS.textChars) {
        truncated = true
        return sentence.slice(0, LIMITS.textChars)
      }
      return sentence
    })
  } else {
    delete out.sentences
  }

  if (source.attachments === undefined) {
    delete out.attachments
  } else if (Array.isArray(source.attachments)) {
    if (source.attachments.length > LIMITS.attachments) truncated = true
    out.attachments = source.attachments.slice(0, LIMITS.attachments).map(item => {
      const attachment: Attachment = isRecord(item) ? { ...item } : {}
      if (typeof attachment.text === "string" && attachment.text.length > LIMITS.attachmentChars) {
        attachment.text = attachment.text.slice(0, LIMITS.attachmentChars)
        truncated = true
      }
      return attachment
    })
  } else {
    delete out.attachments
  }

  if (source.facts === undefined) {
    delete out.facts
  } else if (isRecord(source.facts)) {
    const entries = Object.entries(source.facts)
    if (entries.length > LIMITS.factKeys) truncated = true
    const facts: Record<string, SignalValue | string[]> = {}
    for (const [key, value] of entries.slice(0, LIMITS.factKeys)) {
      if (typeof value === "boolean" || typeof value === "number") {
        facts[key] = value
      } else if (Array.isArray(value)) {
        if (value.length > LIMITS.factItems) truncated = true
        facts[key] = value.slice(0, LIMITS.factItems).map(item => {
          const text = typeof item === "string" ? item : String(item)
          if (text.length > LIMITS.factStringChars) {
            truncated = true
            return text.slice(0, LIMITS.factStringChars)
          }
          return text
        })
      }
    }
    out.facts = facts
  } else {
    delete out.facts
  }

  if (source.addressee === undefined || typeof source.addressee !== "string") {
    delete out.addressee
  }

  out.truncated = truncated
  return out
}

export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[æÆ]/g, "ae")
    .replace(/[œŒ]/g, "oe")
    .replace(/[ßẞ]/g, "ss")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
}

const CLOSING_MARKS = "»”\"’')]"

export function splitSentences(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return []
  const sentences: string[] = []
  let start = 0

  const push = (end: number): void => {
    const sentence = text.slice(start, end).trim()
    if (sentence !== "") sentences.push(sentence)
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\r" || ch === "\n") {
      push(i)
      if (ch === "\r" && text[i + 1] === "\n") i++
      start = i + 1
      continue
    }
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…") continue
    let end = i + 1
    let j = i + 1
    let absorbed = false
    while (j < text.length) {
      const after = text[j] ?? ""
      if (CLOSING_MARKS.includes(after)) {
        j++
        end = j
        absorbed = true
        continue
      }
      if (!absorbed && (after === " " || after === "\t")) {
        let k = j
        while (k < text.length && (text[k] === " " || text[k] === "\t")) k++
        if (k < text.length && CLOSING_MARKS.includes(text[k] ?? "")) {
          j = k
          continue
        }
      }
      break
    }
    const next = text[j]
    if (next === undefined || /\s/.test(next)) {
      push(end)
      start = end
      continue
    }
    const immediate = text[i + 1]
    if (immediate === undefined || /\s/.test(immediate) || CLOSING_MARKS.includes(immediate ?? "")) {
      push(i + 1)
      start = i + 1
    }
  }

  push(text.length)
  return sentences
}

function removeQuotations(text: string): string {
  return text
    .replace(/«[^»]*»/g, " ")
    .replace(/“[^”]*”/g, " ")
    .replace(/"[^"]*"/g, " ")
    .split(/\r?\n/)
    .filter(line => !/^\s*>/.test(line))
    .join("\n")
}

function containsPattern(sentence: string, pattern: string): boolean {
  if (pattern === "") return false
  const patternChars = [...pattern]
  const startsWithLetter = LETTER.test(patternChars[0] ?? "")
  const endsWithLetter = LETTER.test(patternChars.at(-1) ?? "")
  let from = 0
  while (from <= sentence.length - pattern.length) {
    const index = sentence.indexOf(pattern, from)
    if (index === -1) return false
    const before = index === 0 ? "" : ([...sentence.slice(0, index)].at(-1) ?? "")
    const afterIndex = index + pattern.length
    const after = afterIndex >= sentence.length ? "" : ([...sentence.slice(afterIndex)][0] ?? "")
    const beforeOk = !startsWithLetter || before === "" || !LETTER.test(before)
    const afterOk = !endsWithLetter || after === "" || !LETTER.test(after)
    if (beforeOk && afterOk) {
      return true
    }
    from = index + 1
  }
  return false
}

export type PatternDirective =
  | { kind: "ignore-quotes" }
  | { kind: "regex" }
  | { kind: "regex-from"; fact: string }
  | { kind: "source"; attachmentKind?: string }
  | { kind: "require-words"; fact: string }
  | { kind: "require-phrases"; fact: string }
  | { kind: "unless-listed"; fact: string }
  | { kind: "alone"; companion: string }

/** Parse one `#!` line; undefined when the directive is not supported. */
export function parsePatternDirective(line: string): PatternDirective | undefined {
  const value = line.trim()
  if (value === DIRECTIVE_IGNORE_QUOTES) return { kind: "ignore-quotes" }
  if (value === DIRECTIVE_REGEX) return { kind: "regex" }
  const regexFrom = DIRECTIVE_REGEX_FROM.exec(value)
  if (regexFrom !== null) return { kind: "regex-from", fact: regexFrom[1]! }
  const source = DIRECTIVE_SOURCE.exec(value)
  if (source !== null) {
    return source[1] === undefined
      ? { kind: "source" }
      : { kind: "source", attachmentKind: source[1] }
  }
  const requireWords = DIRECTIVE_REQUIRE_WORDS.exec(value)
  if (requireWords !== null) return { kind: "require-words", fact: requireWords[1]! }
  const requirePhrases = DIRECTIVE_REQUIRE_PHRASES.exec(value)
  if (requirePhrases !== null) return { kind: "require-phrases", fact: requirePhrases[1]! }
  const unlessListed = DIRECTIVE_UNLESS_LISTED.exec(value)
  if (unlessListed !== null) return { kind: "unless-listed", fact: unlessListed[1]! }
  const alone = DIRECTIVE_ALONE.exec(value)
  if (alone !== null) return { kind: "alone", companion: alone[1]! }
  return undefined
}

interface PatternFileShape {
  name: string
  patterns: string[]
  directives?: string[]
}

/** Directives are the single source of truth, whether supplied in `directives` or inline. */
function patternDirectiveLines(file: PatternFileShape): string[] {
  const lines: string[] = []
  for (const raw of file.directives ?? []) {
    const line = raw.trim()
    if (line === "") continue
    if (parsePatternDirective(line) === undefined) {
      throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
    }
    lines.push(line)
  }
  let seenPattern = false
  for (const raw of file.patterns) {
    const line = raw.trim()
    if (line === "") continue
    if (line.startsWith("#!")) {
      if (seenPattern) {
        throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
      }
      if (parsePatternDirective(line) === undefined) {
        throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
      }
      lines.push(line)
      continue
    }
    if (line.startsWith("#")) continue
    seenPattern = true
  }
  return lines
}

function regexFromFactOf(file: PatternFileShape): string | undefined {
  for (const line of patternDirectiveLines(file)) {
    const directive = parsePatternDirective(line)
    if (directive?.kind === "regex-from") return directive.fact
  }
  return undefined
}

function extractWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const match of fold(text).matchAll(WORD)) {
    const word = match[0]
    if (word.length >= MIN_WORD_LENGTH) out.add(word)
  }
  return out
}

function wordList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return undefined
    out.push(item)
  }
  return out
}

function stringFactList(
  facts: Record<string, SignalValue | string[]> | undefined,
  fact: string,
): string[] | undefined {
  if (facts === undefined) return undefined
  return wordList(facts[fact])
}

/**
 * Type-check a raw string-array fact but use only what projection kept: raw
 * entries are checked up to `LIMITS.factItems`, and facts dropped by projection
 * are ignored. An absent fact is reported by the caller that requires it.
 */
export function resolveStringFactList(
  label: string,
  directive: string,
  fact: string,
  rawFacts: Projection["facts"],
  boundedFacts: Projection["facts"],
): { list: string[]; errors: string[] } {
  const empty = { list: [], errors: [] as string[] }
  if (rawFacts !== undefined && !isRecord(rawFacts)) {
    return {
      list: [],
      errors: [`${label}: ${directive} fact "${fact}" requires projection.facts to be an object`],
    }
  }
  if (!isRecord(rawFacts) || !(fact in rawFacts)) return empty
  const entries = rawFacts[fact]
  if (!Array.isArray(entries)) {
    return { list: [], errors: [`${label}: ${directive} fact "${fact}" must be an array of strings`] }
  }
  const bounded = isRecord(boundedFacts) ? boundedFacts[fact] : undefined
  if (!Array.isArray(bounded)) return empty
  const errors: string[] = []
  const count = Math.min(entries.length, LIMITS.factItems)
  for (let index = 0; index < count; index++) {
    if (typeof entries[index] !== "string") {
      errors.push(`${label}: ${directive} fact "${fact}" entry ${index}: expected a string`)
    }
  }
  return { list: bounded as string[], errors }
}

/**
 * Type-check the raw fact but compile only what projection kept: raw entries are
 * checked up to `LIMITS.factItems`, and facts dropped by projection are ignored.
 */
export function resolveRegexFromFact(
  label: string,
  fact: string,
  rawFacts: unknown,
  boundedFacts: Projection["facts"],
): { lines: string[]; errors: string[] } {
  const empty = { lines: [], errors: [] as string[] }
  if (rawFacts !== undefined && !isRecord(rawFacts)) {
    return { lines: [], errors: [`${label}: regex-from fact "${fact}" requires projection.facts to be an object`] }
  }
  if (!isRecord(rawFacts) || !(fact in rawFacts)) return empty
  const entries = rawFacts[fact]
  if (!Array.isArray(entries)) {
    return { lines: [], errors: [`${label}: regex-from fact "${fact}" must be an array of strings`] }
  }
  const bounded = isRecord(boundedFacts) ? boundedFacts[fact] : undefined
  if (!Array.isArray(bounded)) return empty
  const errors: string[] = []
  const count = Math.min(entries.length, LIMITS.factItems)
  for (let index = 0; index < count; index++) {
    if (typeof entries[index] !== "string") {
      errors.push(`${label}: regex-from fact "${fact}" entry ${index}: expected a string`)
    }
  }
  return { lines: bounded as string[], errors }
}

function bodyHasQuantifier(body: string): boolean {
  let inClass = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      continue
    }
    if (ch === "[") {
      inClass = true
      continue
    }
    if (ch === "(") {
      // Skip group prefix like ?: ?= ?! ?<name>
      if (body[i + 1] === "?") {
        i++
        continue
      }
      continue
    }
    if (ch === "*" || ch === "+") return true
    if (ch === "?") return true
    if (ch === "{") {
      if (/^\{\d+(?:,\d*)?\}/.test(body.slice(i))) return true
    }
  }
  return false
}

function bodyHasTopLevelAlternation(body: string): boolean {
  let depth = 0
  let inClass = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      continue
    }
    if (ch === "[") {
      inClass = true
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (ch === "|" && depth === 0) return true
  }
  return false
}

/**
 * Check a regex pattern for the engine's safe subset. Returns an error message,
 * or undefined when the pattern is accepted.
 *
 * Rejected: lookbehind (`(?<=`, `(?<!`), backreferences, a group that holds a
 * quantifier or a top-level alternation and is itself repeated without an upper
 * bound (`(a+)+`, `(a|aa)+`), a pattern longer than 512 characters, an invalid
 * expression and an expression that matches the empty string.
 */
export function validateRegexPattern(source: string): string | undefined {
  if (source.length > MAX_REGEX_CHARS) return `regex longer than ${MAX_REGEX_CHARS} characters`
  if (/\(\?<[=!]/.test(source)) {
    return "lookbehind is not supported (use a bounded pattern and a negative signal)"
  }
  if (/\\[1-9]|\\k</.test(source)) return "backreferences are not supported"
  // Walk the groups: a repeated-without-bound group may not contain a quantifier
  // or top-level alternation (both can backtrack catastrophically on mismatch).
  const stack: number[] = []
  let inClass = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      continue
    }
    if (ch === "[") inClass = true
    else if (ch === "(") stack.push(i)
    else if (ch === ")") {
      const open = stack.pop()
      if (open === undefined) break
      const rest = source.slice(i + 1)
      const repeated = /^(?:[*+]|\{\d+,\})/.test(rest)
      const body = source.slice(open + 1, i).replace(/^\?[:=!>]/, "").replace(/^\?<[^>]+>/, "")
      if (repeated && bodyHasQuantifier(body)) {
        return "a group holding a quantifier may not be repeated without an upper bound"
      }
      if (repeated && bodyHasTopLevelAlternation(body)) {
        return "a group containing top-level alternation may not be repeated without an upper bound"
      }
    }
  }
  let compiled: RegExp
  try {
    compiled = new RegExp(source, "u")
  } catch (error) {
    return `invalid regex: ${error instanceof Error ? error.message : String(error)}`
  }
  if (compiled.test("")) return "regex matches the empty string"
  return undefined
}

interface CompiledPatternFile {
  name: string
  patterns: string[]
  regexes: RegExp[]
  regex: boolean
  regexFromFact?: string
  ignoreQuotes: boolean
  source: "text" | "attachments"
  attachmentKind?: string
  requireWordsFact?: string
  requirePhrasesFact?: string
  unlessListedFact?: string
  aloneCompanion?: string
}

function compilePatternFile(file: PatternFileShape, regexFromLines?: string[]): CompiledPatternFile {
  let ignoreQuotes = false
  let regex = false
  let staticRegex = false
  let regexFromFact: string | undefined
  let source: "text" | "attachments" = "text"
  let attachmentKind: string | undefined
  let requireWordsFact: string | undefined
  let requirePhrasesFact: string | undefined
  let unlessListedFact: string | undefined
  let aloneCompanion: string | undefined
  const apply = (line: string): void => {
    const directive = parsePatternDirective(line)
    if (directive === undefined) {
      throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
    }
    if (directive.kind === "ignore-quotes") ignoreQuotes = true
    else if (directive.kind === "regex") {
      regex = true
      staticRegex = true
    } else if (directive.kind === "regex-from") {
      if (staticRegex || regexFromFact !== undefined) {
        throw new Error(`pattern file ${file.name}: regex-from cannot be combined with static patterns or another regex-from fact`)
      }
      if (requireWordsFact !== undefined) {
        throw new Error(`pattern file ${file.name}: regex-from cannot be combined with #! require-words: ${requireWordsFact}`)
      }
      if (requirePhrasesFact !== undefined) {
        throw new Error(`pattern file ${file.name}: regex-from cannot be combined with #! require-phrases: ${requirePhrasesFact}`)
      }
      if (unlessListedFact !== undefined) {
        throw new Error(`pattern file ${file.name}: regex-from cannot be combined with #! unless-listed: ${unlessListedFact}`)
      }
      regexFromFact = directive.fact
      regex = true
    } else if (directive.kind === "source") {
      source = "attachments"
      attachmentKind = directive.attachmentKind
    } else if (directive.kind === "require-words") {
      if (regexFromFact !== undefined) {
        throw new Error(`pattern file ${file.name}: regex-from cannot be combined with #! require-words: ${directive.fact}`)
      }
      if (requirePhrasesFact !== undefined || unlessListedFact !== undefined) {
        throw new Error(`pattern file ${file.name}: require-words cannot be combined with #! require-phrases or #! unless-listed`)
      }
      if (requireWordsFact !== undefined && requireWordsFact !== directive.fact) {
        throw new Error(`pattern file ${file.name}: conflicting require-words facts "${requireWordsFact}" and "${directive.fact}"`)
      }
      requireWordsFact = directive.fact
    } else if (directive.kind === "require-phrases") {
      if (regexFromFact !== undefined || requireWordsFact !== undefined) {
        throw new Error(`pattern file ${file.name}: require-phrases cannot be combined with #! regex-from or #! require-words`)
      }
      if (unlessListedFact !== undefined) {
        throw new Error(`pattern file ${file.name}: unless-listed cannot be combined with #! require-phrases`)
      }
      if (requirePhrasesFact !== undefined && requirePhrasesFact !== directive.fact) {
        throw new Error(`pattern file ${file.name}: conflicting require-phrases facts "${requirePhrasesFact}" and "${directive.fact}"`)
      }
      requirePhrasesFact = directive.fact
    } else if (directive.kind === "unless-listed") {
      if (requireWordsFact !== undefined || regexFromFact !== undefined || requirePhrasesFact !== undefined) {
        throw new Error(`pattern file ${file.name}: unless-listed cannot be combined with #! require-words, #! regex-from or #! require-phrases`)
      }
      if (unlessListedFact !== undefined && unlessListedFact !== directive.fact) {
        throw new Error(`pattern file ${file.name}: conflicting unless-listed facts "${unlessListedFact}" and "${directive.fact}"`)
      }
      unlessListedFact = directive.fact
    } else {
      if (aloneCompanion !== undefined && aloneCompanion !== directive.companion) {
        throw new Error(`pattern file ${file.name}: conflicting alone companions "${aloneCompanion}" and "${directive.companion}"`)
      }
      aloneCompanion = directive.companion
    }
  }
  for (const line of patternDirectiveLines(file)) apply(line)
  if (regexFromFact !== undefined && staticRegex) {
    throw new Error(`pattern file ${file.name}: regex-from cannot be combined with #! regex: true`)
  }
  const lines: string[] = []
  for (const rawLine of file.patterns) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    lines.push(line)
  }
  if (regexFromFact !== undefined) {
    if (lines.length > 0) {
      throw new Error(`pattern file ${file.name}: regex-from pattern files must not contain pattern lines`)
    }
    lines.push(...(regexFromLines ?? []))
  }
  const patterns: string[] = []
  const regexes: RegExp[] = []
  const seen = new Set<string>()
  for (const [index, line] of lines.entries()) {
    if (regex || regexFromFact !== undefined) {
      const problem = validateRegexPattern(line)
      if (problem !== undefined) {
        const detail = regexFromFact !== undefined
          ? `fact "${regexFromFact}" entry ${index}: pattern "${line}": ${problem}`
          : `pattern "${line}": ${problem}`
        throw new Error(`pattern file ${file.name}: ${detail}`)
      }
      if (seen.has(line)) continue
      seen.add(line)
      patterns.push(line)
      regexes.push(new RegExp(line, "u"))
      continue
    }
    const folded = fold(line)
    if (folded === "" || seen.has(folded)) continue
    seen.add(folded)
    patterns.push(folded)
  }
  if (requireWordsFact !== undefined && patterns.length > 0) {
    throw new Error(`pattern file ${file.name}: require-words pattern files must not contain pattern lines`)
  }
  if (requirePhrasesFact !== undefined && patterns.length > 0) {
    throw new Error(`pattern file ${file.name}: require-phrases pattern files must not contain pattern lines`)
  }
  if (unlessListedFact !== undefined && patterns.length === 0) {
    throw new Error(`pattern file ${file.name}: unless-listed pattern files must contain pattern lines`)
  }
  const compiled: CompiledPatternFile = {
    name: file.name,
    patterns,
    regexes,
    regex,
    ignoreQuotes,
    source,
  }
  if (regexFromFact !== undefined) compiled.regexFromFact = regexFromFact
  if (attachmentKind !== undefined) compiled.attachmentKind = attachmentKind
  if (requireWordsFact !== undefined) compiled.requireWordsFact = requireWordsFact
  if (requirePhrasesFact !== undefined) compiled.requirePhrasesFact = requirePhrasesFact
  if (unlessListedFact !== undefined) compiled.unlessListedFact = unlessListedFact
  if (aloneCompanion !== undefined) compiled.aloneCompanion = aloneCompanion
  return compiled
}

function sourceSentences(projected: Projection, file: CompiledPatternFile): string[] {
  const clean = file.ignoreQuotes ? removeQuotations : (text: string) => text
  if (file.source === "attachments") {
    const out: string[] = []
    let chars = 0
    for (const attachment of projected.attachments ?? []) {
      if (file.attachmentKind !== undefined && attachment.kind !== file.attachmentKind) continue
      if (typeof attachment.text !== "string") continue
      for (const sentence of splitSentences(clean(attachment.text))) {
        if (out.length >= LIMITS.sentences || chars >= LIMITS.textChars) {
          return out
        }
        out.push(sentence)
        chars += sentence.length
      }
    }
    return out
  }
  return projected.sentences?.map(clean) ?? splitSentences(clean(projected.text))
}

/** For each sentence, how many distinct patterns of the file it matches. */
function matchCounts(projected: Projection, file: CompiledPatternFile): Array<{ sentence: string; hits: number }> {
  const out: Array<{ sentence: string; hits: number }> = []
  for (const sentence of sourceSentences(projected, file)) {
    const folded = fold(sentence)
    const hits = file.regex
      ? file.regexes.filter(re => re.test(folded)).length
      : file.patterns.filter(pattern => containsPattern(folded, pattern)).length
    out.push({ sentence, hits })
  }
  return out
}

function matchingSentences(projected: Projection, file: CompiledPatternFile): string[] {
  return matchCounts(projected, file)
    .filter(entry => entry.hits > 0)
    .map(entry => entry.sentence)
}

function resolveRequireWords(file: CompiledPatternFile, projected: Projection): Set<string> {
  const fact = file.requireWordsFact
  if (fact === undefined) return new Set()
  const facts = projected.facts
  if (facts === undefined || !(fact in facts)) {
    throw new Error(`pattern file ${file.name}: require-words fact "${fact}" is missing from projection.facts`)
  }
  const list = stringFactList(facts, fact)
  if (list === undefined) {
    throw new Error(`pattern file ${file.name}: require-words fact "${fact}" must be an array of strings`)
  }
  const words = new Set<string>()
  for (const item of list) {
    for (const word of extractWords(item)) words.add(word)
  }
  return words
}

function matchesRequireWordsSentence(foldedSentence: string, words: ReadonlySet<string>): boolean {
  if (words.size === 0) return false
  for (const word of extractWords(foldedSentence)) {
    if (words.has(word)) return true
  }
  return false
}

function extractWordSequence(text: string): string[] {
  const out: string[] = []
  for (const match of fold(text).matchAll(WORD)) out.push(match[0])
  return out
}

function containsWordSequence(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || phrase.length > words.length) return false
  outer: for (let start = 0; start <= words.length - phrase.length; start++) {
    for (let offset = 0; offset < phrase.length; offset++) {
      if (words[start + offset] !== phrase[offset]) continue outer
    }
    return true
  }
  return false
}

function resolveRequirePhrases(file: CompiledPatternFile, projected: Projection): string[][] {
  const fact = file.requirePhrasesFact
  if (fact === undefined) return []
  const facts = projected.facts
  if (facts === undefined || !(fact in facts)) {
    throw new Error(`pattern file ${file.name}: require-phrases fact "${fact}" is missing from projection.facts`)
  }
  const list = stringFactList(facts, fact)
  if (list === undefined) {
    throw new Error(`pattern file ${file.name}: require-phrases fact "${fact}" must be an array of strings`)
  }
  const phrases: string[][] = []
  for (const item of list) {
    if (fold(item).length < MIN_WORD_LENGTH) continue
    const phrase = extractWordSequence(item)
    if (phrase.length > 0) phrases.push(phrase)
  }
  return phrases
}

function matchesRequirePhrasesSentence(foldedSentence: string, phrases: readonly string[][]): boolean {
  const words = extractWordSequence(foldedSentence)
  return phrases.some(phrase => containsWordSequence(words, phrase))
}

function requirePhrasesCounts(
  projected: Projection,
  file: CompiledPatternFile,
): Array<{ sentence: string; hits: number }> {
  const phrases = resolveRequirePhrases(file, projected)
  const out: Array<{ sentence: string; hits: number }> = []
  for (const sentence of sourceSentences(projected, file)) {
    const folded = fold(sentence)
    out.push({ sentence, hits: matchesRequirePhrasesSentence(folded, phrases) ? 1 : 0 })
  }
  return out
}

function requireWordsCounts(
  projected: Projection,
  file: CompiledPatternFile,
): Array<{ sentence: string; hits: number }> {
  const words = resolveRequireWords(file, projected)
  const out: Array<{ sentence: string; hits: number }> = []
  for (const sentence of sourceSentences(projected, file)) {
    const folded = fold(sentence)
    out.push({ sentence, hits: matchesRequireWordsSentence(folded, words) ? 1 : 0 })
  }
  return out
}

function resolveUnlessListed(file: CompiledPatternFile, projected: Projection): string[] {
  const fact = file.unlessListedFact
  if (fact === undefined) return []
  assertStringFactArray("unless-listed", file.name, fact, projected.facts)
  const list = stringFactList(projected.facts, fact)
  if (list === undefined) {
    throw new Error(`pattern file ${file.name}: unless-listed fact "${fact}" must be an array of strings`)
  }
  return list.map(fold)
}

function matchOccurrences(foldedSentence: string, file: CompiledPatternFile): string[] {
  const out: string[] = []
  if (file.regex) {
    for (const regex of file.regexes) {
      const global = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`)
      let match: RegExpExecArray | null
      while ((match = global.exec(foldedSentence)) !== null) {
        const value = match[0]
        if (value !== "") out.push(value)
        else global.lastIndex++
      }
    }
    return out
  }
  for (const pattern of file.patterns) {
    const patternChars = [...pattern]
    const startsWithLetter = LETTER.test(patternChars[0] ?? "")
    const endsWithLetter = LETTER.test(patternChars.at(-1) ?? "")
    let from = 0
    while (from <= foldedSentence.length - pattern.length) {
      const index = foldedSentence.indexOf(pattern, from)
      if (index === -1) break
      const before = index === 0 ? "" : ([...foldedSentence.slice(0, index)].at(-1) ?? "")
      const afterIndex = index + pattern.length
      const after = afterIndex >= foldedSentence.length ? "" : ([...foldedSentence.slice(afterIndex)][0] ?? "")
      if (
        (!startsWithLetter || before === "" || !LETTER.test(before)) &&
        (!endsWithLetter || after === "" || !LETTER.test(after))
      ) {
        out.push(pattern)
      }
      from = index + 1
    }
  }
  return out
}

function unlessListedValue(projected: Projection, file: CompiledPatternFile): boolean {
  const list = resolveUnlessListed(file, projected)
  for (const sentence of sourceSentences(projected, file)) {
    for (const occurrence of matchOccurrences(fold(sentence), file)) {
      if (!list.some(element => element === occurrence || element.includes(occurrence))) return true
    }
  }
  return false
}

function countsForFile(
  projected: Projection,
  file: CompiledPatternFile,
): Array<{ sentence: string; hits: number }> {
  if (file.requireWordsFact !== undefined) return requireWordsCounts(projected, file)
  if (file.requirePhrasesFact !== undefined) return requirePhrasesCounts(projected, file)
  return matchCounts(projected, file)
}

function assertStringFactArray(
  directive: string,
  fileName: string,
  factName: string,
  facts: Record<string, SignalValue | string[]> | undefined,
): void {
  if (facts === undefined || !(factName in facts)) {
    throw new Error(`pattern file ${fileName}: ${directive} fact "${factName}" is missing from projection.facts`)
  }
  if (stringFactList(facts, factName) === undefined) {
    throw new Error(`pattern file ${fileName}: ${directive} fact "${factName}" must be an array of strings`)
  }
}

function validatePackDeclarations(
  pack: RulesPack,
  projected: Projection,
  rawFacts: Projection["facts"] = projected.facts,
): CompiledPatternFile[] {
  const compiled: CompiledPatternFile[] = []
  const compiledByName = new Map<string, CompiledPatternFile>()
  for (const file of pack.patterns ?? []) {
    let regexFromLines: string[] | undefined
    const regexFromFact = regexFromFactOf(file)
    if (regexFromFact !== undefined) {
      const resolved = resolveRegexFromFact(
        `pattern file ${file.name}`,
        regexFromFact,
        rawFacts,
        projected.facts,
      )
      if (resolved.errors.length > 0) throw new Error(resolved.errors[0])
      regexFromLines = resolved.lines
    }
    const entry = compilePatternFile(file, regexFromLines)
    compiled.push(entry)
    // Last occurrence wins for name-based lookups.
    compiledByName.set(entry.name, entry)
  }
  for (const file of compiledByName.values()) {
    if (file.requireWordsFact !== undefined) {
      assertStringFactArray("require-words", file.name, file.requireWordsFact, projected.facts)
    }
    if (file.requirePhrasesFact !== undefined) {
      const resolved = resolveStringFactList(
        `pattern file ${file.name}`,
        "require-phrases",
        file.requirePhrasesFact,
        rawFacts,
        projected.facts,
      )
      if (resolved.errors.length > 0) throw new Error(resolved.errors[0])
      assertStringFactArray("require-phrases", file.name, file.requirePhrasesFact, projected.facts)
    }
    if (file.unlessListedFact !== undefined) {
      const resolved = resolveStringFactList(
        `pattern file ${file.name}`,
        "unless-listed",
        file.unlessListedFact,
        rawFacts,
        projected.facts,
      )
      if (resolved.errors.length > 0) throw new Error(resolved.errors[0])
      assertStringFactArray("unless-listed", file.name, file.unlessListedFact, projected.facts)
    }
    if (file.aloneCompanion !== undefined) {
      const companion = compiledByName.get(file.aloneCompanion)
      if (companion === undefined) {
        throw new Error(`pattern file ${file.name}: alone companion "${file.aloneCompanion}" does not exist`)
      }
      if (file.source !== companion.source || file.attachmentKind !== companion.attachmentKind || file.ignoreQuotes !== companion.ignoreQuotes) {
        throw new Error(
          `pattern file ${file.name}: alone companion "${file.aloneCompanion}" must use the same source and ignore-quotes settings`,
        )
      }
    }
  }
  return compiled
}

export function findPatternExcerpt(pack: RulesPack, projection: Projection): string | undefined {
  const bounded = project(projection)
  const rawFacts = isRecord(projection) ? projection.facts : undefined
  const compiled = validatePackDeclarations(pack, bounded, rawFacts)
  for (const file of compiled) {
    const match = countsForFile(bounded, file).find(entry => entry.hits > 0)
    if (match !== undefined) return match.sentence.trim().slice(0, 280)
  }
  return undefined
}

function factSignalValue(value: SignalValue | string[]): SignalValue | undefined {
  if (Array.isArray(value)) return value.length
  if (typeof value === "boolean" || typeof value === "number") return value
  return undefined
}

export function computeSignals(pack: RulesPack, projection: Projection): Record<string, SignalValue> {
  const projected = project(projection)
  const signals: Record<string, SignalValue> = {}

  if (projected.facts !== undefined) {
    for (const [name, value] of Object.entries(projected.facts)) {
      const signal = factSignalValue(value)
      if (signal !== undefined) signals[name] = signal
    }
  }

  const rawFacts = isRecord(projection) ? projection.facts : undefined
  const compiled = validatePackDeclarations(pack, projected, rawFacts)
  const countsByName = new Map<string, Array<{ sentence: string; hits: number }>>()
  for (const file of compiled) {
    const counts = countsForFile(projected, file)
    countsByName.set(file.name, counts)
    const count = counts.filter(entry => entry.hits > 0).length
    signals[`form.${file.name}`] = count > 0
    signals[`form.${file.name}.count`] = count
    signals[`form.${file.name}.together`] = counts.some(entry => entry.hits >= 2)
    if (file.unlessListedFact !== undefined) {
      signals[`form.${file.name}.unlisted`] = unlessListedValue(projected, file)
    }
  }

  for (const file of compiled) {
    if (file.aloneCompanion === undefined) continue
    const self = countsByName.get(file.name) ?? []
    const other = countsByName.get(file.aloneCompanion) ?? []
    let alone = false
    for (let i = 0; i < self.length; i++) {
      if ((self[i]?.hits ?? 0) > 0 && (other[i]?.hits ?? 0) === 0) {
        alone = true
        break
      }
    }
    signals[`form.${file.name}.alone`] = alone
  }

  return signals
}
