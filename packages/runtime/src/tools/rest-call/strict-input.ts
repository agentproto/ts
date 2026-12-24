/**
 * Strict input check for `POST /tools/<name>`: the MCP SDK validates a call
 * with a schema that strips unknown keys, so a misspelled field would run the
 * tool with the field silently dropped. Here an unknown key is reported before
 * anything runs.
 */

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

/** Dotted paths of the keys `value` carries that `schema` does not declare. The
 *  top level is always strict; a nested object follows its own `additionalProperties`. */
export function unknownFields(schema: unknown, value: unknown, path = "", strict = true): string[] {
  if (!isObject(schema)) return []
  if (Array.isArray(value)) {
    const items = schema.items
    return isObject(items) ? value.flatMap((v, i) => unknownFields(items, v, `${path}[${i}]`, false)) : []
  }
  if (!isObject(value) || !isObject(schema.properties)) return []
  const props = schema.properties
  const open = !strict && schema.additionalProperties !== false && schema.additionalProperties !== undefined
  const out: string[] = []
  for (const [key, v] of Object.entries(value)) {
    const here = path === "" ? key : `${path}.${key}`
    if (Object.hasOwn(props, key)) out.push(...unknownFields(props[key], v, here, false))
    else if (!open && (strict || schema.additionalProperties === false)) out.push(here)
  }
  return out
}
