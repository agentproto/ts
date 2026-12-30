/**
 * A small YAML subset parser for Goose's `config.yaml`: mappings, nested
 * mappings, scalar lists, quoted/plain scalars, `#` comments and literal /
 * folded block scalars. It is not a general YAML implementation; Goose's
 * `extensions:` block is the target. Errors carry only a line number.
 */

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue }

interface Line {
  indent: number
  content: string
  rawIndex: number
  lineNumber: number
}

class YamlError extends Error {
  constructor(line: number, reason: string) {
    super(`YAML parse error (line ${line}): ${reason}`)
    this.name = "YamlError"
  }
}

function stripComment(raw: string): string {
  let quote: "'" | '"' | undefined
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i)
  }
  return raw
}

function splitKeyColon(content: string): number {
  let quote: "'" | '"' | undefined
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ":" && (i + 1 === content.length || /\s/.test(content[i + 1]!))) return i
  }
  return -1
}

function parseQuoted(value: string, lineNumber: number): string {
  const quote = value[0]
  if (quote !== '"' && quote !== "'") {
    throw new YamlError(lineNumber, "invalid quoted scalar")
  }
  if (value.length < 2 || value[value.length - 1] !== quote) {
    throw new YamlError(lineNumber, "unterminated quoted scalar")
  }
  if (quote === '"') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (typeof parsed !== "string") throw new Error("not a string")
      return parsed
    } catch {
      throw new YamlError(lineNumber, "invalid double-quoted scalar")
    }
  }
  return value.slice(1, -1).replaceAll("''", "'")
}

function parseInlineCollection(value: string, lineNumber: number): YamlValue {
  try {
    const parsed = JSON.parse(value) as unknown
    if (Array.isArray(parsed) || (parsed !== null && typeof parsed === "object")) return parsed as YamlValue
  } catch {
    // fall through
  }
  throw new YamlError(lineNumber, "unsupported inline collection")
}

function parseScalar(text: string, lineNumber = 0): YamlValue {
  const value = text.trim()
  if (value.startsWith('"') || value.startsWith("'")) {
    return parseQuoted(value, lineNumber)
  }
  if (value === "[" || value === "{") return parseInlineCollection(value, lineNumber)
  if (value.startsWith("[") || value.startsWith("{")) return parseInlineCollection(value, lineNumber)
  if (value === "true") return true
  if (value === "false") return false
  if (value === "null" || value === "~" || value === "") return null
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function parseKey(text: string, lineNumber: number): string {
  const key = text.trim()
  if (key.startsWith('"') || key.startsWith("'")) {
    return parseQuoted(key, lineNumber) ?? key
  }
  return key
}

export function parseSimpleYaml(text: string): Record<string, unknown> {
  const rawLines = text.split(/\r?\n/)
  const lines: Line[] = []
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!
    const line = stripComment(rawLine)
    if (!line.trim()) continue
    lines.push({
      indent: line.length - line.trimStart().length,
      content: line.trim(),
      rawIndex: i,
      lineNumber: i + 1,
    })
  }
  let index = 0

  const parseBlock = (indent: number): YamlValue => {
    const line = lines[index]
    if (!line) return {}
    return line.content === "-" || line.content.startsWith("- ") ? parseList(indent) : parseMap(indent)
  }

  const readBlockScalar = (style: "|" | ">", chomp: "" | "-" | "+", explicitIndent: number, parentIndent: number, headerLine: Line): string => {
    const collected: string[] = []
    let j = headerLine.rawIndex + 1
    let minIndent = Number.POSITIVE_INFINITY
    while (j < rawLines.length) {
      const raw = rawLines[j]!
      if (raw.trim() === "") {
        collected.push("")
        j++
        continue
      }
      const indent = raw.length - raw.trimStart().length
      if (indent <= parentIndent) break
      if (indent < minIndent) minIndent = indent
      collected.push(raw)
      j++
    }
    // Skip the logical lines consumed by the block scalar.
    while (index < lines.length && lines[index]!.rawIndex < j) index++
    if (collected.length === 0) return ""
    const contentIndent = explicitIndent > 0 ? parentIndent + explicitIndent : (Number.isFinite(minIndent) ? minIndent : parentIndent + 2)
    const dedented = collected.map(raw => {
      if (raw.trim() === "") return ""
      return raw.length >= contentIndent ? raw.slice(contentIndent) : raw.replace(/^\s*/, "")
    })
    let trailingBlanks = 0
    while (dedented.length > 0 && dedented[dedented.length - 1] === "") {
      dedented.pop()
      trailingBlanks++
    }
    let body: string
    if (style === "|") {
      body = dedented.join("\n")
    } else {
      let out = ""
      for (const part of dedented) {
        if (part === "") {
          out += "\n"
        } else {
          if (out.length > 0 && !out.endsWith("\n")) out += " "
          out += part
        }
      }
      body = out
    }
    if (body === "") return ""
    if (chomp === "-") return body
    if (chomp === "+") return `${body}\n${"\n".repeat(trailingBlanks)}`
    return `${body}\n`
  }

  const parseMap = (indent: number): { [key: string]: YamlValue } => {
    const out: { [key: string]: YamlValue } = {}
    while (index < lines.length) {
      const line = lines[index]!
      if (line.indent < indent) break
      if (line.indent > indent) throw new YamlError(line.lineNumber, "unexpected indentation")
      if (line.content === "-" || line.content.startsWith("- ")) break
      index++
      const colon = splitKeyColon(line.content)
      if (colon < 0) throw new YamlError(line.lineNumber, "expected a mapping key")
      const key = parseKey(line.content.slice(0, colon), line.lineNumber)
      const rest = line.content.slice(colon + 1).trim()
      const block = /^([|>])([+-]?)(\d*)$/.exec(rest)
      if (block) {
        const explicit = block[3] ? Number(block[3]) : 0
        out[key] = readBlockScalar(block[1] as "|" | ">", (block[2] || "") as "" | "-" | "+", explicit, indent, line)
      } else if (rest !== "") {
        out[key] = parseScalar(rest, line.lineNumber)
      } else if (index < lines.length && lines[index]!.indent > indent) {
        out[key] = parseBlock(lines[index]!.indent)
      } else {
        out[key] = null
      }
    }
    return out
  }

  const parseList = (indent: number): YamlValue[] => {
    const out: YamlValue[] = []
    while (index < lines.length) {
      const line = lines[index]!
      if (line.indent < indent) break
      if (line.indent > indent) throw new YamlError(line.lineNumber, "unexpected indentation")
      if (!(line.content === "-" || line.content.startsWith("- "))) break
      index++
      const rest = line.content === "-" ? "" : line.content.slice(2).trim()
      if (rest === "") {
        out.push(index < lines.length && lines[index]!.indent > indent ? parseBlock(lines[index]!.indent) : null)
      } else if (rest.startsWith('"') || rest.startsWith("'")) {
        out.push(parseScalar(rest, line.lineNumber))
      } else {
        out.push(parseScalar(rest, line.lineNumber))
      }
    }
    return out
  }

  if (lines.length === 0) return {}
  const value = parseBlock(lines[0]!.indent)
  if (index < lines.length) throw new YamlError(lines[index]!.lineNumber, "unexpected content")
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
