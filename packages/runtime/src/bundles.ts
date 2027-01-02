/**
 * `~/.agentproto/bundles.json` — named sets of imported MCPs + skills (+
 * optionally the daemon's own `/mcp`), attachable to any harness in one
 * `agent_start({bundles:["research"]})` call.
 *
 * Nothing read from the file is dropped (`config/kept-json-file.ts`); validation
 * against the live imported-MCP set is the single boundary every writer
 * (MCP tools, HTTP routes) goes through (`saveBundle`).
 */

import { agentprotoHome } from "./agentproto-home.js"
import { resolve as resolvePath } from "node:path"
import { z } from "zod"
import { loadConfig } from "./config/config.js"
import { openKeptJsonForWrite, readKeptJson, warnOnce, writeKeptJson } from "./config/kept-json-file.js"
import { loadImportedMcps, type ImportedMcpsConfig } from "./mcp/imports.js"

/** Per-import tool filter, applied on the `/mcp/imported/<id>` mount as
 *  `?allowTools=` / `?denyTools=`. Entries are exact tool names or `*`
 *  patterns (`list_*`). `deny` wins over `allow`. */
export interface BundleToolFilter {
  /** Only these tools are visible/callable. Non-empty when present. */
  allow?: string[]
  deny?: string[]
}

/** The right a bundle claims on a capability — the same three access classes
 *  AIP-53 names for exposed tools: `read` observes, `write` changes,
 *  `approve` changes only through a person's approval. */
export type BundleCapabilityAccess = "read" | "write" | "approve"

/** One capability a bundle claims to provide, at one access level. Metadata
 *  only: the daemon gates no tool on it. `bundle_list {capability}` filters on
 *  it, and a caller reads it to find which bundles serve a need. */
export interface BundleCapability {
  /** Capability id, lowercase kebab-case, e.g. `mail` or `google-calendar`. */
  capability: string
  /** Widest right this bundle grants on `capability`. */
  access: BundleCapabilityAccess
}

export interface Bundle {
  /** Stable machine-local id, e.g. `research`. */
  id: string
  label: string
  description?: string
  /** Imported-MCP ids (`mcp_imported_list`) to mount as native MCP servers
   *  on a spawn carrying this bundle. `"*"` expands at spawn time to the
   *  CURRENT import set (never validated at save time, never dangling).
   *  Opt-in only: no default config ships a bundle with `"*"` (dozens of
   *  tools per import would flood every harness palette). */
  mcpImports: string[] | "*"
  /** Optional per-import tool filters, keyed by import id (each key must be
   *  in `mcpImports`, or any id when `mcpImports` is `"*"`). Imports without
   *  an entry expose every tool. */
  toolFilters?: Record<string, BundleToolFilter>
  /** Also mount the daemon's own scoped `/mcp` — the same entry the
   *  claude-code/hermes self-mount default builds. */
  includeDaemon?: boolean
  /** Skills unioned into the spawn's resolved skill list. */
  skills: string[]
  /** Capabilities this bundle claims to provide, one entry per capability
   *  (the same capability twice is refused). Absent when the bundle declares
   *  none, so a `bundles.json` written before this field existed still loads. */
  provides?: BundleCapability[]
}

const bundleIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "id must be lowercase kebab-case (letters, digits, hyphens)")

const toolPatternSchema = z
  .string()
  .min(1)
  .refine(v => !v.includes(","), "tool names/patterns cannot contain a comma")

const toolFilterSchema = z.object({
  allow: z.array(toolPatternSchema).min(1, "allow must be non-empty (omit it to allow every tool)").optional(),
  deny: z.array(toolPatternSchema).optional(),
})

/** The shape of a capability id: lowercase kebab-case. Exported so a caller
 *  that suggests one (`capability_discover`) cannot drift from what is stored. */
export const CAPABILITY_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

const capabilityIdSchema = z
  .string()
  .regex(CAPABILITY_ID_PATTERN, "capability must be lowercase kebab-case (letters, digits, hyphens)")

const bundleCapabilitySchema = z.object({
  capability: capabilityIdSchema,
  access: z.enum(["read", "write", "approve"]),
})

/** The `provides` shape, for the tools that accept it from a caller: one
 *  entry per capability. Shared so tool validation and stored validation
 *  cannot drift apart. */
export const bundleCapabilitiesSchema = z.array(bundleCapabilitySchema)

const bundleSchema = z.object({
  id: bundleIdSchema,
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  mcpImports: z.union([z.array(z.string().min(1)), z.literal("*")]),
  toolFilters: z.record(z.string().min(1), toolFilterSchema).optional(),
  includeDaemon: z.boolean().optional(),
  skills: z.array(z.string().min(1)),
  provides: z.array(bundleCapabilitySchema).optional(),
}) satisfies z.ZodType<Bundle>

export interface BundlesFile {
  version: 1
  bundles: Bundle[]
}

/** Entries stay unparsed here, so one this version cannot read survives a write. */
const bundlesEnvelopeSchema = z
  .object({ version: z.literal(1), bundles: z.array(z.unknown()) })
  .passthrough()

/** Built-in bundle that carries the Bureau MCP import + the shared browser
 *  skill. A user bundle with the same id in `bundles.json` replaces it. */
export const BUILTIN_BROWSER_BUNDLE_ID = "browser"
export const BUILTIN_BROWSER_BUNDLE_LABEL = "Browser (Bureau)"

/**
 * The built-in `browser` bundle: every imported entry whose alias equals
 * `defaults.browser.proxyImport` (none when unset), plus the `browser` skill.
 * Pure, so bundle_list, spawn expansion and tests share one definition.
 */
export function builtinBrowserBundle(
  proxyImport: string | undefined,
  imported: ImportedMcpsConfig,
): Bundle {
  const mcpImports = proxyImport
    ? imported.imports.filter(entry => entry.alias === proxyImport).map(entry => entry.id)
    : []
  return {
    id: BUILTIN_BROWSER_BUNDLE_ID,
    label: BUILTIN_BROWSER_BUNDLE_LABEL,
    mcpImports,
    skills: ["browser"],
  }
}

/** User bundles plus every built-in one; a user bundle with a built-in's id
 *  wins (same policy as the rest of the daemon's user-over-builtin stores).
 *  The built-in `browser` bundle exists only once `defaults.browser.proxyImport`
 *  names a Bureau import: on a host without one it would mount nothing. */
export function effectiveBundles(
  userBundles: readonly Bundle[],
  proxyImport: string | undefined,
  imported: ImportedMcpsConfig,
): Bundle[] {
  const ids = new Set(userBundles.map(bundle => bundle.id))
  return !proxyImport || ids.has(BUILTIN_BROWSER_BUNDLE_ID)
    ? [...userBundles]
    : [...userBundles, builtinBrowserBundle(proxyImport, imported)]
}

/** How an unknown bundle id in `agent_start.bundles` is handled: `warn`
 *  (default) skips it with a clear warning listing close valid names;
 *  `strict` refuses the spawn with error `unknown_bundle`. */
export type BundleValidationMode = "warn" | "strict"
export const DEFAULT_BUNDLE_VALIDATION_MODE: BundleValidationMode = "warn"

function editDistance(a: string, b: string): number {
  if (a === b) return 0
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost))
    }
    prev = row
  }
  return prev[b.length] ?? 0
}

/** Valid bundle ids close to an unknown id — shared prefix/suffix or a small
 *  edit distance — best first, capped at three suggestions. */
export function suggestBundleIds(unknownId: string, validIds: readonly string[]): string[] {
  return validIds
    .map(id => {
      const related =
        id.startsWith(unknownId) ||
        id.endsWith(unknownId) ||
        unknownId.startsWith(id) ||
        unknownId.endsWith(id)
      return { id, related, distance: editDistance(unknownId, id) }
    })
    .filter(candidate => {
      const threshold = Math.max(2, Math.floor(Math.max(unknownId.length, candidate.id.length) / 3))
      return candidate.related || candidate.distance <= threshold
    })
    .sort((a, b) => Number(b.related) - Number(a.related) || a.distance - b.distance)
    .slice(0, 3)
    .map(candidate => candidate.id)
}

/** One readable line per unknown id, naming the closest valid bundles and the
 *  full list of valid bundle ids. Shared by the warn and strict paths. */
export function describeUnknownBundles(unknownIds: readonly string[], validIds: readonly string[]): string {
  const validList =
    validIds.length > 0 ? validIds.map(id => `"${id}"`).join(", ") : "(none configured)"
  return unknownIds
    .map(id => {
      const suggestions = suggestBundleIds(id, validIds)
      const hint =
        suggestions.length > 0
          ? ` — did you mean ${suggestions.map(s => `"${s}"`).join(" or ")}?`
          : ""
      return `bundle "${id}" not found${hint} (valid bundles: ${validList})`
    })
    .join("; ")
}

export const BUNDLES_PATH = (): string => resolvePath(agentprotoHome(), "bundles.json")

function readStored(path: string) {
  return readKeptJson(path, bundlesEnvelopeSchema, { version: 1 as const, bundles: [] })
}

function entryId(raw: unknown): unknown {
  return (Object(raw) as { id?: unknown }).id
}

/** A file or bundle that cannot be read is skipped with a warning, never
 *  thrown: user config must not stop the daemon from starting. */
export async function loadBundles(path: string = BUNDLES_PATH()): Promise<BundlesFile> {
  const stored = await readStored(path)
  if (!stored.ok) {
    warnOnce(`[bundles] ${path}: no bundle loaded, ${stored.reason}. The file is left as it is.`)
    return { version: 1, bundles: [] }
  }
  const bundles: Bundle[] = []
  stored.value.bundles.forEach((raw, index) => {
    const parsed = bundleSchema.safeParse(raw)
    if (parsed.success) {
      bundles.push(parsed.data)
      return
    }
    const id = entryId(raw)
    const name = typeof id === "string" ? `"${id}"` : `#${index + 1}`
    const fields = [...new Set(parsed.error.issues.map(i => i.path[0] ?? "entry"))].join(", ")
    warnOnce(`[bundles] ${path}: ignoring bundle ${name}, invalid ${fields}. It is kept in the file.`)
  })
  return { version: 1, bundles }
}

/** The file as it is on disk, for a change. */
async function openForWrite() {
  const path = BUNDLES_PATH()
  return openKeptJsonForWrite(path, await readStored(path), message => new BundleValidationError(message))
}

/** The entry named `id`, a readable one first. */
function indexOfBundle(entries: readonly unknown[], id: string): number {
  const readable = entries.findIndex(raw => entryId(raw) === id && bundleSchema.safeParse(raw).success)
  return readable === -1 ? entries.findIndex(raw => entryId(raw) === id) : readable
}

export async function listBundles(): Promise<Bundle[]> {
  return (await loadBundles()).bundles
}

export async function getBundle(id: string): Promise<Bundle | undefined> {
  return (await loadBundles()).bundles.find(b => b.id === id)
}

/** Thrown by `saveBundle` when `mcpImports` names an id not present in the
 *  live imported-MCP set — the create/update validation boundary. */
export class BundleValidationError extends Error {}

/** `bundle.mcpImports` ids that are no longer in the live imported-MCP set —
 *  the id was valid at save time but the import was later removed
 *  (`mcp_imported_remove`). Used by `bundle_list` to flag dangling refs and
 *  by the spawn-expansion path to skip them with a warning. */
export function danglingImports(bundle: Bundle, importedIds: ReadonlySet<string>): string[] {
  if (bundle.mcpImports === "*") return []
  return bundle.mcpImports.filter(id => !importedIds.has(id))
}

/** The access level `bundle` claims on `capability`, or `undefined` when it
 *  claims nothing on it. Lookup is case-insensitive and trims, since the
 *  filter is typed by a caller, not validated like a stored id. */
export function providedAccess(bundle: Bundle, capability: string): BundleCapabilityAccess | undefined {
  const wanted = capability.trim().toLowerCase()
  if (wanted === "") return undefined
  return bundle.provides?.find(entry => entry.capability === wanted)?.access
}

/** The bundles that claim `capability`, in their original order. An empty or
 *  blank request matches nothing rather than everything. */
export function bundlesProviding(bundles: readonly Bundle[], capability: string): Bundle[] {
  return bundles.filter(bundle => providedAccess(bundle, capability) !== undefined)
}

/** The rows a bundle read serves — `bundle_list` and `GET /bundles` share
 *  this so the two cannot drift: user bundles plus the built-ins, optionally
 *  narrowed to those that declare `capability`, each carrying its `dangling`
 *  imports computed fresh against the live imported-MCP set. */
export async function readBundleRows(
  options: { capability?: string | undefined } = {},
): Promise<Array<Bundle & { dangling: string[] }>> {
  const [bundlesFile, importedConfig, config] = await Promise.all([
    loadBundles(),
    loadImportedMcps(),
    loadConfig(),
  ])
  const importedIds = new Set(importedConfig.imports.map(e => e.id))
  const all = effectiveBundles(bundlesFile.bundles, config.defaults?.browser?.proxyImport, importedConfig)
  const selected = options.capability === undefined ? all : bundlesProviding(all, options.capability)
  return selected.map(bundle => ({ ...bundle, dangling: danglingImports(bundle, importedIds) }))
}

async function assertImportsKnown(mcpImports: string[] | "*"): Promise<void> {
  if (mcpImports === "*" || mcpImports.length === 0) return
  const imported = await loadImportedMcps()
  const validIds = new Set(imported.imports.map(e => e.id))
  const unknown = mcpImports.filter(id => !validIds.has(id))
  if (unknown.length > 0) {
    throw new BundleValidationError(
      `unknown mcpImports id(s): ${unknown.join(", ")}. Valid ids: ${
        [...validIds].join(", ") || "(none imported — run mcp_import first)"
      }`,
    )
  }
}

/** Every `toolFilters` key must be an id in `mcpImports` (any id when it is
 *  `"*"`, which expands at spawn time) — a filter for an unmounted import
 *  would silently do nothing. */
function assertToolFiltersKnown(bundle: Pick<Bundle, "mcpImports" | "toolFilters">): void {
  if (!bundle.toolFilters || bundle.mcpImports === "*") return
  const mounted = new Set(bundle.mcpImports)
  const stray = Object.keys(bundle.toolFilters).filter(id => !mounted.has(id))
  if (stray.length > 0) {
    throw new BundleValidationError(
      `toolFilters key(s) not in mcpImports: ${stray.join(", ")}. Add them to mcpImports or drop the filter.`,
    )
  }
}

/** One entry per capability: two levels for the same capability would leave
 *  "what does this bundle grant on `mail`?" with two answers. */
function assertOneEntryPerCapability(bundle: Pick<Bundle, "provides">): void {
  const seen = new Set<string>()
  for (const entry of bundle.provides ?? []) {
    if (seen.has(entry.capability)) {
      throw new BundleValidationError(
        `provides lists capability "${entry.capability}" twice — keep one entry per capability.`,
      )
    }
    seen.add(entry.capability)
  }
}

/** Create a new bundle. Throws (Zod) on a malformed shape, or
 *  `BundleValidationError` when `mcpImports` names an unknown import id.
 *  Rejects when `id` already exists — use `updateBundle` to modify one. */
export async function createBundle(bundle: Bundle): Promise<Bundle> {
  const validated = bundleSchema.parse(bundle)
  await assertImportsKnown(validated.mcpImports)
  assertToolFiltersKnown(validated)
  assertOneEntryPerCapability(validated)
  const file = await openForWrite()
  if (indexOfBundle(file.bundles, validated.id) !== -1) {
    throw new BundleValidationError(`bundle "${validated.id}" already exists — use bundle_update.`)
  }
  await writeKeptJson(BUNDLES_PATH(), { ...file, bundles: [...file.bundles, validated] })
  return validated
}

/** Merge `patch` onto the existing bundle named `id` and persist it. Throws
 *  `BundleValidationError` when `id` doesn't exist or the merged
 *  `mcpImports` names an unknown import id. */
export async function updateBundle(
  id: string,
  patch: Partial<Omit<Bundle, "id">>,
): Promise<Bundle> {
  const file = await openForWrite()
  const index = indexOfBundle(file.bundles, id)
  if (index === -1) {
    throw new BundleValidationError(`bundle "${id}" not found — use bundle_create.`)
  }
  const stored = bundleSchema.safeParse(file.bundles[index])
  if (!stored.success) {
    throw new BundleValidationError(
      `bundle "${id}" exists but cannot be read; fix its entry in ${BUNDLES_PATH()} or delete it`,
    )
  }
  const existing = stored.data
  const merged = bundleSchema.parse({ ...existing, ...patch, id })
  await assertImportsKnown(merged.mcpImports)
  assertToolFiltersKnown(merged)
  assertOneEntryPerCapability(merged)
  await writeKeptJson(BUNDLES_PATH(), { ...file, bundles: file.bundles.map((raw, i) => (i === index ? merged : raw)) })
  return merged
}

export async function deleteBundle(id: string): Promise<boolean> {
  const file = await openForWrite()
  const index = indexOfBundle(file.bundles, id)
  if (index === -1) return false
  await writeKeptJson(BUNDLES_PATH(), { ...file, bundles: file.bundles.filter((_, i) => i !== index) })
  return true
}
