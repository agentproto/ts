/**
 * Catalog-entry construction for the publishing pipeline (`app pack
 * --release --entry`). Pure and testable: no fs, no network. The schema is
 * the runtime's `AppCatalogEntrySchema` -- never duplicated here.
 */

import { AppCatalogEntrySchema, catalogDependencies, paidEntryProblems, type AppCatalogDependency, type AppCatalogEntry } from "@agentproto/runtime/app-catalog"

export { catalogDependencies }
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
  /** SHA-256 (hex) of the whole `.agentapp` file, so a reader can check the
   *  archive before opening it. The aggregate above does not cover file names.
   *  Required when `paid` is set. */
  archiveSha256?: string
  /** Store listing (APP.md `store:` block, see app-store-listing.ts). Its
   *  `icon` / `publisher` win over the plain fields above. */
  listing?: ListingFields
  /** App id(s) this entry supersedes (a renamed app). */
  replaces?: string | string[]
  /** EXPERIMENTAL. A paid app: where it is bought and the release date of this
   *  version. Both or neither; with them the entry carries
   *  `entitlement: { required: true, purchaseUrl }`, `releasedAt` and
   *  `license: { kind: "paid" }`. Without them the entry is the free entry it
   *  always was. */
  paid?: { purchaseUrl: string; releasedAt: string }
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
    license: { kind: input.paid !== undefined ? "paid" : "free" },
    ...(input.minAgentprotoVersion !== undefined ? { minAgentprotoVersion: input.minAgentprotoVersion } : {}),
    ...(input.dependencies !== undefined && input.dependencies.length > 0 ? { dependencies: input.dependencies } : {}),
    ...(input.listing ?? {}),
    ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    ...(input.paid !== undefined
      ? { entitlement: { required: true as const, purchaseUrl: input.paid.purchaseUrl }, releasedAt: input.paid.releasedAt }
      : {}),
    source: {
      kind: "agentapp",
      url: input.url,
      sha256: input.sha256,
      version: input.version,
      size: input.size,
      ...(input.archiveSha256 !== undefined ? { archiveSha256: input.archiveSha256 } : {}),
    },
  }
  const parsed = AppCatalogEntrySchema.safeParse(entry)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((iss) => `${iss.path.join(".")}: ${iss.message}`)
      .join("; ")
    throw new Error(`invalid catalog entry for ${input.appId}: ${detail}`)
  }
  const problems = paidEntryProblems(parsed.data)
  if (problems.length > 0) throw new Error(`invalid catalog entry for ${input.appId}: ${problems.join("; ")}`)
  return parsed.data
}
