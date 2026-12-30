/**
 * App catalog — a static, hand-curated `~/.agentproto/app-catalog.json`
 * listing apps a user could `app_install`, independent of whether any are
 * installed yet, plus optional remote catalog `sources` (each an HTTP URL
 * returning `{ entries: AppCatalogEntry[] }`). Read-only from the daemon's
 * side; `app_catalog` (app-tools.ts) merges local entries, remote entries and
 * `AppRegistry.listApps()` to report installed/hasUi status.
 *
 * Sources (see `resolveCatalogSources`): the default public catalog
 * (`DEFAULT_CATALOG_SOURCE_URL`, config `catalog.defaultSource`) comes
 * first, then config `catalog.sources` — which win over (replace) `sources`
 * in the catalog file when set. Extra sources ADD to the default one. Remote
 * catalogs follow the `app-catalog/v1` format; the last good copy of each is
 * cached on disk so `app_catalog` keeps working offline.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { httpsUrl as normalizeHttpsUrl, parseReleaseDate, readEntitlementKeys, text, type EntitlementKey } from "./entitlement-keys.js"
import { fetchHttpsAllTheWay } from "./https-only-fetch.js"
import type { AppSource } from "./registry.js"

export type { AppSource, EntitlementKey }
export { normalizeHttpsUrl as normalizeCatalogUrl, parseReleaseDate, readEntitlementKeys }

export type AppPlacement = "local" | "box" | "any" | "split"

export type AppCatalogTier = "git" | "bundle" | "hosted"

export interface AppCatalogLicense {
  kind: "free" | "paid" | "private"
  url?: string
}

/** A store-page screenshot (`app-catalog/v1` listing fields). */
export interface AppCatalogScreenshot {
  url: string
  alt: string
  width?: number
  height?: number
}

export interface AppCatalogRequires {
  browser?: boolean
  fs?: boolean
  secrets?: string[]
}

/** An app the entry's app depends on (`requires.apps` of its APP.md), so a
 *  store can list it before anything is downloaded. */
export interface AppCatalogDependency {
  id: string
  /** Version range the dependency must satisfy (exact, `^` or `~`). */
  version?: string
  /** An optional dependency: the app works without it. */
  optional?: boolean
}

/**
 * The catalog `dependencies` of an app from its APP.md `requires`, either the
 * direct list of ids or the object form with `apps`: each entry is a bare id or an object; only `id`, `version` and `optional` are
 * published (never the workflows or tools it may call). Empty or absent
 * gives `undefined`, so the entry carries no field. With `appId`, an optional entry naming the app itself
 * (a grant to its own agents, not a dependency) is left out.
 */
export function catalogDependencies(requires: unknown, appId?: string): AppCatalogDependency[] | undefined {
  const requiresApps = Array.isArray(requires) ? requires : (requires as { apps?: unknown } | null | undefined)?.apps
  if (!Array.isArray(requiresApps)) return undefined
  const out: AppCatalogDependency[] = []
  for (const raw of requiresApps) {
    if (typeof raw === "string") {
      if (raw.trim() !== "") out.push({ id: raw })
      continue
    }
    if (raw === null || typeof raw !== "object") continue
    const e = raw as { id?: unknown; version?: unknown; optional?: unknown }
    if (typeof e.id !== "string" || e.id.trim() === "") continue
    if (appId !== undefined && e.optional === true && e.id.trim() === appId.trim()) continue
    out.push({
      id: e.id,
      ...(typeof e.version === "string" && e.version.trim() !== "" ? { version: e.version } : {}),
      ...(e.optional === true ? { optional: true } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * EXPERIMENTAL (paid apps; may change without a deprecation period).
 * What a paid listing adds to an entry or a showcase.
 */
export interface AppCatalogEntitlement {
  /** The app needs an entitlement signed by the publisher (see `entitlement.ts`). */
  required: true
  /** https address where the app is bought. */
  purchaseUrl: string
  /** Editions this listing sells; an entitlement for another edition does not
   *  open it. Absent: any edition. */
  editions?: string[]
  /** `true`: this version repairs a version that was sold. It lifts the end of
   *  the update window (`updatesUntil`) and nothing else: the end of use, the
   *  device, the edition and a withdrawal are still checked. */
  fix?: true
  /** Display only: how the app is sold. The entitlement's own claims decide
   *  what is allowed, never this. */
  model?: "purchase" | "subscription"
  /** https address of a trial. Display only. */
  trialUrl?: string
}

/** Fields shared by a paid installable entry and a showcase. */
export interface AppCatalogPaidFields {
  entitlement?: AppCatalogEntitlement
  /** Release date of this version: `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SS[.sss]Z`.
   *  What an entitlement's update window is compared with (`coversRelease`);
   *  without it a version is not covered. */
  releasedAt?: string
}

/** Where an entry's package is. An `.agentapp` source may carry
 *  `archiveSha256`: the SHA-256 (hex) of the whole `.agentapp` file, to be
 *  checked before the archive is opened. The aggregate `sha256` does not cover
 *  file names. Required for a paid entry (`paidEntryProblems`). */
export type AppCatalogPackageSource =
  | Exclude<AppSource, { kind: "agentapp" }>
  | (Extract<AppSource, { kind: "agentapp" }> & { archiveSha256?: string })

/** Remote catalog entry (`app-catalog/v1`). `source` lets a store call
 *  `app_install {url, ref, subdir, sha}` (git) or `app_install {url, sha256}`
 *  (`.agentapp`). Every field but `appId` + `source` is optional, so
 *  pre-v1 catalogs (`{ entries }` only) keep validating. */
export interface AppCatalogEntry extends AppCatalogPaidFields {
  appId: string
  name?: string
  description?: string
  category?: string
  source: AppCatalogPackageSource
  placement?: AppPlacement
  icon?: string
  version?: string
  tier?: AppCatalogTier
  publisher?: string
  /** https URL of the publisher (their site), rendered as the publisher link. */
  publisherUrl?: string
  license?: AppCatalogLicense
  minAgentprotoVersion?: string
  requires?: AppCatalogRequires
  /** Apps this app depends on (`requires.apps`). Absent = none declared. */
  dependencies?: AppCatalogDependency[]
  featured?: boolean
  /** Listing fields for a store page (agentproto.sh/apps/<slug>, the
   *  daemon's /store). Shapes only here; `agentproto app pack --entry` and
   *  `agentproto catalog verify` enforce the limits (CATALOG_LISTING_LIMITS). */
  tagline?: string
  /** Markdown (CommonMark + GFM); raw HTML is not rendered by consumers. */
  longDescription?: string
  screenshots?: AppCatalogScreenshot[]
  /** Multi-valued successor of `category` (both are read). */
  categories?: string[]
  homepage?: string
  repository?: string
  /** App id(s) this entry supersedes (a renamed app: the old id). An app
   *  installed under one of them is offered this entry by `app_updates`.
   *  Optional and shape-only: an older reader drops it without rejecting the
   *  entry (the schema is not strict). */
  replaces?: string | string[]
}

/**
 * EXPERIMENTAL. A showcase: a listing with no package, only where to buy the
 * app and where the publisher's own catalog lists the installable entry.
 * Kept apart from {@link AppCatalogEntry} (whose `source` stays required) so
 * code that installs from entries never meets one by accident.
 */
export interface AppCatalogShowcase extends AppCatalogPaidFields {
  appId: string
  name?: string
  description?: string
  category?: string
  icon?: string
  version?: string
  publisher?: string
  publisherUrl?: string
  tagline?: string
  longDescription?: string
  screenshots?: AppCatalogScreenshot[]
  categories?: string[]
  homepage?: string
  repository?: string
  /** https address of the publisher's catalog that lists the installable entry. */
  publisherCatalogUrl: string
}

/** The ids an entry `replaces`, as a list (empty when it declares none). */
export function catalogEntryReplaces(entry: Pick<AppCatalogEntry, "replaces">): string[] {
  const r = entry.replaces
  return r === undefined ? [] : typeof r === "string" ? [r] : [...r]
}

/** Limits on the listing fields, enforced when an entry is produced
 *  (`app pack --entry`) and checked before it is published (`catalog
 *  verify`). The runtime schema stays shape-only so an older daemon never
 *  drops an entry over a limit change. */
export const CATALOG_LISTING_LIMITS = {
  taglineMaxChars: 120,
  longDescriptionMaxChars: 20_000,
  screenshotsMax: 8,
  screenshotMaxBytes: 1_000_000,
  iconMaxBytes: 256_000,
  altMaxChars: 200,
  categoriesMax: 5,
  categoryPattern: /^[a-z0-9-]{1,32}$/,
} as const

/** Entry of the local `app-catalog.json` `apps` array: a directory on disk. */
export interface AppCatalogFileEntry {
  readonly appId: string
  readonly name?: string
  readonly description?: string
  readonly dir: string
  readonly category?: string
}

export interface AppCatalogSource {
  readonly url: string
}

export interface AppCatalogFile {
  readonly apps: readonly AppCatalogFileEntry[]
  readonly sources?: readonly AppCatalogSource[]
}

const appSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }),
  z.object({
    kind: z.literal("git"),
    url: z.string().min(1),
    ref: z.string().optional(),
    sha: z.string().min(1),
    subdir: z.string().optional(),
  }),
  z.object({
    kind: z.literal("agentapp"),
    url: z.string().min(1),
    sha256: z.string().min(1),
    version: z.string().min(1),
    size: z.number().int().nonnegative().optional(),
    archiveSha256: z.string().regex(/^[0-9a-f]{64}$/i, "archiveSha256 must be 64 hex characters").optional(),
  }),
])
const AppSourceSchema: z.ZodType<AppCatalogPackageSource> = appSourceSchema

/** Every field a catalog `source` schema may carry, derived from the schema
 *  so a new catalog field is automatically known to callers that forward a
 *  catalog entry's `source` to `app_install`. */
export const APP_CATALOG_SOURCE_KEYS: readonly string[] = Object.freeze([
  ...new Set(appSourceSchema.options.flatMap(option => Object.keys(option.shape))),
])

/** An https address a screen will show or open: no credentials, no
 *  backslash; read in its normalised form. */
const httpsUrlSchema = (what: string) =>
  z.string().transform((value, ctx) => {
    const url = normalizeHttpsUrl(value)
    if (url === undefined) {
      ctx.addIssue({ code: "custom", message: `${what} must be an https URL` })
      return z.NEVER
    }
    return url
  })

const editionName = z.string().refine(value => text(value) !== undefined, "an edition name is 1 to 256 characters, no control character")

const entitlementShape = z.object({
  required: z.literal(true),
  purchaseUrl: httpsUrlSchema("purchaseUrl"),
  editions: z
    .array(editionName)
    .min(1)
    .refine(names => new Set(names).size === names.length, "editions must be distinct")
    .optional(),
  fix: z.literal(true).optional(),
  model: z.enum(["purchase", "subscription"]).optional(),
  trialUrl: httpsUrlSchema("trialUrl").optional(),
})

const paidShape = {
  entitlement: entitlementShape.optional(),
  releasedAt: z.string().min(1).optional(),
}

const screenshotsShape = z.array(
  z.object({
    url: z.string().min(1),
    alt: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
)

/** EXPERIMENTAL. A showcase has no `source`; an older daemon, whose entry
 *  schema requires one, drops it with a warning. */
export const AppCatalogShowcaseSchema: z.ZodType<AppCatalogShowcase> = z.object({
  appId: z.string().min(1),
  name: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  icon: z.string().optional(),
  version: z.string().optional(),
  publisher: z.string().optional(),
  publisherUrl: httpsUrlSchema("publisherUrl").optional(),
  tagline: z.string().min(1).optional(),
  longDescription: z.string().min(1).optional(),
  screenshots: screenshotsShape.optional(),
  categories: z.array(z.string().min(1)).optional(),
  homepage: z.string().min(1).optional(),
  repository: z.string().min(1).optional(),
  publisherCatalogUrl: httpsUrlSchema("publisherCatalogUrl"),
  entitlement: paidShape.entitlement,
  releasedAt: paidShape.releasedAt,
})

/**
 * Problems of a PAID listing (an installable entry or a showcase) that the
 * shape-only schema lets through (to be reported when a listing is produced or
 * verified, never when a daemon reads a catalog): a release date is needed and
 * must be readable, or no entitlement ever covers the version. Needs no
 * `source`: a showcase has none.
 */
export function paidListingProblems(entry: Pick<AppCatalogPaidFields, "entitlement" | "releasedAt"> & { appId: string }): string[] {
  if (entry.entitlement === undefined) return []
  if (entry.releasedAt === undefined) {
    return [`${entry.appId}: a paid entry needs releasedAt, or no entitlement covers its version`]
  }
  return parseReleaseDate(entry.releasedAt) === undefined
    ? [`${entry.appId}: releasedAt "${entry.releasedAt}" is not YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS[.sss]Z, so no entitlement covers its version`]
    : []
}

/**
 * Problems of a PAID installable entry: those of its listing
 * (`paidListingProblems`), and the package must be an `.agentapp` with
 * `source.archiveSha256`, so that it is checked before it is opened.
 */
export function paidEntryProblems(
  entry: Pick<AppCatalogPaidFields, "entitlement" | "releasedAt"> & { appId: string; source: AppCatalogPackageSource },
): string[] {
  if (entry.entitlement === undefined) return []
  const problems = paidListingProblems(entry)
  if (entry.source.kind !== "agentapp") {
    problems.push(`${entry.appId}: a paid entry must be an .agentapp package; a "${entry.source.kind}" source cannot be checked before it is opened`)
  } else if (entry.source.archiveSha256 === undefined) {
    problems.push(`${entry.appId}: a paid entry needs source.archiveSha256 (SHA-256 of the whole .agentapp file), or its package cannot be checked before it is opened`)
  }
  return problems
}

export const AppCatalogEntrySchema: z.ZodType<AppCatalogEntry> = z.object({
  appId: z.string().min(1),
  name: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  source: AppSourceSchema,
  placement: z.enum(["local", "box", "any", "split"]).optional(),
  icon: z.string().optional(),
  version: z.string().optional(),
  tier: z.enum(["git", "bundle", "hosted"]).optional(),
  publisher: z.string().optional(),
  publisherUrl: z
    .string()
    .regex(/^https:\/\/[^\s]+$/i, "publisherUrl must be an https URL")
    .optional(),
  license: z
    .object({ kind: z.enum(["free", "paid", "private"]), url: z.string().optional() })
    .optional(),
  minAgentprotoVersion: z.string().optional(),
  requires: z
    .object({
      browser: z.boolean().optional(),
      fs: z.boolean().optional(),
      secrets: z.array(z.string()).optional(),
    })
    .optional(),
  dependencies: z
    .array(
      z.object({
        id: z.string().min(1),
        version: z.string().min(1).optional(),
        optional: z.boolean().optional(),
      }),
    )
    .optional(),
  featured: z.boolean().optional(),
  tagline: z.string().min(1).optional(),
  longDescription: z.string().min(1).optional(),
  screenshots: z
    .array(
      z.object({
        url: z.string().min(1),
        alt: z.string().min(1),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
      }),
    )
    .optional(),
  categories: z.array(z.string().min(1)).optional(),
  homepage: z.string().min(1).optional(),
  repository: z.string().min(1).optional(),
  replaces: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  entitlement: paidShape.entitlement,
  releasedAt: paidShape.releasedAt,
})

/** `schema` tag of a v1 catalog document. */
export const CATALOG_SCHEMA_V1 = "app-catalog/v1"

const RemoteCatalogSchema = z.object({
  schema: z.string().optional(),
  generatedAt: z.string().optional(),
  entries: z.array(z.unknown()),
  // Experimental paid-catalog members, validated one by one afterwards.
  keys: z.unknown().optional(),
  latestCoveredUrl: z.unknown().optional(),
  entitlementRefreshUrl: z.unknown().optional(),
})

/**
 * Default public catalog, queried by `app_catalog` unless config
 * `catalog.defaultSource` is `false` (a URL string replaces it). The file is
 * a static `apps.json` served by the agentproto/site repo
 * (`public/catalog/v1/apps.json`). Bundles it references are GitHub Release
 * assets of the public `agentproto/apps` repo. A failing default source is
 * never fatal: `app_catalog` falls back to the last good copy cached on
 * disk, then to the embedded first-party list (`first-party-catalog.ts`).
 */
export const DEFAULT_CATALOG_SOURCE_URL = "https://agentproto.sh/catalog/v1/apps.json"

const EMPTY_CATALOG: AppCatalogFile = { apps: [] }

export function defaultAppCatalogPath(): string {
  return join(agentprotoHome(), "app-catalog.json")
}

/**
 * Read + parse the catalog file at `path` (default `~/.agentproto/app-catalog.json`).
 * Tolerates a missing file (returns an empty catalog) and a malformed one
 * (unreadable JSON, non-array `apps`, entries missing `appId`/`dir`, and
 * `sources` without a string `url` are dropped) — never throws.
 */
export async function loadAppCatalogFile(path?: string): Promise<AppCatalogFile> {
  const catalogPath = path ?? defaultAppCatalogPath()
  let raw: string
  try {
    raw = await readFile(catalogPath, "utf8")
  } catch {
    return EMPTY_CATALOG
  }
  try {
    const parsed = JSON.parse(raw) as { apps?: unknown; sources?: unknown }
    const sources = parseSources(parsed.sources)
    const apps = Array.isArray(parsed.apps)
      ? parsed.apps.filter((e): e is AppCatalogFileEntry => {
          if (typeof e !== "object" || e === null) return false
          const rec = e as Record<string, unknown>
          return typeof rec.appId === "string" && typeof rec.dir === "string"
        })
      : []
    return sources.length > 0 ? { apps, sources } : { apps }
  } catch {
    return EMPTY_CATALOG
  }
}

function parseSources(raw: unknown): AppCatalogSource[] {
  if (!Array.isArray(raw)) return []
  const out: AppCatalogSource[] = []
  for (const s of raw) {
    if (typeof s !== "object" || s === null) continue
    const url = (s as Record<string, unknown>).url
    if (typeof url === "string" && url.length > 0) out.push({ url })
  }
  return out
}

export type CatalogSourceOrigin = "default" | "config" | "file"

export interface ResolvedCatalogSource extends AppCatalogSource {
  readonly origin: CatalogSourceOrigin
}

/**
 * Remote sources `app_catalog` queries, in precedence order (first wins on
 * an `appId` collision): the default source (unless `defaultSource: false`;
 * a non-empty string replaces its URL), then config `catalog.sources` when
 * set (even empty), else the catalog file's `sources`. Config/file sources
 * ADD to the default one, they never replace it. Duplicate URLs are dropped.
 */
export function resolveCatalogSources(
  fileSources: readonly AppCatalogSource[] | undefined,
  config: { sources?: unknown; defaultSource?: unknown } | undefined,
): ResolvedCatalogSource[] {
  const out: ResolvedCatalogSource[] = []
  const seen = new Set<string>()
  const push = (url: string, origin: CatalogSourceOrigin): void => {
    if (seen.has(url)) return
    seen.add(url)
    out.push({ url, origin })
  }
  const def = config?.defaultSource
  if (def !== false) {
    push(typeof def === "string" && def.length > 0 ? def : DEFAULT_CATALOG_SOURCE_URL, "default")
  }
  if (Array.isArray(config?.sources)) {
    for (const s of parseSources(config.sources)) push(s.url, "config")
  } else {
    for (const s of fileSources ?? []) push(s.url, "file")
  }
  return out
}

/** One source's outcome, in the order sources were passed. */
export interface CatalogSourceResult {
  url: string
  entries: AppCatalogEntry[]
  /** True when `entries` come from the disk cache because the live fetch failed. */
  stale: boolean
  /** When the entries were fetched (live or cached), ISO-8601. */
  fetchedAt?: string
  /** False when the source yielded nothing at all (fetch failed, no cache). */
  ok: boolean
  /** The source address in the normalised form an entitlement's `catalogUrl`
   *  takes; absent when it is not an https address. */
  catalogUrl?: string
  /** EXPERIMENTAL. Public keys THIS source announces. They are only valid for
   *  this source and the apps it publishes: never merge them with another
   *  source's, always pair them with `url`. */
  keys: EntitlementKey[]
  /** EXPERIMENTAL. Listings of this source with no package. */
  showcases: AppCatalogShowcase[]
  /** EXPERIMENTAL. Address this source announces for its latest version an
   *  entitlement covers. */
  latestCoveredUrl?: string
  /** EXPERIMENTAL. Address this source announces for replacing an entitlement
   *  with a newer one. Always on the source's own origin; one that is not is
   *  dropped. */
  entitlementRefreshUrl?: string
}

export interface RemoteCatalogResult {
  entries: AppCatalogEntry[]
  warnings: string[]
  bySource: CatalogSourceResult[]
}

export interface RemoteCatalogClientOptions {
  /** Default 5 minutes. */
  ttlMs?: number
  /** Per-source request timeout. Default 5000. */
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
  /** Directory for the last-good copy of each source (`<sha1(url)>.json`).
   *  Absent = no disk cache (in-memory TTL cache only). */
  cacheDir?: string
}

export interface RemoteCatalogClient {
  /** Fetch + validate every source (in order, in parallel). A failing source
   *  never throws: it yields a `warnings` line and either its last cached
   *  copy (`stale`) or no entries. Live results are cached per URL in memory
   *  for `ttlMs` and on disk (when `cacheDir` is set); `refresh` bypasses the
   *  in-memory cache. */
  fetchSources(
    sources: readonly AppCatalogSource[],
    opts?: { refresh?: boolean },
  ): Promise<RemoteCatalogResult>
}

export const DEFAULT_REMOTE_CATALOG_TTL_MS = 5 * 60_000
export const DEFAULT_REMOTE_CATALOG_TIMEOUT_MS = 5_000

/** Disk-cache file for `url` under `cacheDir`. */
export function catalogCachePath(cacheDir: string, url: string): string {
  return join(cacheDir, `${createHash("sha1").update(url).digest("hex")}.json`)
}

interface CatalogDiskCache {
  url: string
  fetchedAt: string
  entries: unknown[]
  showcases?: unknown[]
  keys?: unknown
  latestCoveredUrl?: unknown
  entitlementRefreshUrl?: unknown
}

type SourceFetch = CatalogSourceResult & { warnings: string[] }

type SourceExtras = Pick<CatalogSourceResult, "keys" | "showcases" | "latestCoveredUrl" | "entitlementRefreshUrl">

const noExtras = (): SourceExtras => ({ keys: [], showcases: [] })

/** Both are https addresses and share one origin (scheme, host, port). */
function sameOrigin(address: string, catalog: string): boolean {
  const base = normalizeHttpsUrl(catalog)
  return base !== undefined && new URL(address).origin === new URL(base).origin
}

/** Validate the experimental members of one source's document. A malformed
 *  key, showcase or address is dropped with a warning; it never breaks the
 *  catalog. */
async function readExtras(
  url: string,
  raw: { showcases: unknown[]; keys: unknown; latestCoveredUrl: unknown; entitlementRefreshUrl: unknown },
): Promise<{ extras: SourceExtras; warnings: string[] }> {
  const warnings: string[] = []
  const showcases: AppCatalogShowcase[] = []
  raw.showcases.forEach((s, i) => {
    const parsed = AppCatalogShowcaseSchema.safeParse(s)
    if (parsed.success) showcases.push(parsed.data)
    else warnings.push(`catalog source ${url}: showcases[${i}] invalid (${parsed.error.issues[0]?.message ?? "schema mismatch"}); ignored`)
  })
  const read = readEntitlementKeys(raw.keys)
  warnings.push(...read.warnings.map(w => `catalog source ${url}: ${w}; key ignored`))
  let latestCoveredUrl: string | undefined
  if (raw.latestCoveredUrl !== undefined) {
    latestCoveredUrl = normalizeHttpsUrl(raw.latestCoveredUrl)
    if (latestCoveredUrl === undefined) warnings.push(`catalog source ${url}: latestCoveredUrl is not an https address; ignored`)
  }
  let entitlementRefreshUrl: string | undefined
  if (raw.entitlementRefreshUrl !== undefined) {
    const announced = normalizeHttpsUrl(raw.entitlementRefreshUrl)
    if (announced === undefined) {
      warnings.push(`catalog source ${url}: entitlementRefreshUrl is not an https address; ignored`)
    } else if (sameOrigin(announced, url)) {
      entitlementRefreshUrl = announced
    } else {
      warnings.push(`catalog source ${url}: entitlementRefreshUrl is not on the catalog's own origin; ignored`)
    }
  }
  return {
    extras: {
      keys: read.keys,
      showcases,
      ...(latestCoveredUrl !== undefined ? { latestCoveredUrl } : {}),
      ...(entitlementRefreshUrl !== undefined ? { entitlementRefreshUrl } : {}),
    },
    warnings,
  }
}

export function createRemoteCatalogClient(
  options: RemoteCatalogClientOptions = {},
): RemoteCatalogClient {
  const ttlMs = options.ttlMs ?? DEFAULT_REMOTE_CATALOG_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_CATALOG_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const cacheDir = options.cacheDir
  const cache = new Map<string, { at: number; result: SourceFetch }>()

  async function readDiskCache(url: string): Promise<{ entries: AppCatalogEntry[]; extras: SourceExtras; warnings: string[]; fetchedAt: string } | undefined> {
    if (cacheDir === undefined) return undefined
    try {
      const raw = JSON.parse(await readFile(catalogCachePath(cacheDir, url), "utf8")) as Partial<CatalogDiskCache>
      if (raw.url !== url || !Array.isArray(raw.entries) || typeof raw.fetchedAt !== "string") return undefined
      const entries: AppCatalogEntry[] = []
      for (const e of raw.entries) {
        const parsed = AppCatalogEntrySchema.safeParse(e)
        if (parsed.success) entries.push(parsed.data)
      }
      // Re-read, not trusted: the cache file is only as good as the disk.
      const { extras, warnings } = await readExtras(url, { showcases: raw.showcases ?? [], keys: raw.keys, latestCoveredUrl: raw.latestCoveredUrl, entitlementRefreshUrl: raw.entitlementRefreshUrl })
      return { entries, extras, warnings, fetchedAt: raw.fetchedAt }
    } catch {
      return undefined
    }
  }

  async function writeDiskCache(url: string, entries: AppCatalogEntry[], extras: SourceExtras, fetchedAt: string): Promise<void> {
    if (cacheDir === undefined) return
    try {
      await mkdir(cacheDir, { recursive: true })
      const file = catalogCachePath(cacheDir, url)
      const tmp = `${file}.tmp-${process.pid}`
      const body: CatalogDiskCache = {
        url,
        fetchedAt,
        entries,
        ...(extras.showcases.length > 0 ? { showcases: extras.showcases } : {}),
        ...(extras.keys.length > 0 ? { keys: extras.keys } : {}),
        ...(extras.latestCoveredUrl !== undefined ? { latestCoveredUrl: extras.latestCoveredUrl } : {}),
        ...(extras.entitlementRefreshUrl !== undefined ? { entitlementRefreshUrl: extras.entitlementRefreshUrl } : {}),
      }
      await writeFile(tmp, JSON.stringify(body, null, 2) + "\n", "utf8")
      await rename(tmp, file)
    } catch {
      // Best-effort — a cache write failure must not fail the listing.
    }
  }

  async function failed(url: string, warning: string): Promise<SourceFetch> {
    const cached = await readDiskCache(url)
    const catalogUrl = normalizeHttpsUrl(url)
    if (cached === undefined) {
      return { url, entries: [], ...noExtras(), ...(catalogUrl !== undefined ? { catalogUrl } : {}), warnings: [warning], stale: false, ok: false }
    }
    return {
      url,
      entries: cached.entries,
      ...cached.extras,
      ...(catalogUrl !== undefined ? { catalogUrl } : {}),
      warnings: [`${warning}; using the copy cached at ${cached.fetchedAt}`, ...cached.warnings],
      stale: true,
      fetchedAt: cached.fetchedAt,
      ok: true,
    }
  }

  async function fetchOne(url: string): Promise<SourceFetch> {
    let body: unknown
    try {
      const res = await fetchHttpsAllTheWay(
        url,
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) },
        fetchImpl,
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      body = await res.json()
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
      const reason = timedOut
        ? `timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err)
      return failed(url, `catalog source ${url}: ${reason}`)
    }
    const shape = RemoteCatalogSchema.safeParse(body)
    if (!shape.success) {
      return failed(url, `catalog source ${url}: expected { entries: [...] }`)
    }
    const entries: AppCatalogEntry[] = []
    const rawShowcases: unknown[] = []
    const warnings: string[] = []
    if (shape.data.schema !== undefined && shape.data.schema !== CATALOG_SCHEMA_V1) {
      warnings.push(
        `catalog source ${url}: unknown schema "${shape.data.schema}" — reading its entries as ${CATALOG_SCHEMA_V1}`,
      )
    }
    shape.data.entries.forEach((raw, i) => {
      const parsed = AppCatalogEntrySchema.safeParse(raw)
      if (parsed.success) {
        entries.push(parsed.data)
        return
      }
      // An entry with no `source` at all is a showcase candidate.
      const isShowcase = typeof raw === "object" && raw !== null && !("source" in raw)
      const showcase = isShowcase ? AppCatalogShowcaseSchema.safeParse(raw) : undefined
      if (showcase?.success) {
        rawShowcases.push(showcase.data)
      } else {
        const failure = showcase !== undefined && !showcase.success ? showcase : parsed
        warnings.push(`catalog source ${url}: entries[${i}] invalid (${failure.error.issues[0]?.message ?? "schema mismatch"})`)
      }
    })
    const read = await readExtras(url, { showcases: rawShowcases, keys: shape.data.keys, latestCoveredUrl: shape.data.latestCoveredUrl, entitlementRefreshUrl: shape.data.entitlementRefreshUrl })
    warnings.push(...read.warnings)
    const fetchedAt = new Date(now()).toISOString()
    await writeDiskCache(url, entries, read.extras, fetchedAt)
    const catalogUrl = normalizeHttpsUrl(url)
    return { url, entries, ...read.extras, ...(catalogUrl !== undefined ? { catalogUrl } : {}), warnings, stale: false, fetchedAt, ok: true }
  }

  return {
    async fetchSources(sources, opts = {}) {
      const results = await Promise.all(
        sources.map(async ({ url }) => {
          const hit = cache.get(url)
          if (!opts.refresh && hit && now() - hit.at < ttlMs) return hit.result
          const result = await fetchOne(url)
          // Neither failures nor stale disk fallbacks are cached in memory,
          // so a flaky source retries on the next call.
          if (!result.stale && (result.entries.length > 0 || result.warnings.length === 0)) {
            cache.set(url, { at: now(), result })
          } else {
            cache.delete(url)
          }
          return result
        }),
      )
      return {
        entries: results.flatMap(r => r.entries),
        warnings: results.flatMap(r => r.warnings),
        bySource: results.map(({ warnings: _warnings, ...rest }) => rest),
      }
    },
  }
}

/**
 * Compare dotted numeric versions (`1.2.10` > `1.2.9`); a pre-release suffix
 * (`1.2.0-beta`) ranks below the same core. Returns -1 | 0 | 1, or
 * `undefined` when either side isn't `N.N.N`-shaped.
 */
export function compareCatalogVersions(a: string, b: string): number | undefined {
  const parse = (v: string): { core: number[]; pre: boolean } | undefined => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v.trim())
    return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] !== undefined } : undefined
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa === undefined || pb === undefined) return undefined
  for (let i = 0; i < 3; i++) {
    const d = pa.core[i]! - pb.core[i]!
    if (d !== 0) return d < 0 ? -1 : 1
  }
  if (pa.pre === pb.pre) return 0
  return pa.pre ? -1 : 1
}

/**
 * Is catalog `entry` an update for an installed app (recorded `source`,
 * APP.md `version`)? Only for the same source kind, only when the pin
 * differs (bundle sha256 / git commit), and never when the entry's version
 * is LOWER than the installed one — a catalog listing an older release is
 * not an update.
 */
export function isCatalogUpdate(
  installed: { readonly source?: AppSource; readonly version?: string },
  entry: AppCatalogEntry,
): boolean {
  const s = installed.source
  if (s === undefined || s.kind === "local" || s.kind !== entry.source.kind) return false
  const offered = entry.source
  const differs =
    s.kind === "agentapp"
      ? offered.kind === "agentapp" && offered.sha256.toLowerCase() !== s.sha256.toLowerCase()
      : offered.kind === "git" && offered.sha.toLowerCase() !== s.sha.toLowerCase()
  if (!differs) return false
  const installedVersion = s.kind === "agentapp" ? s.version : installed.version
  const offeredVersion = offered.kind === "agentapp" ? offered.version : entry.version
  if (installedVersion !== undefined && offeredVersion !== undefined) {
    const cmp = compareCatalogVersions(offeredVersion, installedVersion)
    if (cmp !== undefined && cmp < 0) return false
  }
  return true
}
