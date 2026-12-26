/**
 * EXPERIMENTAL. The paid-catalog members of an existing catalog document
 * (`agentproto catalog build --base`): the publisher's public keys, the
 * address of the latest covered version, the address that refreshes an
 * entitlement, and the showcases among `entries`.
 * They are carried as they were written, after being checked; a member that
 * cannot be read fails the build instead of being dropped without a word.
 *
 * Only PUBLIC keys are ever read: a key object has exactly a `keyId` and a
 * `publicKey` (an Ed25519 SPKI), so private material in a key object, or in
 * the `publicKey` string, is refused. The command has no option to pass a key.
 */

import {
  AppCatalogShowcaseSchema,
  normalizeCatalogUrl,
  readEntitlementKeys,
  type AppCatalogShowcase,
} from "@agentproto/runtime/app-catalog"

export interface BaseExtras {
  keys?: unknown[]
  latestCoveredUrl?: string
  entitlementRefreshUrl?: string
}

const KEY_MEMBERS: ReadonlySet<string> = new Set(["keyId", "publicKey"])

/** Check and return the `keys` and `latestCoveredUrl` of a base document. */
export function readBaseExtras(
  path: string,
  doc: { keys?: unknown; latestCoveredUrl?: unknown; entitlementRefreshUrl?: unknown },
): BaseExtras {
  const out: BaseExtras = {}
  if (doc.keys !== undefined) {
    if (!Array.isArray(doc.keys)) throw new Error(`base catalog ${path}: keys must be a list`)
    doc.keys.forEach((key, i) => {
      const extra =
        typeof key === "object" && key !== null ? Object.keys(key).filter(member => !KEY_MEMBERS.has(member)) : []
      if (extra.length > 0) {
        throw new Error(
          `base catalog ${path}: keys[${i}] has ${extra.map(m => `"${m}"`).join(", ")}; a key is only { keyId, publicKey }, and a private key is never accepted`,
        )
      }
    })
    const read = readEntitlementKeys(doc.keys)
    if (read.warnings.length > 0) {
      throw new Error(`base catalog ${path}: ${read.warnings.join("; ")}`)
    }
    out.keys = doc.keys
  }
  if (doc.latestCoveredUrl !== undefined) {
    if (typeof doc.latestCoveredUrl !== "string" || normalizeCatalogUrl(doc.latestCoveredUrl) !== doc.latestCoveredUrl) {
      throw new Error(`base catalog ${path}: latestCoveredUrl must be an https address in its normalised form`)
    }
    out.latestCoveredUrl = doc.latestCoveredUrl
  }
  if (doc.entitlementRefreshUrl !== undefined) {
    if (
      typeof doc.entitlementRefreshUrl !== "string" ||
      normalizeCatalogUrl(doc.entitlementRefreshUrl) !== doc.entitlementRefreshUrl
    ) {
      throw new Error(`base catalog ${path}: entitlementRefreshUrl must be an https address in its normalised form`)
    }
    out.entitlementRefreshUrl = doc.entitlementRefreshUrl
  }
  return out
}

/** An entry with no `source` is read as a showcase. */
export function isShowcaseShape(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && !("source" in raw)
}

/** Members of `raw` the parsed value does not have, as paths (`entitlement.extra`). */
function unknownMembers(raw: unknown, parsed: unknown, path = ""): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((item, i) => unknownMembers(item, parsed[i], `${path}[${i}]`))
  }
  if (typeof raw !== "object" || raw === null || typeof parsed !== "object" || parsed === null) return []
  const kept = parsed as Record<string, unknown>
  return Object.entries(raw).flatMap(([key, value]) =>
    key in kept ? unknownMembers(value, kept[key], path === "" ? key : `${path}.${key}`) : [path === "" ? key : `${path}.${key}`],
  )
}

function parseShowcase(raw: unknown, where: string): { data: AppCatalogShowcase } {
  const res = AppCatalogShowcaseSchema.safeParse(raw)
  if (!res.success) {
    const detail = res.error.issues.map(iss => `${iss.path.join(".")}: ${iss.message}`).join("; ")
    throw new Error(`${where} invalid (${detail})`)
  }
  return { data: res.data }
}

/** A showcase file received to publish: the value the schema read (addresses
 *  in their normalised form), and a refusal of any member the schema does not
 *  know, so nothing unchecked is published. */
export function readShowcase(raw: unknown, where: string): AppCatalogShowcase {
  const { data } = parseShowcase(raw, where)
  const unknown = unknownMembers(raw, data)
  if (unknown.length > 0) {
    throw new Error(`${where} has ${unknown.map(m => `"${m}"`).join(", ")}, which a showcase does not have`)
  }
  return data
}

/** A showcase of the base: validated, then carried as it was written. */
export function readBaseShowcase(raw: unknown, where: string): AppCatalogShowcase {
  parseShowcase(raw, where)
  return raw as AppCatalogShowcase
}
