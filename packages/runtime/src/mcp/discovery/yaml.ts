/**
 * A small YAML subset parser for Goose's `config.yaml`: mappings, nested
 * mappings, scalar lists, quoted/plain scalars and `#` comments. It is not a
 * general YAML implementation; Goose's `extensions:` block is the target.
 */

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue }

interface Line {
  indent: number
  content: string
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

function parseScalar(text: string): YamlValue {
  const value = text.trim()
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value === "true") return true
  if (value === "false") return false
  if (value === "null" || value === "~" || value === "") return null
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function parseKey(text: string): string {
  const key = text.trim()
  if (key.startsWith('"') && key.endsWith('"') && key.length >= 2) {
    try {
      return JSON.parse(key) as string
    } catch {
      return key.slice(1, -1)
    }
  }
  if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    return key.slice(1, -1).replaceAll("''", "'")
  }
  return key
}

export function parseSimpleYaml(text: string): Record<string, unknown> {
  const lines: Line[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine)
    if (!line.trim()) continue
    lines.push({ indent: line.length - line.trimStart().length, content: line.trim() })
  }
  let index = 0

  const parseBlock = (indent: number): YamlValue => {
    const line = lines[index]
    if (!line) return {}
    return line.content === "-" || line.content.startsWith("- ") ? parseList(indent) : parseMap(indent)
  }

  const parseMap = (indent: number): { [key: string]: YamlValue } => {
    const out: { [key: string]: YamlValue } = {}
    while (index < lines.length) {
      const line = lines[index]!
      if (line.indent !== indent || line.content === "-" || line.content.startsWith("- ")) break
      index++
      const colon = splitKeyColon(line.content)
      if (colon < 0) throw new Error(`invalid YAML mapping line: ${line.content}`)
      const key = parseKey(line.content.slice(0, colon))
      const rest = line.content.slice(colon + 1).trim()
      if (rest !== "") {
        out[key] = parseScalar(rest)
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
      if (line.indent !== indent || !(line.content === "-" || line.content.startsWith("- "))) break
      index++
      const rest = line.content === "-" ? "" : line.content.slice(2).trim()
      if (rest === "") {
        out.push(index < lines.length && lines[index]!.indent > indent ? parseBlock(lines[index]!.indent) : null)
      } else {
        out.push(parseScalar(rest))
      }
    }
    return out
  }

  if (lines.length === 0) return {}
  const value = parseBlock(lines[0]!.indent)
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
