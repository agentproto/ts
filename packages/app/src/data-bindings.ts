export interface AppDeclaredType {
  readonly name: string
  readonly version: number
  readonly schema: string
}

type LocalScope = "process" | "host"
type SqlSchema =
  | { readonly schema: true; readonly migrations: string }
  | { readonly schema: false; readonly migrations?: never }

export type AppDataBind =
  | { readonly name: string; readonly kind: "files"; readonly scope?: LocalScope }
  | ({ readonly name: string } & SqlSchema & (
    | { readonly kind: "sqlite"; readonly scope?: LocalScope }
    | { readonly kind: "postgres"; readonly scope?: LocalScope | "network" }
  ))

function isBundlePath(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 &&
    !/^[\\/]|^[A-Za-z]:|\0/.test(value) && !value.split(/[/\\]/).includes("..")
}

export function declaredDataError(data: Record<string, unknown>): string | undefined {
  for (const list of ["types", "binds"] as const) {
    const entries = data[list]
    if (entries === undefined) continue
    if (!Array.isArray(entries)) return `'data.${list}' must be an array.`
    const names = new Set<string>()
    for (const [index, entry] of entries.entries()) {
      const field = `data.${list}[${index}]`
      if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
        typeof entry.name !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(entry.name)) {
        return `'${field}' must be an object with a kebab-case name.`
      }
      if (names.has(entry.name)) return `'${field}' has a duplicate name.`
      names.add(entry.name)
      const allowed = list === "types"
        ? ["name", "version", "schema"]
        : entry.kind === "files"
          ? ["name", "kind", "scope"]
          : ["name", "kind", "scope", "schema", "migrations"]
      if (Object.keys(entry).some(key => !allowed.includes(key))) {
        return `'${field}' contains an unsupported field.`
      }
      if (list === "types") {
        if (!Number.isInteger(entry.version) || entry.version <= 0 || !isBundlePath(entry.schema)) {
          return `'${field}' requires a positive integer version and bundle-relative schema path.`
        }
        continue
      }
      if (!["files", "sqlite", "postgres"].includes(entry.kind)) {
        return `'${field}.kind' must be files, sqlite or postgres.`
      }
      const scopes = entry.kind === "postgres" ? ["process", "host", "network"] : ["process", "host"]
      if (entry.scope !== undefined && !scopes.includes(entry.scope)) {
        return `'${field}.scope' is incompatible with its kind.`
      }
      if (entry.kind !== "files" &&
        !(entry.schema === true && isBundlePath(entry.migrations)) &&
        !(entry.schema === false && !Object.hasOwn(entry, "migrations"))) {
        return `'${field}' requires schema: false or schema: true with a bundle-relative migrations path.`
      }
    }
  }
  return undefined
}
