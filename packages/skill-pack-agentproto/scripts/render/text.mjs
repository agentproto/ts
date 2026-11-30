/** Small pure text helpers shared by the render functions. */

/** First sentence of a description (stops at the first `. `, `! ` or `? `, or a newline). */
export function firstSentence(text) {
  const flat = String(text ?? "").trim().split(/\n/)[0].trim()
  const m = /^(.*?[.!?])(?:\s|$)/.exec(flat)
  return (m ? m[1] : flat).trim()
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
      return { name, type: schemaType(p), description: firstSentence(p.description ?? ""), required: required.has(name) }
    })
  return {
    required: fields.filter((f) => f.required),
    optional: fields.filter((f) => !f.required),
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
