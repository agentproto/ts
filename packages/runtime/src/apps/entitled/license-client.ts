/**
 * EXPERIMENTAL. What a command run by the user needs to record an entitlement:
 * where the app is sold, reading an entitlement from an https address, and the
 * acceptance itself. No daemon is involved. No error of this file repeats the
 * address or the text it was given: both are secret.
 */

import { isSameApp } from "@agentproto/apps"
import { loadConfig, type CatalogConfig } from "../../config/config.js"
import { createRemoteCatalogClient, loadAppCatalogFile, resolveCatalogSources, type RemoteCatalogClient } from "../catalog.js"
import { httpsUrl } from "../entitlement-keys.js"
import { ENTITLEMENT_MAX_CHARS } from "../entitlement.js"
import { fetchHttpsAllTheWay } from "../https-only-fetch.js"
import { createInstallLicensing, entitlementText, type InstallLicensing } from "./licensing.js"
import type { EntitlementStore } from "./store.js"

const ADDRESS_TIMEOUT_MS = 30_000

/** The catalog of a paid app. */
export interface PaidAppCatalog {
  /** As it is registered, else in normalised form. */
  readonly url: string
  /** The package it lists for the app, to hand to `app_install`. */
  readonly package?: { readonly url: string; readonly sha256: string; readonly version: string }
}

export interface LicenseClient {
  readonly licensing: InstallLicensing
  /** The registered catalogs that sell `appId`; a listing without a package
   *  leads to the catalog of its publisher. */
  catalogsSelling(appId: string): Promise<PaidAppCatalog[]>
  /** The catalog at `url`, an https address the user gave. */
  catalogAt(url: string, appId: string): Promise<PaidAppCatalog>
  readAddress(address: string): Promise<string>
}

export function createLicenseClient(
  deps: {
    readonly fetchImpl?: typeof fetch
    readonly store?: EntitlementStore
    readonly loadCatalogConfig?: () => Promise<{ catalog?: CatalogConfig }>
    readonly catalogPath?: string
  } = {},
): LicenseClient {
  const remoteCatalog: RemoteCatalogClient = createRemoteCatalogClient(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  const licensing = createInstallLicensing({ remoteCatalog, ...(deps.store ? { store: deps.store } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })

  const registered = async (): Promise<{ url: string }[]> => {
    const [file, config, publishers] = await Promise.all([
      loadAppCatalogFile(deps.catalogPath),
      (deps.loadCatalogConfig ?? loadConfig)().catch(() => ({ catalog: undefined })),
      licensing.publisherSources(),
    ])
    return [...resolveCatalogSources(file.sources, config.catalog), ...publishers]
  }
  const paidPackage = async (url: string, appId: string): Promise<PaidAppCatalog["package"]> => {
    const source = (await licensing.entries(url)).find(e => isSameApp(e.appId, appId) && e.entitlement !== undefined)?.source
    return source?.kind === "agentapp" ? { url: source.url, sha256: source.sha256, version: source.version } : undefined
  }
  const catalogAt = async (url: string, appId: string): Promise<PaidAppCatalog> => {
    const pkg = await paidPackage(url, appId)
    return { url, ...(pkg !== undefined ? { package: pkg } : {}) }
  }

  return {
    licensing,
    async catalogsSelling(appId) {
      const sources = await registered()
      const { bySource } = await remoteCatalog.fetchSources(sources)
      const found = new Map<string, string>()
      const add = (url: string): void => {
        const key = httpsUrl(url)
        if (key !== undefined && !found.has(key)) found.set(key, url)
      }
      // Registered catalogs first: the address kept is the registered one.
      for (const s of bySource) if (s.entries.some(e => isSameApp(e.appId, appId) && e.entitlement !== undefined)) add(s.url)
      for (const s of bySource) {
        for (const c of s.showcases) {
          if (!isSameApp(c.appId, appId)) continue
          add(sources.find(r => httpsUrl(r.url) === httpsUrl(c.publisherCatalogUrl))?.url ?? c.publisherCatalogUrl)
        }
      }
      return Promise.all([...found.values()].map(url => catalogAt(url, appId)))
    },
    async catalogAt(raw, appId) {
      const url = httpsUrl(raw)
      if (url === undefined) throw new Error("the catalog address must be a plain https address")
      return catalogAt((await registered()).find(s => httpsUrl(s.url) === url)?.url ?? url, appId)
    },
    readAddress: address => readLicenseAddress(address, deps.fetchImpl),
  }
}

/** `{"entitlement": "..."}`, or the text of the entitlement alone. */
function answered(body: string): string {
  try {
    const { entitlement } = JSON.parse(body) as { entitlement?: unknown }
    return typeof entitlement === "string" ? entitlement : ""
  } catch {
    return body
  }
}

/** GET an entitlement. The address is a secret: it gives access to it. */
export async function readLicenseAddress(address: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!URL.canParse(address) || new URL(address).protocol !== "https:") throw new Error("the license address must be an https address")
  let body: string | undefined
  let status = 0
  try {
    const res = await fetchHttpsAllTheWay(address, { signal: AbortSignal.timeout(ADDRESS_TIMEOUT_MS), headers: { accept: "text/plain, */*" } }, fetchImpl)
    status = res.status
    if (res.ok && res.body !== null) {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body) {
        size += chunk.byteLength
        if (size > 2 * ENTITLEMENT_MAX_CHARS) break
        chunks.push(chunk)
      }
      if (size <= 2 * ENTITLEMENT_MAX_CHARS) body = Buffer.concat(chunks).toString("utf8")
    } else {
      await res.body?.cancel()
    }
  } catch {
    // The cause may quote the address, so it is not passed on.
    throw new Error("the license address could not be read: check the connection and the address")
  }
  if (status < 200 || status > 299) {
    const why = status === 401 || status === 403 || status === 404 || status === 410 ? "; it may have expired, ask the publisher for a new one" : ""
    throw new Error(`the license address answered HTTP ${status}${why}`)
  }
  const token = body === undefined ? undefined : entitlementText(answered(body))
  if (token === undefined) throw new Error("the license address did not give an entitlement")
  return token
}

export { isCopyableAddress } from "./copyable-command.js"
export { entitlementText, readEntitlementFile } from "./licensing.js"
export type { PublisherChallenge } from "./check.js"
