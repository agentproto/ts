/**
 * EXPERIMENTAL. Download the package of an app a catalog lists, presenting the
 * recorded entitlement when the app needs one. A refusal of the entitlement
 * decided on this machine comes before the first write and the first request to
 * the publisher. What the package is can only be checked once it is downloaded:
 * the whole file before it is opened, then its digest, app and version. A
 * package refused then is removed.
 * A refusal by the publisher's server is a `DownloadRefusedError`, except for a
 * repair released after the update window: the publisher decides who gets it, so
 * its refusal reads as a version that is not covered.
 */

import type { AppCatalogEntry } from "../catalog.js"
import type { Entitlement } from "../entitlement.js"
import { DownloadRefusedError, stageAgentApp, type StagedApp } from "../remote-install.js"
import { checkAppEntitlement, outsideWindow, type EntitlementCheck, type PublisherCatalog } from "./check.js"
import { fetchWithEntitlement } from "./credential.js"
import type { EntitlementStore } from "./store.js"

const ENTITLEMENT_REFUSED =
  "The publisher did not accept the entitlement recorded on this machine: it may have been replaced or withdrawn. " +
  "Get it again from the publisher and record it with `agentproto app license add`. " +
  "Nothing was changed: the recorded entitlement is kept, and so is the installed version."

export type StagedEntitledApp =
  | { readonly ok: true; readonly staged: StagedApp; readonly entry: AppCatalogEntry; readonly entitlement?: Entitlement }
  | Extract<EntitlementCheck, { readonly ok: false }>

export async function stageEntitledApp(
  input: { readonly appsDir: string; readonly appId: string; readonly version?: string; readonly catalog: PublisherCatalog },
  deps: { readonly store: EntitlementStore; readonly fetchImpl?: typeof fetch },
): Promise<StagedEntitledApp> {
  const check = await checkAppEntitlement(input, deps.store)
  if (!check.ok) return check
  const { entry, entitlement, credential } = check
  if (entry.source.kind !== "agentapp") {
    throw new Error(`"${input.appId}" is not listed as a .agentapp package.`)
  }
  const { url, sha256, version, archiveSha256 } = entry.source
  if (credential !== undefined && !url.startsWith("https://")) {
    throw new Error(`"${input.appId}" needs an entitlement and its package is not served over https.`)
  }
  if (entry.entitlement !== undefined && archiveSha256 === undefined) {
    throw new Error(`the catalog gives no archiveSha256 for "${input.appId}": the package of a paid app is not downloaded when it cannot be checked before it is opened.`)
  }
  let staged: StagedApp
  try {
    staged = await stageAgentApp({
      appsDir: input.appsDir,
      url,
      // Always the digest the catalog announces, never the caller's.
      expectedSha256: sha256,
      announced: { appId: entry.appId, version, ...(archiveSha256 !== undefined ? { archiveSha256 } : {}) },
      ...(credential !== undefined
        ? { request: (target: string, signal: AbortSignal) => fetchWithEntitlement(target, signal, credential, deps.fetchImpl) }
        : {}),
    })
  } catch (err) {
    if (credential === undefined || entitlement === undefined || !(err instanceof DownloadRefusedError)) throw err
    if (entry.entitlement?.fix === true && outsideWindow(entitlement, entry)) {
      return {
        ok: false,
        refusal: {
          appId: input.appId,
          code: "entitlement-version-not-covered",
          reason: `the publisher does not give this repair to the license recorded here; an installed version keeps working, and the license is renewed at ${entry.entitlement.purchaseUrl}`,
          renewal: { url: entry.entitlement.purchaseUrl, licenseId: entitlement.licenseId },
        },
        held: { entry, entitlement, credential },
      }
    }
    throw new DownloadRefusedError(err.url, err.status, ENTITLEMENT_REFUSED)
  }
  return { ok: true, staged, entry, ...(entitlement !== undefined ? { entitlement } : {}) }
}
