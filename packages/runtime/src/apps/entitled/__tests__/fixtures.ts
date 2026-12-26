import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import type { AppCatalogEntry } from "../../catalog.js"
import { ENTITLEMENT_TOKEN_TYPE, type EntitlementKey } from "../../entitlement.js"
import type { PublisherCatalog } from "../check.js"

export const APP = "@acme/reports"
export const CATALOG = "https://apps.acme.example/catalog.json"
export const BUYER = "buyer_secret_0001"

export interface Signer {
  readonly key: EntitlementKey
  readonly privateKey: KeyObject
}

export function signer(keyId: string): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return { key: { keyId, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") }, privateKey }
}

export function mint(by: Signer, claims: Record<string, unknown> = {}): string {
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url")
  const header = { alg: "EdDSA", typ: ENTITLEMENT_TOKEN_TYPE, kid: by.key.keyId }
  const body = {
    jti: "lic_0001",
    sub: BUYER,
    iat: 1_798_761_600, // 2027-01-01
    app: APP,
    edition: "personal",
    seats: 3,
    updatesUntil: 1_830_297_599, // 2027-12-31T23:59:59Z
    catalog: CATALOG,
    ...claims,
  }
  const signed = `${b64(header)}.${b64(body)}`
  return `${signed}.${sign(null, Buffer.from(signed), by.privateKey).toString("base64url")}`
}

export function paidEntry(over: Partial<AppCatalogEntry> = {}): AppCatalogEntry {
  return {
    appId: APP,
    version: "2.0.0",
    releasedAt: "2027-06-01",
    entitlement: { required: true, purchaseUrl: "https://apps.acme.example/buy" },
    source: { kind: "agentapp", url: "https://apps.acme.example/reports.agentapp", sha256: "a".repeat(64), version: "2.0.0", archiveSha256: "a".repeat(64) },
    ...over,
  }
}

export function catalogOf(keys: readonly Signer[], over: Partial<PublisherCatalog> = {}): PublisherCatalog {
  return { catalogUrl: CATALOG, keys: keys.map(k => k.key), entries: [paidEntry()], stale: false, ...over }
}
