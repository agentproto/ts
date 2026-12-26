/**
 * EXPERIMENTAL. Ask a publisher for the latest version an entitlement covers,
 * for an app whose listed version came out after its update window. Whether that
 * version may replace the installed one is for the caller to say.
 *
 * The answer is one catalog entry. The catalog document does not hold that
 * version, so its digest comes from this answer: it is worth as much as the
 * catalog only if it comes from the same place. Hence the exact origin of the
 * catalog, over https, and no redirect at all. The entry is then handled like
 * any other: its package must match its digest, app and version.
 */

import { isSameApp } from "@agentproto/apps"
import { boundedText } from "../bounded-text.js"
import { AppCatalogEntrySchema, compareCatalogVersions, type AppCatalogEntry } from "../catalog.js"
import type { Entitlement } from "../entitlement.js"
import { listingProblem, type PublisherCatalog } from "./check.js"
import type { EntitlementCredential } from "./credential.js"

const TIMEOUT_MS = 15_000
const MAX_BYTES = 256 * 1024

export type LatestCovered = { readonly ok: true; readonly entry: AppCatalogEntry; readonly version: string } | { readonly ok: false; readonly reason: string }

const no = (reason: string): LatestCovered => ({ ok: false, reason })
const UNUSABLE = "the publisher's answer about the latest covered version cannot be used"

export async function fetchLatestCovered(
  input: {
    readonly appId: string
    readonly catalog: PublisherCatalog
    readonly listedVersion: string | undefined
    readonly entitlement: Entitlement
    readonly credential: EntitlementCredential
  },
  fetchImpl: typeof fetch = fetch,
): Promise<LatestCovered> {
  const { appId, catalog, listedVersion, entitlement, credential } = input
  const { latestCoveredUrl, catalogUrl } = catalog
  if (latestCoveredUrl === undefined || catalogUrl === undefined) return no("the publisher does not say which earlier version is covered")
  const url = new URL(latestCoveredUrl)
  if (url.protocol !== "https:" || url.origin !== new URL(catalogUrl).origin) {
    return no("the address for the latest covered version is not on the origin of the catalog, so it was not asked")
  }

  let body: string | undefined
  try {
    const res = await fetchImpl(url, { headers: { ...credential.headersFor(url), accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (res.status !== 200) {
      await res.body?.cancel()
      if (res.status === 404) return no("the publisher has no version this entitlement covers")
      if (res.status === 401 || res.status === 403) return no(`the publisher did not accept the entitlement (HTTP ${res.status})`)
      return no(`${UNUSABLE} (HTTP ${res.status})`)
    }
    body = await boundedText(res, MAX_BYTES)
  } catch {
    return no("the publisher could not be asked which version is covered")
  }

  let entry: AppCatalogEntry
  try {
    entry = AppCatalogEntrySchema.parse(JSON.parse(body ?? ""))
  } catch {
    return no(UNUSABLE)
  }
  const { source } = entry
  if (!isSameApp(entry.appId, appId) || entry.entitlement === undefined || source.kind !== "agentapp" || (entry.version !== undefined && entry.version !== source.version)) return no(UNUSABLE)
  // Never the listed version under another digest or date, nor a newer one.
  if (listedVersion !== undefined && (source.version === listedVersion || (compareCatalogVersions(source.version, listedVersion) ?? -1) >= 0)) return no(UNUSABLE)
  const problem = listingProblem(entitlement, entry)
  if (problem === "edition") return no("the version the publisher offers is for another edition of the app")
  if (problem !== undefined) {
    return no("the version the publisher offers came out after the update window of the entitlement recorded here; if the license was renewed, record it again")
  }
  return { ok: true, entry, version: source.version }
}
