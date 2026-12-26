import { resolveCatalogSources, type AppCatalogEntry, type AppCatalogSource, type RemoteCatalogClient } from "../catalog.js"
import { httpsUrl } from "../entitlement-keys.js"
import type { CatalogConfig } from "../../config/config.js"
import { catalogSourceListings, type CatalogSourceListing } from "../catalog-listing.js"

export interface RemoteCatalogEntryRef {
  entry: AppCatalogEntry
  origin: string
  catalogUrl: string
  stale: boolean
}

export interface RemoteCatalogEntryLoaderDeps {
  readonly remoteCatalog: RemoteCatalogClient
  readonly loadCatalogConfig: () => Promise<{ catalog?: CatalogConfig }>
  readonly fallbackCatalogEntries: readonly AppCatalogEntry[]
  /** Sources read after the configured ones (confirmed publishers). */
  readonly publisherSources?: () => Promise<readonly AppCatalogSource[]>
}

/** Every remote catalog entry (default source, then config/file sources),
 *  in precedence order, tagged with where it came from. Never throws: a
 *  failing source becomes a warning (and its disk-cached copy, or for the
 *  default source the embedded first-party list). */
export function createRemoteCatalogEntryLoader(
  deps: RemoteCatalogEntryLoaderDeps,
): (
  refresh: boolean,
  fileSources: readonly AppCatalogSource[] | undefined,
) => Promise<{ remoteEntries: RemoteCatalogEntryRef[]; warnings: string[]; listing: CatalogSourceListing[] }> {
  const { remoteCatalog, loadCatalogConfig, fallbackCatalogEntries } = deps
  return async (refresh, fileSources) => {
    let catalogConfig: { sources?: unknown; defaultSource?: unknown } | undefined
    try {
      catalogConfig = (await loadCatalogConfig()).catalog
    } catch {
      // unreadable config → default source + the catalog file's sources
    }
    const configured = resolveCatalogSources(fileSources, catalogConfig)
    const known = new Set(configured.map(s => httpsUrl(s.url) ?? s.url))
    const publishers = ((await deps.publisherSources?.()) ?? []).filter(s => !known.has(s.url))
    const sources = [...configured, ...publishers.map(s => ({ url: s.url, origin: "publisher" }))]
    const remote =
      sources.length > 0
        ? await remoteCatalog.fetchSources(sources, { refresh })
        : { entries: [], warnings: [], bySource: [] }
    const remoteEntries: RemoteCatalogEntryRef[] = []
    ;(remote.bySource ?? []).forEach((result, i) => {
      const src = sources[i]
      if (src === undefined) return
      if (src.origin === "default" && !result.ok) {
        // Default catalog unreachable and never cached: fall back to the
        // embedded first-party list so the listing is never empty of them.
        for (const entry of fallbackCatalogEntries) {
          remoteEntries.push({ entry, origin: "embedded", catalogUrl: src.url, stale: true })
        }
        return
      }
      for (const entry of result.entries) {
        remoteEntries.push({ entry, origin: src.origin, catalogUrl: src.url, stale: result.stale })
      }
    })
    return { remoteEntries, warnings: remote.warnings, listing: catalogSourceListings(sources, remote.bySource) }
  }
}
