import { readFile, realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import Ajv, { type AnySchemaObject } from "ajv"
import Ajv2019 from "ajv/dist/2019.js"
import Ajv2020 from "ajv/dist/2020.js"
import type { AppDataDefinition } from "./types.js"

const bundleOrigin = "https://app-bundle.invalid"
const validatorByDialect = new Map([
  ["http://json-schema.org/draft-07/schema#", Ajv],
  ["http://json-schema.org/draft-07/schema", Ajv],
  ["https://json-schema.org/draft/2019-09/schema", Ajv2019],
  ["https://json-schema.org/draft/2020-12/schema", Ajv2020],
])

export async function validateDataBundle(
  appDir: string,
  data: AppDataDefinition | undefined,
  packagedFiles?: ReadonlySet<string>,
): Promise<void> {
  if (!data?.types?.length && !data?.binds?.some(bind => bind.kind !== "files" && bind.schema)) return

  const root = await realpath(appDir)
  async function resolveBundlePath(path: string, directory: boolean): Promise<string> {
    const portablePath = path.replaceAll("\\", "/")
    const candidate = resolve(root, portablePath)
    const actual = await realpath(candidate)
    const inside = relative(root, actual)
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) {
      throw new Error(`Bundle path escapes the app directory: ${path}`)
    }
    const info = await stat(actual)
    if (directory ? !info.isDirectory() : !info.isFile()) {
      throw new Error(`Invalid bundle path type: ${path}`)
    }
    const archivePath = relative(root, candidate).split(sep).join("/")
    if (packagedFiles && (directory
      ? ![...packagedFiles].some(file => file.startsWith(`${archivePath}/`))
      : !packagedFiles.has(archivePath))) {
      throw new Error(`Bundle path is excluded from the package: ${path}`)
    }
    return actual
  }

  for (const bind of data?.binds ?? []) {
    if (bind.kind !== "files" && bind.schema) await resolveBundlePath(bind.migrations, true)
  }
  async function loadSchema(uri: string): Promise<AnySchemaObject> {
    const url = new URL(uri)
    if (url.origin !== bundleOrigin || url.search || url.username || url.password) {
      throw new Error("JSON Schema references must resolve within the app bundle.")
    }
    const file = await resolveBundlePath(decodeURIComponent(url.pathname.slice(1)), false)
    const schema: unknown = JSON.parse(await readFile(file, "utf8"))
    if (typeof schema === "boolean") return schema ? {} : { not: {} }
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error("Expected a JSON Schema object or boolean.")
    }
    return schema as AnySchemaObject
  }
  for (const type of data?.types ?? []) {
    const url = new URL(type.schema.replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/"), bundleOrigin)
    try {
      const schema = await loadSchema(url.href)
      const options = { loadSchema, strict: false }
      const dialect = schema.$schema === undefined ? undefined : String(schema.$schema)
      const Validator = dialect === undefined ? Ajv : validatorByDialect.get(dialect)
      if (Validator === undefined) throw new Error(`unsupported $schema dialect '${dialect}'`)
      const validator = new Validator(options)
      validator.addSchema(schema, url.href)
      await validator.compileAsync({ $ref: url.href })
    } catch (error) {
      throw new Error(`Invalid schema for data type '${type.name}': ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
