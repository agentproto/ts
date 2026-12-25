/**
 * EXPERIMENTAL. The small, dependency-free parts of an entitlement that a
 * catalog also needs: reading the public keys a catalog announces and the
 * normalised form of an https address. Shared by `entitlement.ts` and
 * `catalog.ts` (which must not pull in the verifier's dependencies).
 */

import { createPublicKey } from "node:crypto"
import type { EntitlementKey } from "./entitlement.js"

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

/** Whether `publicKey` (base64 of an SPKI DER encoding) is an Ed25519 key. */
function isEd25519Key(publicKey: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" })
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
      warnings.push(`keys[${i}]: publicKey is not an Ed25519 public key (base64 of its SPKI DER)`)
    } else {
      keys.push({ keyId, publicKey })
    }
  }
  return { keys, warnings }
}
