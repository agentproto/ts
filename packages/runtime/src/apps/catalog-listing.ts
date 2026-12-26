/**
 * EXPERIMENTAL. What `app_catalog` reports about paid catalogs, as pure
 * functions of what each source announced (so the rules live here, not in the
 * tool):
 *
 *  - `paidFields`: the `entitlement` / `releasedAt` of an installable entry.
 *  - `showcaseListing`: the showcases, AFTER every installable entry (local
 *    entries, remote entries, installed apps, builtin panels), whatever the
 *    order of the sources. A showcase never hides an installable entry: it is
 *    left out when its app id is already listed, or superseded by a listed
 *    entry (`replaces`). Each carries `installable: false` and no `source`, so
 *    a screen never offers to install it.
 *  - `sourceAnnouncements`: the keys and `latestCoveredUrl` of each source that
 *    announces some, once per source, each with that source's own address. Keys
 *    are never merged across sources and never repeated on an entry.
 *
 * Nothing here changes what a catalog without paid fields reports: every
 * function returns nothing for it.
 */

import { catalogEntryReplaces, isCatalogUpdate, type AppCatalogEntry, type AppCatalogShowcase, type CatalogSourceResult } from "./catalog.js"
import type { InstalledApp } from "./registry.js"

/** What one source announced, in the order sources were queried. */
export interface CatalogSourceListing {
  /** The source address, as `catalogUrl` on its entries. */
  url: string
  /** Same address in the normalised form an entitlement's `catalog` claim takes. */
  entitlementCatalogUrl?: string
  origin: string
  stale: boolean
  keys: CatalogSourceResult["keys"]
  showcases: AppCatalogShowcase[]
  latestCoveredUrl?: string
  entitlementRefreshUrl?: string
}

/** The listing of each source, from the client's per-source results and the
 *  resolved sources they were fetched for (same order). */
export function catalogSourceListings(
  sources: readonly { url: string; origin: string }[],
  results: readonly CatalogSourceResult[] | undefined,
): CatalogSourceListing[] {
  const out: CatalogSourceListing[] = []
  ;(results ?? []).forEach((r, i) => {
    const src = sources[i]
    if (src === undefined) return
    out.push({
      url: src.url,
      ...(r.catalogUrl !== undefined ? { entitlementCatalogUrl: r.catalogUrl } : {}),
      origin: src.origin,
      stale: r.stale,
      keys: r.keys,
      showcases: r.showcases,
      ...(r.latestCoveredUrl !== undefined ? { latestCoveredUrl: r.latestCoveredUrl } : {}),
      ...(r.entitlementRefreshUrl !== undefined ? { entitlementRefreshUrl: r.entitlementRefreshUrl } : {}),
    })
  })
  return out
}

/** A remote entry with where it came from, as `app_catalog` loads it. */
export interface RemoteEntryRef {
  entry: AppCatalogEntry
  origin: string
  catalogUrl: string
  stale: boolean
}

/** The `app_catalog` row of an installable remote entry, with the install
 *  status of the app (if installed). */
export function remoteEntryRow(
  { entry, origin, catalogUrl, stale }: RemoteEntryRef,
  installed: InstalledApp | undefined,
): Record<string, unknown> {
  const name = entry.name ?? installed?.name
  const description = entry.description ?? installed?.description
  const installedCatalog =
    installed?.source !== undefined && installed.source.kind !== "local" ? installed.source.catalogId : undefined
  const updateAvailable =
    installed !== undefined &&
    installedCatalog !== undefined &&
    installedCatalog.url === catalogUrl &&
    isCatalogUpdate(installed, entry)
  return {
    appId: entry.appId,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(entry.category ? { category: entry.category } : {}),
    source: entry.source,
    ...(entry.placement ? { placement: entry.placement } : {}),
    ...(entry.version ? { version: entry.version } : {}),
    ...(entry.tier ? { tier: entry.tier } : {}),
    ...(entry.icon ? { icon: entry.icon } : {}),
    ...(entry.publisher ? { publisher: entry.publisher } : {}),
    ...(entry.publisherUrl ? { publisherUrl: entry.publisherUrl } : {}),
    ...(entry.license ? { license: entry.license } : {}),
    ...(entry.requires ? { requires: entry.requires } : {}),
    ...(entry.dependencies ? { dependencies: entry.dependencies } : {}),
    ...(entry.minAgentprotoVersion ? { minAgentprotoVersion: entry.minAgentprotoVersion } : {}),
    ...(entry.featured ? { featured: true } : {}),
    ...(entry.replaces !== undefined ? { replaces: entry.replaces } : {}),
    ...paidFields(entry),
    origin,
    catalogUrl,
    ...(stale ? { stale: true } : {}),
    installed: installed !== undefined,
    ...(installed?.version !== undefined ? { installedVersion: installed.version } : {}),
    ...(updateAvailable ? { updateAvailable: true } : {}),
    hasUi: installed?.ui !== undefined,
    hasArtifact: installed?.artifact !== undefined,
    hasSkill: installed?.skill !== undefined,
  }
}

/**
 * Append the rows of the remote entries not yet listed (`seen` holds the app
 * ids already listed and is updated), in source order. Returns the app ids
 * superseded (`replaces`) by the entries that WERE listed: an entry skipped as
 * a duplicate supersedes nothing.
 */
export function appendRemoteRows(
  refs: readonly RemoteEntryRef[],
  seen: Set<string>,
  installedById: ReadonlyMap<string, InstalledApp>,
  rows: Array<Record<string, unknown>>,
): Set<string> {
  const replaced = new Set<string>()
  for (const ref of refs) {
    if (seen.has(ref.entry.appId)) continue
    seen.add(ref.entry.appId)
    rows.push(remoteEntryRow(ref, installedById.get(ref.entry.appId)))
    for (const id of catalogEntryReplaces(ref.entry)) replaced.add(id)
  }
  return replaced
}

/** `entitlement` and `releasedAt` of an entry, when it has them. */
export function paidFields(entry: Pick<AppCatalogEntry, "entitlement" | "releasedAt">): Record<string, unknown> {
  return {
    ...(entry.entitlement !== undefined ? { entitlement: entry.entitlement } : {}),
    ...(entry.releasedAt !== undefined ? { releasedAt: entry.releasedAt } : {}),
  }
}

/**
 * The showcases to append, in source order (first source wins on an app id).
 * `listedIds` is every app id already in the listing; `replacedIds` the ids
 * its entries supersede.
 */
export function showcaseListing(
  sources: readonly CatalogSourceListing[],
  listedIds: ReadonlySet<string>,
  replacedIds: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  const taken = new Set<string>()
  const out: Array<Record<string, unknown>> = []
  for (const src of sources) {
    for (const s of src.showcases) {
      if (listedIds.has(s.appId) || replacedIds.has(s.appId) || taken.has(s.appId)) continue
      taken.add(s.appId)
      out.push({
        appId: s.appId,
        ...(s.name ? { name: s.name } : {}),
        ...(s.description ? { description: s.description } : {}),
        ...(s.category ? { category: s.category } : {}),
        ...(s.version ? { version: s.version } : {}),
        ...(s.icon ? { icon: s.icon } : {}),
        ...(s.publisher ? { publisher: s.publisher } : {}),
        ...(s.publisherUrl ? { publisherUrl: s.publisherUrl } : {}),
        ...paidFields(s),
        installable: false,
        publisherCatalogUrl: s.publisherCatalogUrl,
        origin: src.origin,
        catalogUrl: src.url,
        ...(src.stale ? { stale: true } : {}),
        installed: false,
        hasUi: false,
        hasArtifact: false,
        hasSkill: false,
      })
    }
  }
  return out
}

/** One block per source that announces keys, a `latestCoveredUrl` or an
 *  `entitlementRefreshUrl`; empty
 *  when none does. */
export function sourceAnnouncements(sources: readonly CatalogSourceListing[]): Array<Record<string, unknown>> {
  return sources
    .filter(s => s.keys.length > 0 || s.latestCoveredUrl !== undefined || s.entitlementRefreshUrl !== undefined)
    .map(s => ({
      catalogUrl: s.url,
      ...(s.entitlementCatalogUrl !== undefined ? { entitlementCatalogUrl: s.entitlementCatalogUrl } : {}),
      ...(s.keys.length > 0 ? { keys: s.keys } : {}),
      ...(s.latestCoveredUrl !== undefined ? { latestCoveredUrl: s.latestCoveredUrl } : {}),
      ...(s.entitlementRefreshUrl !== undefined ? { entitlementRefreshUrl: s.entitlementRefreshUrl } : {}),
      ...(s.stale ? { stale: true } : {}),
    }))
}
