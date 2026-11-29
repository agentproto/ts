import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  type BrowserTransport,
  type Connector,
  type ConnectorRegistry,
  type SecretsPort,
  ConnectorDeclaration,
  type TransportSet,
  Recipe,
  createConnectorRegistry,
  listConnectors,
} from "@agentproto/collect"
import { shippedConnectors } from "@agentproto/collect/connectors"
import { type ApiAuth, createApiTransport, createHttpTransport } from "@agentproto/collect/node"
import { parse as parseYaml } from "yaml"
import { type Io, UsageError, err } from "./io"

function looksLikeConnector(v: unknown): v is Connector {
  if (!v || typeof v !== "object") return false
  const c = v as Record<string, unknown>
  return typeof c.plan === "function" && typeof c.fetch === "function" && typeof c.parse === "function"
}

export function issuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p, i) => (typeof p === "number" ? `[${p}]` : i === 0 ? String(p) : `.${String(p)}`)).join("") || "(root)"
}

/** One line per issue, with its path. */
export function formatIssues(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): string {
  return error.issues.map((i) => `  ${issuePath(i.path)}: ${i.message}`).join("\n")
}

/** Validate a recipe built in code the same way a recipe file is, so every route gives the same errors. */
export function validateRecipe(input: unknown, label: string): Recipe {
  const parsed = Recipe.safeParse(input)
  if (!parsed.success) throw new UsageError(`invalid recipe ${label}:\n${formatIssues(parsed.error)}`)
  return parsed.data
}

export interface LoadedConnectors {
  registry: ConnectorRegistry
  /** Auth scheme of the `api` transport, by connector id, when a module exports `apiAuth`. */
  apiAuth: Map<string, ApiAuth>
  /** One line for each shipped connector a loaded module replaced. */
  overrides: string[]
}

/** Print the override lines of a load (information, on stderr). */
export function announce(io: Io, loaded: LoadedConnectors): void {
  for (const line of loaded.overrides) err(io, `info: ${line}`)
}

/**
 * Connectors come from the ones this package family ships, the process-wide
 * registry and the given module paths. A module exports a connector (default or named), an array of
 * connectors, and optionally `apiAuth` describing how its secret is sent.
 * Each declaration is validated here, and an error names the module.
 */
export async function loadConnectors(paths: string[], cwd: string): Promise<LoadedConnectors> {
  // The shipped connectors are always available; a module that defines the same id replaces the shipped one.
  const found = new Map<string, Connector>(shippedConnectors.map((c) => [c.id, c]))
  const overrides: string[] = []
  const apiAuth = new Map<string, ApiAuth>()
  /** Maps each connector object a module exported to its single validated copy; also tells registry entries that are one of those originals apart from other connectors. */
  const merged = new Map<unknown, Connector>()
  const add = (c: Connector, where: string) => {
    const existing = found.get(c.id)
    if (existing && existing !== c && shippedConnectors.includes(existing)) {
      overrides.push(`connector "${c.id}" from ${where.replace(/^connector module /, "")} replaces the shipped one`)
      found.set(c.id, c)
      return
    }
    if (existing && existing !== c) throw new UsageError(`${where}: connector "${c.id}" is defined twice`)
    found.set(c.id, c)
  }
  for (const p of paths) {
    const file = resolve(cwd, p)
    let mod: Record<string, unknown>
    try {
      mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>
    } catch (e) {
      throw new UsageError(`cannot load connector module ${p}: ${e instanceof Error ? e.message : String(e)}`)
    }
    const here: Connector[] = []
    for (const [name, value] of Object.entries(mod)) {
      if (name === "apiAuth") continue
      for (const v of Array.isArray(value) ? value : [value]) {
        if (!looksLikeConnector(v)) continue
        const { id, version, transports, access, capabilities, counters, pace, sessionCheck } = v as unknown as Record<string, unknown>
        const declared = ConnectorDeclaration.safeParse({ id, version, transports, access, capabilities, counters, pace, sessionCheck })
        if (!declared.success) throw new UsageError(`connector module ${p}: export "${name}" is not a valid connector:\n${formatIssues(declared.error)}`)
        // One validated copy per exported object, so identity still tells "the same connector" apart from "another one".
        let copy = merged.get(v)
        if (!copy) merged.set(v, (copy = Object.freeze({ ...v, ...declared.data }) as Connector))
        if (!here.includes(copy)) here.push(copy)
      }
    }
    if (here.length === 0) throw new UsageError(`connector module ${p} exports no connector`)
    for (const c of here) {
      add(c, `connector module ${p}`)
      if (mod.apiAuth && typeof mod.apiAuth === "object") apiAuth.set(c.id, mod.apiAuth as ApiAuth)
    }
  }
  // After the modules: one that registers itself on import is also in the global registry.
  for (const c of listConnectors()) if (!merged.has(c)) add(c, "registry")
  return { registry: createConnectorRegistry([...found.values()]), apiAuth, overrides }
}

export function envSecrets(env: Record<string, string | undefined>): SecretsPort {
  return { get: async (name) => env[name] || undefined }
}

export function secretNameOf(c: Connector): string | undefined {
  return c.access.level === "key" ? c.access.secret : undefined
}

/**
 * The transports the CLI provides: `http`, and `api`, which builds one
 * transport per connector over the shared HTTP transport. A connector that
 * declares a key gets its own secret, sent the way its module says (bearer by
 * default); a connector without a key gets the plain HTTP transport and never a
 * credential. The `browser` transport is present only when one is given.
 */
export function buildTransports(loaded: LoadedConnectors, secrets: SecretsPort, rateMs?: number, browser?: BrowserTransport): TransportSet {
  const http = createHttpTransport(rateMs === undefined ? {} : { minIntervalMs: rateMs })
  return {
    http,
    ...(browser ? { browser } : {}),
    api: (connector) => {
      if (connector.access.level !== "key") return http
      const secret = connector.access.secret
      const auth = loaded.apiAuth.get(connector.id) ?? { type: "bearer" as const, secret }
      return createApiTransport({ http, secrets, auth: { ...auth, secret } })
    },
  }
}

export interface LoadedRecipe {
  recipe: Recipe
  /** Absolute paths of the connector modules the recipe lists. */
  connectors: string[]
}

/** Read and validate a recipe file. Problems are usage errors naming the path of each issue. */
export async function loadRecipe(file: string, cwd: string): Promise<LoadedRecipe> {
  const abs = resolve(cwd, file)
  let text: string
  try {
    text = await readFile(abs, "utf8")
  } catch {
    throw new UsageError(`cannot read recipe ${file}`)
  }
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch (e) {
    throw new UsageError(`invalid YAML in ${file}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new UsageError(`${file}: the recipe must be a mapping`)
  const { connectors, ...rest } = doc as Record<string, unknown>
  if (connectors !== undefined && (!Array.isArray(connectors) || connectors.some((c) => typeof c !== "string"))) {
    throw new UsageError(`${file}: connectors: must be a list of module paths`)
  }
  const recipe = validateRecipe(rest, file)
  return { recipe, connectors: ((connectors as string[] | undefined) ?? []).map((c) => resolve(dirname(abs), c)) }
}

export function storePathOf(io: Io, option: string | undefined): string {
  return resolve(io.cwd, option ?? io.env.COLLECT_STORE ?? "collect-store")
}
