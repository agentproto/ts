/** Small pure text helpers shared by the render functions. */

const ABBREVIATIONS = ["e.g.", "i.e.", "etc.", "vs.", "cf."]

/**
 * First sentence of a description. A sentence ends at `.`, `!` or `?` followed by
 * whitespace or the end, but never inside parentheses or brackets, nor right after
 * an abbreviation such as `e.g.`, `i.e.`, `etc.`, `vs.`.
 */
export function firstSentence(text) {
  const flat = String(text ?? "").trim().split(/\n/)[0].trim()
  let depth = 0
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i]
    if (c === "(" || c === "[") depth++
    else if ((c === ")" || c === "]") && depth > 0) depth--
    else if (depth === 0 && (c === "." || c === "!" || c === "?") && (i + 1 === flat.length || /\s/.test(flat[i + 1]))) {
      const head = flat.slice(0, i + 1).toLowerCase()
      if (ABBREVIATIONS.some((a) => head.endsWith(a) && (head.length === a.length || /[\s(]/.test(head[head.length - a.length - 1])))) continue
      return flat.slice(0, i + 1).trim()
    }
  }
  return flat
}

/** Join lines and guarantee exactly one trailing newline. */
export function finish(lines) {
  return `${lines.join("\n").replace(/\s+$/, "")}\n`
}

/** Same as `finish` but without the trailing newline (a block spliced into a file). */
export function trimBlock(lines) {
  return lines.join("\n").replace(/\s+$/, "")
}

/** Fields of a JSON-schema object: required first, then optional, each sorted by name. */
export function schemaFields(inputSchema) {
  const props = inputSchema && typeof inputSchema === "object" ? (inputSchema.properties ?? {}) : {}
  const required = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : [])
  const fields = Object.keys(props)
    .sort()
    .map((name) => {
      const p = props[name] ?? {}
      return {
        name,
        type: schemaType(p),
        description: firstSentence(p.description ?? ""),
        required: required.has(name),
        deprecated: /deprecated/i.test(String(p.description ?? "")),
      }
    })
  const live = fields.filter((f) => !f.deprecated)
  return {
    required: live.filter((f) => f.required),
    optional: live.filter((f) => !f.required),
    deprecated: fields.filter((f) => f.deprecated),
  }
}

function schemaType(p) {
  if (Array.isArray(p.enum)) return p.enum.map((v) => JSON.stringify(v)).join(" | ")
  if (Array.isArray(p.type)) return p.type.join(" | ")
  if (p.type === "array") return `${p.items?.type ?? "any"}[]`
  if (Array.isArray(p.anyOf)) return p.anyOf.map(schemaType).join(" | ")
  return p.type ?? "any"
}

export function formatField(f) {
  return f.description ? `\`${f.name}\` (${f.type}): ${f.description}` : `\`${f.name}\` (${f.type})`
}
