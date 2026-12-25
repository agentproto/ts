/**
 * EXPERIMENTAL. Download the package of an app a catalog lists, presenting the
 * recorded entitlement when the app needs one. A refusal of the entitlement
 * decided on this machine comes before the first write and the first request to
 * the publisher. What the package is (digest, app, version) can only be checked
 * once it is downloaded; a package refused then is removed.
 * A refusal by the publisher's server is a `DownloadRefusedError`.
 */

import type { AppCatalogEntry } from "../catalog.js"
import type { Entitlement } from "../entitlement.js"
import { stageAgentApp, type StagedApp } from "../remote-install.js"
import { checkAppEntitlement, type AppEntitlementRefusal, type PublisherCatalog } from "./check.js"
import { fetchWithEntitlement } from "./credential.js"
import type { EntitlementStore } from "./store.js"

export type StagedEntitledApp =
  | { readonly ok: true; readonly staged: StagedApp; readonly entry: AppCatalogEntry; readonly entitlement?: Entitlement }
  | { readonly ok: false; readonly refusal: AppEntitlementRefusal }

export async function stageEntitledApp(
  input: { readonly appsDir: string; readonly appId: string; readonly catalog: PublisherCatalog },
  deps: { readonly store: EntitlementStore; readonly fetchImpl?: typeof fetch },
): Promise<StagedEntitledApp> {
  const check = await checkAppEntitlement(input, deps.store)
  if (!check.ok) return check
  const { entry, entitlement, credential } = check
  if (entry.source.kind !== "agentapp") {
    throw new Error(`"${input.appId}" is not listed as a .agentapp package.`)
  }
  const { url, sha256, version } = entry.source
  if (credential !== undefined && !url.startsWith("https://")) {
    throw new Error(`"${input.appId}" needs an entitlement and its package is not served over https.`)
  }
  const staged = await stageAgentApp({
    appsDir: input.appsDir,
    url,
    // Always the digest the catalog announces, never the caller's.
    expectedSha256: sha256,
    announced: { appId: entry.appId, version },
    ...(credential !== undefined
      ? { request: (target: string, signal: AbortSignal) => fetchWithEntitlement(target, signal, credential, deps.fetchImpl) }
      : {}),
  })
  return { ok: true, staged, entry, ...(entitlement !== undefined ? { entitlement } : {}) }
}
