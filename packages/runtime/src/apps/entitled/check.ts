/**
 * EXPERIMENTAL. Decides whether this machine may install the version of an app
 * a catalog lists, and records a new entitlement.
 *
 * Trust. The catalog is always one the caller fetched from an address the user
 * gave or a source already registered, NEVER from an address read in a token:
 * a token names its own catalog, so following it would let anyone issue a
 * "valid" one. The first time a publisher is met, its address and the
 * fingerprint of its keys are handed back for the user to confirm; the keys are
 * then retained. Afterwards:
 *
 *   - only a key that is both retained and still announced is used, so a key the
 *     publisher withdraws stops counting at once;
 *   - a new or changed key counts for nothing until the user confirms it. The
 *     retained ones keep working meanwhile, so adding a key does not disturb
 *     anyone, and taking over the address of a catalog is not enough to have
 *     another key accepted;
 *   - keys read from a stale copy are never offered for confirmation.
 *
 * A refusal is a normal result. Its `reason` is made of fixed text and catalog
 * data, never of anything read from a token; the license id has its own field.
 */

import { createHash } from "node:crypto"
import { isSameApp } from "@agentproto/apps"
import type { AppCatalogEntry, CatalogSourceResult } from "../catalog.js"
import { allowsEdition, coversRelease, verifyEntitlement, type Entitlement, type EntitlementKey } from "../entitlement.js"
import type { InstalledAppLicense } from "../registry.js"
import { EntitlementCredential } from "./credential.js"
import type { EntitlementStore } from "./store.js"

export type EntitlementRefusalCode =
  | "entitlement-required"
  | "entitlement-invalid"
  /** Genuine, but it carries a condition this version cannot apply. */
  | "entitlement-unsupported"
  | "entitlement-version-not-covered"

export interface AppEntitlementRefusal {
  readonly appId: string
  readonly code: EntitlementRefusalCode
  readonly reason: string
  /** For a version that is not covered: where the update window is extended,
   *  and the license to name there. */
  readonly renewal?: { readonly url: string; readonly licenseId: string }
}

/** One fetched source: its own address, keys and entries, never merged. */
export type PublisherCatalog = Pick<CatalogSourceResult, "catalogUrl" | "keys" | "entries" | "stale" | "latestCoveredUrl">

/** What the user is shown and confirms. Passed back unchanged: a catalog that
 *  announces other keys in between has another fingerprint. */
export interface PublisherConfirmation {
  readonly catalogUrl: string
  /** `sha256:<hex>` of the announced keys. */
  readonly fingerprint: string
}

export interface PublisherChallenge extends PublisherConfirmation {
  /** `first-contact`: never confirmed. `keys-changed`: known, with a new or
   *  different key. */
  readonly why: "first-contact" | "keys-changed"
}

export type EntitlementCheck =
  | {
      readonly ok: true
      /** The entry that was checked, the one to install. */
      readonly entry: AppCatalogEntry
      /** Both absent for an app that needs no entitlement. */
      readonly entitlement?: Entitlement
      readonly credential?: EntitlementCredential
    }
  | {
      readonly ok: false
      readonly refusal: AppEntitlementRefusal
      /** A genuine entitlement that does not cover the listed version: what is
       *  needed to look for one it covers. */
      readonly held?: { readonly entry: AppCatalogEntry; readonly entitlement: Entitlement; readonly credential: EntitlementCredential }
    }

export type EntitlementAcceptance =
  | { readonly ok: true; readonly entitlement: Entitlement }
  | {
      readonly ok: false
      readonly refusal: AppEntitlementRefusal
      /** Present when a confirmation by the user is all that is missing. */
      readonly confirm?: PublisherChallenge
    }

export function keysFingerprint(keys: readonly EntitlementKey[]): string {
  const lines = keys.map(k => JSON.stringify([k.keyId, k.publicKey])).sort()
  return `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex")}`
}

const UNCONFIRMED = "the publisher's keys have not been confirmed on this machine; add the entitlement again to confirm them"

const UNSUPPORTED = "the entitlement has a condition this version of agentproto does not know; update agentproto, then try again"

type Judgement =
  | { readonly verdict: "refused"; readonly code: EntitlementRefusalCode; readonly reason: string }
  | { readonly verdict: "unconfirmed" | "trusted"; readonly entitlement: Entitlement; readonly known: boolean }

/** Verify `token` against one catalog, then say whether the key that signed it
 *  is a confirmed one. */
async function judge(
  token: string,
  appId: string,
  catalog: PublisherCatalog,
  store: EntitlementStore,
): Promise<Judgement> {
  const { catalogUrl, keys: announced } = catalog
  if (catalogUrl === undefined) return { verdict: "refused", code: "entitlement-invalid", reason: "the catalog that lists the app is not served over https" }
  const result = await verifyEntitlement(token, { appId, keys: announced })
  if (!result.ok) {
    return result.reason === "unsupported"
      ? { verdict: "refused", code: "entitlement-unsupported", reason: UNSUPPORTED }
      : { verdict: "refused", code: "entitlement-invalid", reason: result.message }
  }
  const { entitlement } = result
  if (entitlement.catalogUrl !== catalogUrl) return { verdict: "refused", code: "entitlement-invalid", reason: "the entitlement was issued for another catalog" }

  const retained = await store.readPublisherKeys(catalogUrl)
  const usable =
    retained.status === "ok"
      ? announced.filter(a => retained.keys.some(r => r.keyId === a.keyId && r.publicKey === a.publicKey))
      : []
  const trusted = usable.length > 0 && (await verifyEntitlement(token, { appId, keys: usable })).ok
  return { verdict: trusted ? "trusted" : "unconfirmed", entitlement, known: retained.status !== "absent" }
}

const listed = (catalog: PublisherCatalog, appId: string, version?: string): AppCatalogEntry | undefined =>
  catalog.entries.find(e => isSameApp(e.appId, appId) && (version === undefined || version === e.version || (e.source.kind === "agentapp" && version === e.source.version)))

/** Why a genuine entitlement does not open one listing. */
export type ListingProblem = "edition" | "no-release-date" | "update-window"

/**
 * The one place that compares a genuine entitlement with a listing, for an
 * installation, an update and the answer of the publisher alike. The edition
 * comes first: no other version would help. A repair (`fix`) lifts the end of
 * the update window and nothing else.
 */
export function listingProblem(entitlement: Entitlement, entry: AppCatalogEntry): ListingProblem | undefined {
  const { editions, fix } = entry.entitlement ?? {}
  if (editions !== undefined && !allowsEdition(entitlement, editions)) return "edition"
  if (fix === true) return undefined
  if (entry.releasedAt === undefined) return "no-release-date"
  return outsideWindow(entitlement, entry) ? "update-window" : undefined
}

/** Whether a version came out after the update window, a repair included. */
export function outsideWindow(entitlement: Entitlement, entry: AppCatalogEntry): boolean {
  return entry.releasedAt === undefined || !coversRelease(entitlement, entry.releasedAt)
}

const OTHER_EDITION = "the license is for another edition of the app than the one this catalog lists"
const OTHER_EDITION_INSTALLED =
  "the license is for another edition of the app than the installed one; the recorded license is kept. To change edition, install the package of the edition you bought with its license"

function refuse(appId: string, code: EntitlementRefusalCode, reason: string): { ok: false; refusal: AppEntitlementRefusal } {
  return { ok: false, refusal: { appId, code, reason } }
}

/**
 * Whether the version of `appId` that `catalog` lists may be installed here.
 * Reads the store, writes nothing.
 */
export async function checkAppEntitlement(
  input: { readonly appId: string; /** Default: the first version listed. */ readonly version?: string; readonly catalog: PublisherCatalog },
  store: EntitlementStore,
): Promise<EntitlementCheck> {
  const { appId, catalog } = input
  const entry = listed(catalog, appId, input.version)
  if (entry === undefined) {
    return refuse(appId, "entitlement-invalid", input.version === undefined ? "this catalog does not list the app" : "this catalog does not list this version of the app")
  }
  if (entry.entitlement === undefined) return { ok: true, entry }

  const stored = await store.readToken(appId)
  if (stored.status === "absent") {
    return refuse(appId, "entitlement-required", `this app needs an entitlement; it is sold at ${entry.entitlement.purchaseUrl}`)
  }
  if (stored.status === "unreadable") {
    return refuse(appId, "entitlement-invalid", "the recorded entitlement cannot be read; add it again")
  }
  const judged = await judge(stored.token, appId, catalog, store)
  if (judged.verdict === "refused") return refuse(appId, judged.code, judged.reason)
  if (judged.verdict === "unconfirmed") return refuse(appId, "entitlement-invalid", UNCONFIRMED)
  const { entitlement } = judged
  const credential = new EntitlementCredential(stored.token, entitlement.catalogUrl)
  const problem = listingProblem(entitlement, entry)
  if (problem === "edition") return refuse(appId, "entitlement-invalid", OTHER_EDITION)
  if (problem !== undefined) {
    const { purchaseUrl } = entry.entitlement
    const { refusal } = refuse(
      appId,
      "entitlement-version-not-covered",
      problem === "no-release-date"
        ? "the catalog gives no release date for this version, so no entitlement covers it"
        : `this version was released after the end of the entitlement's update window; an installed version keeps working, and the license is renewed at ${purchaseUrl}`,
    )
    return {
      ok: false,
      refusal: { ...refusal, ...(problem === "update-window" ? { renewal: { url: purchaseUrl, licenseId: entitlement.licenseId } } : {}) },
      held: { entry, entitlement, credential },
    }
  }
  return { ok: true, entry, entitlement, credential }
}

/**
 * Record `token` as the entitlement of `appId`, replacing the previous one.
 * Nothing is written, the publisher's keys included, unless everything passes.
 * An entitlement that does not cover the listed version is recorded all the
 * same: it is still the user's. One for another edition is refused, and the
 * previous one stays: with `installed`, against the editions the installed
 * package accepts, else against those the catalog lists.
 */
export async function acceptEntitlement(
  input: {
    readonly token: string
    readonly appId: string
    readonly catalog: PublisherCatalog
    /** The user's explicit confirmation of an earlier `confirm` answer. */
    readonly confirmed?: PublisherConfirmation
    /** The license of the installed package, when it stays in place. */
    readonly installed?: Pick<InstalledAppLicense, "editions">
  },
  store: EntitlementStore,
): Promise<EntitlementAcceptance> {
  const { token, appId, catalog, confirmed, installed } = input
  if (listed(catalog, appId) === undefined) return refuse(appId, "entitlement-invalid", "this catalog does not list the app")
  const judged = await judge(token, appId, catalog, store)
  if (judged.verdict === "refused") return refuse(appId, judged.code, judged.reason)
  const { entitlement } = judged
  if (installed !== undefined) {
    if (installed.editions !== undefined && !allowsEdition(entitlement, installed.editions)) return refuse(appId, "entitlement-invalid", OTHER_EDITION_INSTALLED)
  } else if (catalog.entries.filter(e => isSameApp(e.appId, appId)).every(e => listingProblem(entitlement, e) === "edition")) {
    return refuse(appId, "entitlement-invalid", OTHER_EDITION)
  }

  if (judged.verdict === "unconfirmed") {
    if (catalog.stale) {
      return refuse(appId, "entitlement-invalid", "the publisher's catalog cannot be reached, so its keys cannot be confirmed now")
    }
    const { catalogUrl } = entitlement
    const fingerprint = keysFingerprint(catalog.keys)
    if (confirmed?.catalogUrl !== catalogUrl || confirmed.fingerprint !== fingerprint) {
      return {
        ...refuse(appId, "entitlement-invalid", "the publisher's address and keys must be confirmed first"),
        confirm: { catalogUrl, fingerprint, why: judged.known ? "keys-changed" : "first-contact" },
      }
    }
    await store.writePublisherKeys(catalogUrl, catalog.keys)
  }
  await store.writeToken(appId, token)
  return { ok: true, entitlement }
}
