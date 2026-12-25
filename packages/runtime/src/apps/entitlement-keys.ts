/**
 * EXPERIMENTAL. The small, dependency-free parts of an entitlement that a
 * catalog also needs: reading the public keys a catalog announces and the
 * normalised form of an https address. Shared by `entitlement.ts` and
 * `catalog.ts` (which must not pull in the verifier's dependencies).
 */

import { createPublicKey } from "node:crypto"

export interface EntitlementKey {
  /** Matched against the token's `kid` header. */
  readonly keyId: string
  /** Ed25519 public key, base64 of its SPKI DER encoding. */
  readonly publicKey: string
}


export function text(value: unknown, max = 256): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}]/u.test(value)
    ? value
    : undefined
}

export function httpsUrl(value: unknown): string | undefined {
  const raw = text(value, 2048)
  if (raw === undefined || !raw.startsWith("https://") || /[\s\\]/.test(raw)) return undefined
  try {
    const url = new URL(raw)
    // The normalised form, so that what gets displayed is what gets contacted.
    return url.username === "" && url.password === "" ? url.href : undefined
  } catch {
    return undefined
  }
}

const RELEASE_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/

/** A release date as `YYYY-MM-DD` (midnight UTC) or `YYYY-MM-DDTHH:MM:SS[.sss]Z`,
 *  `undefined` for anything else, impossible calendar dates included. */
export function parseReleaseDate(value: string): number | undefined {
  const match = RELEASE_DATE.exec(value)
  if (!match) return undefined
  const [, time, millis] = match
  const iso = time === undefined ? `${value}T00:00:00.000Z` : millis === undefined ? value.replace("Z", ".000Z") : value
  const ms = Date.parse(iso)
  // Date.parse rolls 02-30 over into March: the round trip refuses it.
  return Number.isNaN(ms) || new Date(ms).toISOString() !== iso ? undefined : ms
}

/** Whether `publicKey` (base64 of an SPKI DER encoding) is an Ed25519 key. */
function isEd25519Key(publicKey: string): boolean {
  try {
    const der = Buffer.from(publicKey, "base64")
    // Canonical spelling only: one key, one string (no whitespace, no stray bits).
    if (der.toString("base64") !== publicKey) return false
    const key = createPublicKey({ key: der, format: "der", type: "spki" })
    return key.asymmetricKeyType === "ed25519"
  } catch {
    return false
  }
}

/**
 * Read the public keys a catalog announces. A key that is not an object with a
 * usable `keyId` and an Ed25519 public key is dropped and named in `warnings`;
 * the others are kept. Never throws.
 */
export function readEntitlementKeys(raw: unknown): { keys: EntitlementKey[]; warnings: string[] } {
  const keys: EntitlementKey[] = []
  const warnings: string[] = []
  if (raw === undefined) return { keys, warnings }
  if (!Array.isArray(raw)) return { keys, warnings: ["keys: expected a list"] }
  for (const [i, item] of raw.entries()) {
    const rec = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {}
    const keyId = text(rec.keyId)
    const publicKey = typeof rec.publicKey === "string" ? rec.publicKey : undefined
    if (keyId === undefined || publicKey === undefined) {
      warnings.push(`keys[${i}]: needs a keyId and a publicKey`)
    } else if (!isEd25519Key(publicKey)) {
      warnings.push(`keys[${i}]: publicKey is not an Ed25519 public key (canonical base64 of its SPKI DER)`)
    } else {
      keys.push({ keyId, publicKey })
    }
  }
  return { keys: dropAmbiguous(keys, warnings), warnings }
}

/** One key per `keyId`: a repeated identical key is kept once; a `keyId`
 *  announced with different keys is dropped entirely (`verifyEntitlement`
 *  accepts a signature from ANY key of that id, so which one counts must not
 *  depend on order). */
function dropAmbiguous(keys: EntitlementKey[], warnings: string[]): EntitlementKey[] {
  const byId = new Map<string, Set<string>>()
  for (const k of keys) {
    const set = byId.get(k.keyId) ?? new Set<string>()
    set.add(k.publicKey)
    byId.set(k.keyId, set)
  }
  const out: EntitlementKey[] = []
  const done = new Set<string>()
  for (const k of keys) {
    if (done.has(k.keyId)) continue
    done.add(k.keyId)
    const distinct = byId.get(k.keyId)!
    if (distinct.size === 1) out.push(k)
    else warnings.push(`keys: keyId "${k.keyId}" is announced with ${distinct.size} different keys`)
  }
  return out
}
