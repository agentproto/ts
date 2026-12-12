/**
 * Make an imported MCP tool's JSON input schema legible to clients that only
 * understand flat property types.
 *
 * Antigravity's `agy` tool loader drops a property whose schema is an
 * `anyOf`/`oneOf` union (observed: agentpush's `messaging_draft` `to`/`cc`/
 * `bcc` — `string | string[]` — so the tool was visible but not callable). The
 * union is provable from its branches: when EVERY branch is a plain type leaf
 * (`{ type: "string" }`, `{ type: "array", items: … }`, …), rewrite it to the
 * equivalent flat declaration: a `type` (an array of types when the branches
 * differ), carrying `items`/`format`/`enum` from the branches when they agree.
 *
 * Deliberately narrow: only leaf type branches are flattened. A union used as
 * an enum (`anyOf: [{ const, title }, …]`) or one with a `$ref`, nested
 * `properties`, `allOf`, or a branch-level `enum`/`const` is left untouched —
 * flattening it would silently change the accepted values.
 */

const SIMPLE_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
])

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A branch that only narrows by `type` (plus optional `items`/`format`). */
function isSimpleTypeBranch(branch: unknown): branch is Json & { type: string } {
  if (!isRecord(branch)) return false
  for (const key of ["$ref", "properties", "required", "allOf", "anyOf", "oneOf", "enum", "const"]) {
    if (key in branch) return false
  }
  return typeof branch.type === "string" && SIMPLE_TYPES.has(branch.type)
}

function flattenNode(node: Json): Json {
  const out: Json = { ...node }

  // Recurse into the structural keywords that hold nested schemas.
  if (isRecord(out.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([key, value]) => [
        key,
        isRecord(value) ? flattenNode(value) : value,
      ]),
    )
  }
  if (isRecord(out.items)) out.items = flattenNode(out.items)
  else if (Array.isArray(out.items)) out.items = out.items.map(v => (isRecord(v) ? flattenNode(v) : v))
  if (isRecord(out.additionalProperties)) out.additionalProperties = flattenNode(out.additionalProperties)
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const branches = out[key]
    if (Array.isArray(branches)) {
      out[key] = branches.map(v => (isRecord(v) ? flattenNode(v) : v))
    }
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = out[key]
    if (!Array.isArray(branches) || branches.length === 0) continue
    if (!branches.every(isSimpleTypeBranch)) continue

    const types: string[] = []
    for (const branch of branches) {
      if (!types.includes(branch.type)) types.push(branch.type)
    }
    // Adopt a leaf field from the branches that declare it, only when they all
    // agree, so the flat schema never invents a constraint (e.g. `items` only
    // the array branch has is safe to lift; a differing `format` is not).
    const shared = (field: string): unknown => {
      const values = branches.map(b => (b as Json)[field]).filter(v => v !== undefined)
      if (values.length === 0) return undefined
      const first = values[0]
      return values.every(v => JSON.stringify(v) === JSON.stringify(first)) ? first : undefined
    }
    const items = shared("items")
    const format = shared("format")
    delete out[key]
    out.type = types.length === 1 ? types[0] : types
    if (items !== undefined && out.items === undefined) out.items = items
    if (format !== undefined && out.format === undefined) out.format = format
  }

  return out
}

/**
 * Return a copy of `schema` with every provable leaf `anyOf`/`oneOf` union at
 * any depth rewritten to a flat `type` declaration. Non-objects pass through.
 */
export function flattenLeafTypeUnions(schema: unknown): unknown {
  return isRecord(schema) ? flattenNode(schema) : schema
}
