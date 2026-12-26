/**
 * EXPERIMENTAL. What the install tools need of licenses, in one object: the
 * download of a paid package, the checks made before an install, and the
 * recording of an entitlement from a file. The catalog is always read from an
 * address the caller gives, never from one found in an entitlement.
 */

import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { isSameApp } from "@agentproto/apps"
import type { AppCatalogEntry, AppCatalogSource, RemoteCatalogClient } from "../catalog.js"
import { httpsUrl } from "../entitlement-keys.js"
import { ENTITLEMENT_MAX_CHARS } from "../entitlement.js"
import type { InstallPreflightCheck } from "../install/preflight.js"
import type { ProvisionCheck } from "../install/provision.js"
import type { StagedApp } from "../remote-install.js"
import { acceptEntitlement, checkAppEntitlement, type AppEntitlementRefusal, type EntitlementAcceptance, type PublisherCatalog, type PublisherConfirmation } from "./check.js"
import { stageEntitledApp } from "./stage.js"
import { createEntitlementStore, type EntitlementStore } from "./store.js"

/** An install stopped by the entitlement check, for callers that report errors. */
export class EntitlementRefusedError extends Error {
  override readonly name = "EntitlementRefusedError"
  constructor(readonly refusal: AppEntitlementRefusal) {
    super(`"${refusal.appId}" was not installed or changed (${refusal.code}): ${refusal.reason}.`)
  }
}

export interface InstallLicensing {
  /** Check, then download the package a catalog lists. Throws `EntitlementRefusedError`. */
  stage(input: { appsDir: string; appId: string; version?: string; catalogUrl: string }): Promise<StagedApp>
  /** What the catalog at an address lists, configured or not. */
  entries(catalogUrl: string): Promise<readonly AppCatalogEntry[]>
  /** Record an entitlement. Publisher keys count once `confirmed`. */
  accept(input: { token: string; appId: string; catalogUrl: string; confirmed?: PublisherConfirmation }): Promise<EntitlementAcceptance>
  /** Catalogs of the publishers the user confirmed. */
  publisherSources(): Promise<AppCatalogSource[]>
  readonly preflight: InstallPreflightCheck
  readonly provisionCheck: ProvisionCheck
  /** The refusal of one app, `undefined` when it may be installed. */
  refusal(app: { appId: string; version?: string; catalogUrl: string }): Promise<AppEntitlementRefusal | undefined>
}

export function createInstallLicensing(deps: {
  readonly remoteCatalog: Pick<RemoteCatalogClient, "fetchSources">
  readonly store?: EntitlementStore
  readonly fetchImpl?: typeof fetch
}): InstallLicensing {
  // Resolved at each use: the home may be set after the tools are registered.
  const store = (): EntitlementStore => deps.store ?? createEntitlementStore()
  const catalogAt = async (url: string, refresh = false): Promise<PublisherCatalog> => {
    const [source] = (await deps.remoteCatalog.fetchSources([{ url }], { refresh })).bySource
    return source ?? { keys: [], entries: [], stale: true }
  }
  /** Judge on the copy of the catalog at hand; when that refuses, once more on a
   *  fresh one: a key or a release announced a minute ago must not be missed. */
  const settled = async <T extends { readonly ok: boolean }>(catalogUrl: string, judge: (catalog: PublisherCatalog) => Promise<T>): Promise<T> => {
    const first = await judge(await catalogAt(catalogUrl))
    return first.ok ? first : judge(await catalogAt(catalogUrl, true))
  }
  /** Nothing to say of an app the catalog does not sell: `stage` checks again. */
  const refusalOf = async (appId: string, version: string | undefined, catalogUrl: string): Promise<AppEntitlementRefusal | undefined> => {
    const check = await settled<{ ok: true } | { ok: false; refusal: AppEntitlementRefusal }>(catalogUrl, async catalog =>
      catalog.entries.some(e => isSameApp(e.appId, appId) && e.entitlement !== undefined)
        ? checkAppEntitlement({ appId, ...(version !== undefined ? { version } : {}), catalog }, store())
        : { ok: true },
    )
    return check.ok ? undefined : check.refusal
  }
  return {
    async stage({ catalogUrl, ...input }) {
      const result = await settled(catalogUrl, catalog => stageEntitledApp({ ...input, catalog }, { store: store(), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) }))
      if (!result.ok) throw new EntitlementRefusedError(result.refusal)
      return { ...result.staged, ...(result.entitlement !== undefined ? { license: { licenseId: result.entitlement.licenseId } } : {}) }
    },
    entries: async url => (await catalogAt(url)).entries,
    // The live catalog: a key added a minute ago must be seen.
    accept: async ({ catalogUrl, ...input }) => acceptEntitlement({ ...input, catalog: await catalogAt(catalogUrl, true) }, store()),
    publisherSources: async () => (await store().listPublishers()).filter(url => httpsUrl(url) === url).map(url => ({ url })),
    preflight: async steps => {
      const paid = steps.filter(s => s.entry?.entitlement !== undefined && s.catalogUrl !== undefined)
      const refusals = await Promise.all(paid.map(s => refusalOf(s.appId, s.version, s.catalogUrl as string)))
      return refusals.filter(r => r !== undefined)
    },
    // A folder comes from no catalog: there is nothing to check.
    provisionCheck: async ({ appId, version, catalogUrl }) => (catalogUrl === undefined ? undefined : refusalOf(appId, version, catalogUrl)),
    refusal: ({ appId, version, catalogUrl }) => refusalOf(appId, version, catalogUrl),
  }
}

/** Trim and bound the text of an entitlement; `undefined` when it cannot be one. */
export function entitlementText(raw: string): string | undefined {
  const text = raw.trim()
  return text.length <= ENTITLEMENT_MAX_CHARS && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text) ? text : undefined
}

/** Read an entitlement from a file. The error never quotes the content. */
export async function readEntitlementFile(path: string): Promise<string> {
  let raw: string | undefined
  try {
    // O_NONBLOCK: a named pipe must not hang the reader. Undefined on Windows.
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat()
      if (info.isFile() && info.size <= 2 * ENTITLEMENT_MAX_CHARS) raw = await file.readFile("utf8")
    } finally {
      await file.close()
    }
  } catch (err) {
    throw new Error(`the license file cannot be read (${(err as NodeJS.ErrnoException).code ?? "read error"})`)
  }
  const token = raw === undefined ? undefined : entitlementText(raw)
  if (token === undefined) throw new Error("the license file does not hold an entitlement")
  return token
}
