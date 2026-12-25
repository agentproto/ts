/**
 * `agentproto call <tool> --<field> value`: command-line options derived from
 * the JSON Schema a daemon tool publishes on `GET /tools`. A scalar (string,
 * number, integer, boolean, enum) or an array of scalars becomes an option
 * (a boolean is `--<field>` for true, `--no-<field>` for false); anything
 * else (an object, a union, an array of objects) stays reachable through
 * `--input`, and `describeInputs` says so.
 */

type Schema = Record<string, unknown>

export type FieldKind = "string" | "number" | "integer" | "boolean" | "string[]" | "number[]" | "integer[]"

export interface FieldOption {
  readonly name: string
  readonly kind: FieldKind
  readonly description?: string
  readonly required: boolean
}

export interface SchemaOptions {
  readonly options: readonly FieldOption[]
  /** Fields that need `--input`, with the reason. */
  readonly inputOnly: ReadonlyArray<{ name: string; why: string }>
}

const isObject = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v)

/** Reserved by the command itself: a tool field of this name is reachable through `--input` only. */
const RESERVED = new Set(["json", "input", "help", "wait-for-job", "job-timeout"])

function scalarKind(s: Schema): "string" | "number" | "integer" | "boolean" | undefined {
  if (Array.isArray(s.enum) && s.enum.every(v => typeof v === "string")) return "string"
  const t = s.type
  return t === "string" || t === "number" || t === "integer" || t === "boolean" ? t : undefined
}

export function optionsFromSchema(schema: unknown): SchemaOptions {
  const props = isObject(schema) && isObject(schema.properties) ? schema.properties : {}
  const required = new Set(isObject(schema) && Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const options: FieldOption[] = []
  const inputOnly: Array<{ name: string; why: string }> = []
  for (const [name, raw] of Object.entries(props)) {
    const s = isObject(raw) ? raw : {}
    const description = typeof s.description === "string" ? s.description : undefined
    let kind: FieldKind | undefined
    const scalar = scalarKind(s)
    if (scalar) kind = scalar
    else if (s.type === "array" && isObject(s.items)) {
      const item = scalarKind(s.items)
      if (item && item !== "boolean") kind = `${item}[]` as FieldKind
    }
    if (!kind) inputOnly.push({ name, why: "its shape is not a scalar or a list of scalars" })
    else if (RESERVED.has(name)) inputOnly.push({ name, why: `--${name} is taken by the command` })
    else options.push({ name, kind, ...(description ? { description } : {}), required: required.has(name) })
  }
  return { options, inputOnly }
}

function convert(field: FieldOption, text: string): unknown {
  const base = field.kind.replace("[]", "")
  if (base === "string") return text
  const n = Number(text)
  if (text.trim() === "" || !Number.isFinite(n) || (base === "integer" && !Number.isInteger(n))) {
    throw new Error(`--${field.name} expects ${base === "integer" ? "an integer" : "a number"}, got "${text}"`)
  }
  return n
}

/** The arguments the parsed option values spell. Throws a plain Error on a value of the wrong kind. */
export function argumentsFromValues(opts: SchemaOptions, values: Record<string, string | boolean | Array<string | boolean> | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const names = new Set(opts.options.map(f => f.name))
  for (const field of opts.options) {
    const v = values[field.name]
    if (field.kind === "boolean") {
      // `--<field>` sends true, `--no-<field>` sends false (unless the tool has a field of that name); giving both is an error.
      const negated = !names.has(`no-${field.name}`) && values[`no-${field.name}`] === true
      if (negated && v !== undefined) throw new Error(`--${field.name} and --no-${field.name} are both given`)
      if (negated) out[field.name] = false
      else if (v !== undefined) out[field.name] = true
      continue
    }
    if (v === undefined) continue
    if (field.kind.endsWith("[]")) out[field.name] = (Array.isArray(v) ? v : [v]).map(x => convert(field, String(x)))
    else out[field.name] = convert(field, String(v))
  }
  return out
}

/** The option list for `--help` and for an input error. */
export function describeInputs(opts: SchemaOptions): string[] {
  const lines = opts.options.map(f => {
    const shape = f.kind === "boolean" ? ` | --no-${f.name}` : ` <${f.kind.endsWith("[]") ? `${f.kind.slice(0, -2)}, repeatable` : f.kind}>`
    return `  --${f.name}${shape}${f.required ? " (required)" : ""}${f.description ? `  ${f.description.split("\n")[0]}` : ""}`
  })
  for (const f of opts.inputOnly) lines.push(`  ${f.name}: use --input @file.json (${f.why})`)
  return lines
}
