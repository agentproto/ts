/** JSON pointer (RFC 6901) lookup, a deep equality and a small JSON Schema subset. */

export type PointerResult = { found: true; value: unknown } | { found: false }

export function getPointer(doc: unknown, pointer: string): PointerResult {
  if (pointer === "") return { found: true, value: doc }
  if (!pointer.startsWith("/")) return { found: false }
  let cur: unknown = doc
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~")
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) return { found: false }
      const i = Number(key)
      if (i >= cur.length) return { found: false }
      cur = cur[i]
    } else if (cur !== null && typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return { found: false }
      cur = (cur as Record<string, unknown>)[key]
    } else {
      return { found: false }
    }
  }
  return { found: true, value: cur }
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao)
  if (ak.length !== Object.keys(bo).length) return false
  return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]))
}

/** JSON with keys sorted recursively and no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const o = value as Record<string, unknown>
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`
}

// ── JSON Schema subset ─────────────────────────────────────────────────────

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description", "default", "examples", "format", "$comment"])
const VALIDATING = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "minimum", "maximum", "minLength", "maxLength", "pattern", "oneOf", "anyOf", "allOf",
])
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"])

/** Problems that make `schema` unusable (empty list = valid). Only the supported subset is accepted. */
export function checkJsonSchema(schema: unknown, path = "#"): string[] {
  if (typeof schema === "boolean") return []
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [`${path}: a schema must be an object or a boolean`]
  const s = schema as Record<string, unknown>
  const out: string[] = []
  for (const key of Object.keys(s)) {
    if (!VALIDATING.has(key) && !ANNOTATIONS.has(key)) out.push(`${path}: unsupported keyword "${key}"`)
  }
  if ("type" in s) {
    const types = Array.isArray(s.type) ? s.type : [s.type]
    for (const t of types) if (typeof t !== "string" || !TYPES.has(t)) out.push(`${path}/type: unknown type ${JSON.stringify(t)}`)
  }
  if ("enum" in s && !Array.isArray(s.enum)) out.push(`${path}/enum: must be an array`)
  if ("required" in s && !(Array.isArray(s.required) && s.required.every((r) => typeof r === "string"))) out.push(`${path}/required: must be an array of strings`)
  if ("pattern" in s) {
    try {
      new RegExp(String(s.pattern), "u")
    } catch {
      out.push(`${path}/pattern: invalid regular expression`)
    }
  }
  for (const k of ["minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"]) {
    if (k in s && typeof s[k] !== "number") out.push(`${path}/${k}: must be a number`)
  }
  if ("properties" in s) {
    const p = s.properties
    if (p === null || typeof p !== "object" || Array.isArray(p)) out.push(`${path}/properties: must be an object`)
    else for (const [k, v] of Object.entries(p)) out.push(...checkJsonSchema(v, `${path}/properties/${k}`))
  }
  if ("additionalProperties" in s) out.push(...checkJsonSchema(s.additionalProperties, `${path}/additionalProperties`))
  if ("items" in s) out.push(...checkJsonSchema(s.items, `${path}/items`))
  for (const k of ["oneOf", "anyOf", "allOf"]) {
    if (!(k in s)) continue
    const list = s[k]
    if (!Array.isArray(list) || list.length === 0) out.push(`${path}/${k}: must be a non-empty array`)
    else list.forEach((v, i) => out.push(...checkJsonSchema(v, `${path}/${k}/${i}`)))
  }
  return out
}

function typeMatches(t: string, v: unknown): boolean {
  switch (t) {
    case "string": return typeof v === "string"
    case "number": return typeof v === "number" && Number.isFinite(v)
    case "integer": return typeof v === "number" && Number.isInteger(v)
    case "boolean": return typeof v === "boolean"
    case "null": return v === null
    case "array": return Array.isArray(v)
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v)
    default: return false
  }
}

/** Violations of `schema` by `value` (empty list = valid). Assumes `checkJsonSchema(schema)` is empty. */
export function validateJsonSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (schema === true) return []
  if (schema === false) return [`${path}: not allowed`]
  const s = schema as Record<string, unknown>
  const out: string[] = []
  if ("type" in s) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[]
    if (!types.some((t) => typeMatches(t, value))) out.push(`${path}: expected ${types.join("|")}`)
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) out.push(`${path}: not one of the allowed values`)
  if ("const" in s && !deepEqual(s.const, value)) out.push(`${path}: must equal the constant`)
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push(`${path}: below minimum`)
    if (typeof s.maximum === "number" && value > s.maximum) out.push(`${path}: above maximum`)
  }
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && [...value].length < s.minLength) out.push(`${path}: too short`)
    if (typeof s.maxLength === "number" && [...value].length > s.maxLength) out.push(`${path}: too long`)
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) out.push(`${path}: does not match the pattern`)
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) out.push(`${path}: too few items`)
    if (typeof s.maxItems === "number" && value.length > s.maxItems) out.push(`${path}: too many items`)
    if ("items" in s) value.forEach((v, i) => out.push(...validateJsonSchema(s.items, v, `${path}/${i}`)))
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    const props = (s.properties ?? {}) as Record<string, unknown>
    for (const r of (s.required ?? []) as string[]) if (!(r in o)) out.push(`${path}/${r}: required`)
    for (const [k, v] of Object.entries(o)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) out.push(...validateJsonSchema(props[k], v, `${path}/${k}`))
      else if ("additionalProperties" in s) out.push(...validateJsonSchema(s.additionalProperties, v, `${path}/${k}`))
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) out.push(...validateJsonSchema(sub, value, path))
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => validateJsonSchema(sub, value, path).length === 0)) out.push(`${path}: matches none of anyOf`)
  if (Array.isArray(s.oneOf) && s.oneOf.filter((sub) => validateJsonSchema(sub, value, path).length === 0).length !== 1) out.push(`${path}: must match exactly one of oneOf`)
  return out
}
