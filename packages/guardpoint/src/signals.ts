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
const LETTER = /\p{L}/u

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

interface CompiledPatternFile {
  name: string
  patterns: string[]
  ignoreQuotes: boolean
}

function compilePatternFile(file: {
  name: string
  patterns: string[]
  directives?: string[]
}): CompiledPatternFile {
  let ignoreQuotes = false
  for (const rawDirective of file.directives ?? []) {
    const line = rawDirective.trim()
    if (line === "") continue
    if (line !== DIRECTIVE_IGNORE_QUOTES) {
      throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
    }
    ignoreQuotes = true
  }
  let seenPattern = false
  const patterns: string[] = []
  for (const rawLine of file.patterns) {
    const line = rawLine.trim()
    if (line === "") continue
    if (line.startsWith("#!")) {
      if (seenPattern || line !== DIRECTIVE_IGNORE_QUOTES) {
        throw new Error(`pattern file ${file.name}: unsupported directive "${line}"`)
      }
      ignoreQuotes = true
      continue
    }
    if (line.startsWith("#")) continue
    seenPattern = true
    const folded = fold(line)
    if (folded !== "") patterns.push(folded)
  }
  return { name: file.name, patterns, ignoreQuotes }
}

function matchingSentences(projected: Projection, file: CompiledPatternFile): string[] {
  const clean = file.ignoreQuotes ? removeQuotations : (text: string) => text
  const sentences = projected.sentences?.map(clean) ?? splitSentences(clean(projected.text))
  return sentences.filter(sentence => {
    const folded = fold(sentence)
    return file.patterns.some(pattern => containsPattern(folded, pattern))
  })
}

export function findPatternExcerpt(pack: RulesPack, projected: Projection): string | undefined {
  for (const file of pack.patterns) {
    const match = matchingSentences(projected, compilePatternFile(file))[0]
    if (match !== undefined) return match.trim().slice(0, 280)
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

  for (const file of pack.patterns ?? []) {
    const compiled = compilePatternFile(file)
    const count = matchingSentences(projected, compiled).length
    signals[`form.${compiled.name}`] = count > 0
    signals[`form.${compiled.name}.count`] = count
  }

  return signals
}
