/**
 * Catalog-entry construction for the publishing pipeline (`app pack
 * --release --entry`). Pure and testable: no fs, no network. The schema is
 * the runtime's `AppCatalogEntrySchema` -- never duplicated here.
 */

import { AppCatalogEntrySchema, type AppCatalogDependency, type AppCatalogEntry } from "@agentproto/runtime/app-catalog"
import type { ListingFields } from "./app-store-listing.js"

/** Base URL of the public `agentproto/apps` GitHub Releases. */
export const APP_RELEASES_BASE = "https://github.com/agentproto/apps/releases/download"

/** `<slug>` = last path segment of the appId without scope:
 *  `@agentik/session-chat` -> `session-chat`, `job-hunter` -> `job-hunter`. */
export function catalogSlug(appId: string): string {
  return appId.split("/").pop() ?? appId
}

/** Asset URL for a published bundle: tag `<slug>@<version>` (`@` encoded
 *  `%40`), asset `<slug>-<version>.agentapp`. */
export function bundleReleaseAssetUrl(slug: string, version: string): string {
  return `${APP_RELEASES_BASE}/${encodeURIComponent(`${slug}@${version}`)}/${slug}-${version}.agentapp`
}

/**
 * The catalog `dependencies` of an app from its APP.md `requires.apps`: each
 * entry is a bare id or an object; only `id`, `version` and `optional` are
 * published (never the workflows or tools it may call). Empty or absent
 * gives `undefined`, so the entry carries no field.
 */
export function catalogDependencies(requiresApps: unknown): AppCatalogDependency[] | undefined {
  if (!Array.isArray(requiresApps)) return undefined
  const out: AppCatalogDependency[] = []
  for (const raw of requiresApps) {
    if (typeof raw === "string") {
      if (raw.trim() !== "") out.push({ id: raw.trim() })
      continue
    }
    if (raw === null || typeof raw !== "object") continue
    const e = raw as { id?: unknown; version?: unknown; optional?: unknown }
    if (typeof e.id !== "string" || e.id.trim() === "") continue
    out.push({
      id: e.id.trim(),
      ...(typeof e.version === "string" && e.version.trim() !== "" ? { version: e.version.trim() } : {}),
      ...(e.optional === true ? { optional: true } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

export interface CatalogEntryInput {
  appId: string
  name?: string
  description?: string
  category?: string
  icon?: string
  placement?: AppCatalogEntry["placement"]
  version: string
  publisher?: string
  /** The app's `requires.agentproto`. */
  minAgentprotoVersion?: string
  /** Apps this app depends on, from {@link catalogDependencies}. */
  dependencies?: AppCatalogDependency[]
  /** URL of the published `.agentapp` (GitHub Releases by default). */
  url: string
  /** Aggregate SHA-256 of the bundle, as verified by `unpackApp` /
   *  `app_install {sha256}` -- the bundle manifest's `sha256`. */
  sha256: string
  /** Size in bytes of the `.agentapp` file. */
  size: number
  /** Store listing (APP.md `store:` block, see app-store-listing.ts). Its
   *  `icon` / `publisher` win over the plain fields above. */
  listing?: ListingFields
  /** App id(s) this entry supersedes (a renamed app). */
  replaces?: string | string[]
}

/**
 * Build + validate a bundle-tier `AppCatalogEntry` for a published
 * `.agentapp`. Throws when the resulting entry fails
 * `AppCatalogEntrySchema` (so callers can never persist an invalid entry).
 */
export function buildCatalogEntry(input: CatalogEntryInput): AppCatalogEntry {
  const entry: AppCatalogEntry = {
    appId: input.appId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    version: input.version,
    tier: "bundle",
    ...(input.placement !== undefined ? { placement: input.placement } : {}),
    ...(input.publisher !== undefined ? { publisher: input.publisher } : {}),
    license: { kind: "free" },
    ...(input.minAgentprotoVersion !== undefined ? { minAgentprotoVersion: input.minAgentprotoVersion } : {}),
    ...(input.dependencies !== undefined && input.dependencies.length > 0 ? { dependencies: input.dependencies } : {}),
    ...(input.listing ?? {}),
    ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    source: {
      kind: "agentapp",
      url: input.url,
      sha256: input.sha256,
      version: input.version,
      size: input.size,
    },
  }
  const parsed = AppCatalogEntrySchema.safeParse(entry)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((iss) => `${iss.path.join(".")}: ${iss.message}`)
      .join("; ")
    throw new Error(`invalid catalog entry for ${input.appId}: ${detail}`)
  }
  return parsed.data
}
