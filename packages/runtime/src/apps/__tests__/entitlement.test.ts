import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { RENAMED_APPS } from "@agentproto/apps"
import { describe, expect, it } from "vitest"
import {
  coversRelease,
  ENTITLEMENT_MAX_CHARS,
  ENTITLEMENT_TOKEN_TYPE,
  verifyEntitlement,
  type EntitlementKey,
  type EntitlementRefusal,
} from "../entitlement.js"

const APP = "@acme/reports"

function keyPair(keyId: string): { key: EntitlementKey; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    key: { keyId, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    privateKey,
  }
}

const publisher = keyPair("acme-1")
const stranger = keyPair("acme-1")

const HEADER = { alg: "EdDSA", typ: ENTITLEMENT_TOKEN_TYPE, kid: "acme-1" }
const CLAIMS = {
  jti: "lic_0001",
  sub: "buyer_secret_0001",
  iat: 1_798_761_600, // 2027-01-01
  app: APP,
  edition: "personal",
  seats: 3,
  updatesUntil: 1_830_297_599, // 2027-12-31T23:59:59Z
  catalog: "https://apps.acme.example/catalog.json",
}

const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")

function mint(
  claims: unknown = CLAIMS,
  header: unknown = HEADER,
  privateKey: KeyObject = publisher.privateKey,
): string {
  const signed = `${b64(header)}.${b64(claims)}`
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`
}

const verify = (token: string, appId = APP, keys: readonly EntitlementKey[] = [publisher.key]) =>
  verifyEntitlement(token, { appId, keys })

async function refusal(token: string, appId = APP, keys?: readonly EntitlementKey[]): Promise<EntitlementRefusal> {
  const result = await verify(token, appId, keys)
  if (result.ok) throw new Error("expected a refusal")
  expect(result.message).not.toContain(token || "\0")
  expect(result.message).not.toContain(CLAIMS.sub)
  return result.reason
}

describe("verifyEntitlement", () => {
  it("returns the claims of a valid token", async () => {
    expect(await verify(mint())).toEqual({
      ok: true,
      entitlement: {
        licenseId: "lic_0001",
        appId: APP,
        edition: "personal",
        seats: 3,
        buyerId: "buyer_secret_0001",
        issuedAt: new Date("2027-01-01T00:00:00Z"),
        updatesUntil: new Date("2027-12-31T23:59:59Z"),
        catalogUrl: "https://apps.acme.example/catalog.json",
        keyId: "acme-1",
      },
    })
  })

  it("accepts a token issued by a JOSE library", async () => {
    // Produced once with `jose` 6 (SignJWT, alg EdDSA); the private key was discarded.
    const token = [
      "eyJhbGciOiJFZERTQSIsInR5cCI6ImFnZW50cHJvdG8tZW50aXRsZW1lbnQrand0Iiwia2lkIjoiYWNtZS0xIn0",
      "eyJhcHAiOiJAYWNtZS9yZXBvcnRzIiwiZWRpdGlvbiI6InBlcnNvbmFsIiwic2VhdHMiOjMsInVwZGF0ZXNVbnRpbCI6MTgzMDI5NzU5OSwiY2F0YWxvZyI6Imh0dHBzOi8vYXBwcy5hY21lLmV4YW1wbGUvY2F0YWxvZy5qc29uIiwianRpIjoibGljX2dvbGRlbiIsInN1YiI6ImJ1eWVyX2dvbGRlbiIsImlhdCI6MTc5ODc2MTYwMH0",
      "Up6bBtMP7Xj6m9qb3vxlUIaQKF-AZM8Q0o6kKJUr8NxMDwrIl13Q1ZTG1uBm6JjbjJAmZ4ICkX8E59zqqmc6DA",
    ].join(".")
    const key = { keyId: "acme-1", publicKey: "MCowBQYDK2VwAyEAvSahypziQ2/cshyvKAz47AcjeM90KXBcnA3gxhtX7lU=" }
    const result = await verify(token, APP, [key])
    expect(result.ok && result.entitlement.licenseId).toBe("lic_golden")
  })

  it("accepts the fully specified `Ed25519` algorithm name", async () => {
    expect((await verify(mint(CLAIMS, { ...HEADER, alg: "Ed25519" }))).ok).toBe(true)
  })

  it("does not expire when the update window has passed", async () => {
    expect((await verify(mint({ ...CLAIMS, iat: 1000, updatesUntil: 2000 }))).ok).toBe(true)
  })

  it("compares apps by their current id", async () => {
    const [formerId, currentId] = Object.entries(RENAMED_APPS)[0]!
    for (const [claimed, expected] of [
      [formerId, currentId],
      [currentId, formerId],
    ] as const) {
      const result = await verify(mint({ ...CLAIMS, app: claimed }), expected)
      expect(result.ok && result.entitlement.appId).toBe(currentId)
    }
  })

  it("refuses a token for another app", async () => {
    expect(await refusal(mint(), "@acme/other")).toBe("wrong-app")
  })

  it("refuses a modified token", async () => {
    const [header, , signature] = mint().split(".")
    const forged = `${header}.${b64({ ...CLAIMS, seats: 500 })}.${signature}`
    expect(await refusal(forged)).toBe("tampered")
    expect(await refusal(mint(CLAIMS, HEADER, stranger.privateKey))).toBe("tampered")
    expect(await refusal(`${header}.${b64(CLAIMS)}.`)).toBe("tampered")
  })

  it("reads nothing from the claims before the signature verifies", async () => {
    const [header, , signature] = mint().split(".")
    for (const payload of ["not json", JSON.stringify({ ...CLAIMS, app: "@acme/other" })]) {
      expect(await refusal(`${header}.${b64(payload)}.${signature}`)).toBe("tampered")
    }
  })

  it("refuses a key the caller does not list, or cannot use", async () => {
    expect(await refusal(mint(CLAIMS, { ...HEADER, kid: "acme-2" }))).toBe("unknown-key")
    expect(await refusal(mint(), APP, [])).toBe("unknown-key")
    expect(await refusal(mint(), APP, [{ keyId: "acme-1", publicKey: "bm90IGEga2V5" }])).toBe("unknown-key")
  })

  it.each([undefined, null, 42, {}])("refuses a listed key whose public key is %j", async publicKey => {
    const key: EntitlementKey = JSON.parse(JSON.stringify({ keyId: "acme-1", publicKey }))
    expect(await refusal(mint(), APP, [key])).toBe("unknown-key")
  })

  it.each([null, 42, {}])("refuses %j in place of a token", async value => {
    const token: string = JSON.parse(JSON.stringify(value))
    expect(await verify(token)).toMatchObject({ ok: false, reason: "malformed" })
  })

  it("returns the catalog address in its normal form", async () => {
    const result = await verify(mint({ ...CLAIMS, catalog: "https://Apps.ACME.example:443/a/../catalog.json" }))
    expect(result.ok && result.entitlement.catalogUrl).toBe("https://apps.acme.example/catalog.json")
  })

  it("tries every listed key carrying the id", async () => {
    expect((await verify(mint(), APP, [stranger.key, publisher.key])).ok).toBe(true)
  })

  it.each(["none", "HS256", "RS256", "ES256", "eddsa"])("refuses the algorithm %s", async alg => {
    expect(await refusal(mint(CLAIMS, { ...HEADER, alg }))).toBe("algorithm-refused")
  })

  it("refuses an unsecured JWT", async () => {
    expect(await refusal(`${b64({ alg: "none" })}.${b64(CLAIMS)}.`)).toBe("algorithm-refused")
  })

  it.each([
    ["a `crit` header", { ...HEADER, crit: ["exp"] }],
    ["an embedded key", { ...HEADER, jwk: {} }],
    ["no type", { alg: "EdDSA", kid: "acme-1" }],
    ["another type", { ...HEADER, typ: "JWT" }],
    ["no key id", { alg: "EdDSA", typ: ENTITLEMENT_TOKEN_TYPE }],
    ["a numeric key id", { ...HEADER, kid: 1 }],
    ["no algorithm", { typ: ENTITLEMENT_TOKEN_TYPE, kid: "acme-1" }],
    ["an array", []],
  ])("refuses a header with %s", async (_label, header) => {
    expect(await refusal(mint(CLAIMS, header))).toBe("malformed")
  })

  it("refuses a token that is not a compact JWS", async () => {
    const token = mint()
    const [header, payload, signature] = token.split(".")
    for (const bad of [
      "",
      "abc",
      `${header}.${payload}`,
      `${token}.extra`,
      ` ${token}`,
      `${token}\n`,
      `${token}=`,
      `${header}=.${payload}.${signature}`,
      `${header}.${payload}+.${signature}`,
    ]) {
      expect(await refusal(bad)).toBe("malformed")
    }
  })

  it("refuses a non-canonical spelling of a valid signature", async () => {
    // 64 bytes leave 4 unused bits in the last character: flip one of them.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const token = mint()
    const alias = token.slice(0, -1) + alphabet[alphabet.indexOf(token.slice(-1)) + 1]
    expect(await refusal(alias)).toBe("malformed")
  })

  it("refuses an over-long token even when its signature is good", async () => {
    const token = mint({ ...CLAIMS, padding: "x".repeat(ENTITLEMENT_MAX_CHARS) })
    expect(await refusal(token)).toBe("malformed")
  })

  it.each([
    ["no license id", { jti: undefined }],
    ["no buyer id", { sub: "" }],
    ["a numeric app", { app: 7 }],
    ["a control character in the edition", { edition: "a\nb" }],
    ["zero seats", { seats: 0 }],
    ["fractional seats", { seats: 1.5 }],
    ["seats as text", { seats: "3" }],
    ["an issue date as text", { iat: "2027-01-01" }],
    ["a fractional end date", { updatesUntil: 1_830_297_599.5 }],
    ["an end date beyond year 9999", { updatesUntil: 1e13 }],
    ["a plain http catalog", { catalog: "http://apps.acme.example/catalog.json" }],
    ["credentials in the catalog address", { catalog: "https://u:p@apps.acme.example/c.json" }],
    ["an expiry", { exp: 4_000_000_000 }],
    ["a not-before", { nbf: 1 }],
  ])("refuses signed claims with %s", async (_label, override) => {
    expect(await refusal(mint({ ...CLAIMS, ...override }))).toBe("malformed")
  })

  it("refuses signed claims that are not a JSON object", async () => {
    expect(await refusal(mint("not json"))).toBe("malformed")
    expect(await refusal(mint([CLAIMS]))).toBe("malformed")
  })
})

describe("the `req` guard", () => {
  const withClaims = (extra: Record<string, unknown>) => mint({ ...CLAIMS, ...extra })

  it("reads a frozen token exactly as before (bytes fixed in this test)", async () => {
    const frozen = {
      keyId: "acme-frozen",
      publicKey: "MCowBQYDK2VwAyEAYFjwOtbpBowaxNY93C0rY0y3ZJqjj0YM3P6JFL1zHFA=",
    }
    const token =
      "eyJhbGciOiJFZERTQSIsInR5cCI6ImFnZW50cHJvdG8tZW50aXRsZW1lbnQrand0Iiwia2lkIjoiYWNtZS1mcm96ZW4ifQ.eyJqdGkiOiJsaWNfMDAwMSIsInN1YiI6ImJ1eWVyXzAwMDEiLCJpYXQiOjE3OTg3NjE2MDAsImFwcCI6IkBhY21lL3JlcG9ydHMiLCJlZGl0aW9uIjoicGVyc29uYWwiLCJzZWF0cyI6MywidXBkYXRlc1VudGlsIjoxODMwMjk3NTk5LCJjYXRhbG9nIjoiaHR0cHM6Ly9hcHBzLmFjbWUuZXhhbXBsZS9jYXRhbG9nLmpzb24ifQ.jckqc20njZUQsNYIeHMGdeeTQTV2vyoNrH9zFPOmLM2u7nL4yl7vGFR7mLmtP__uifzOw5ocfeCkLRT8YEDwBg"
    const result = await verifyEntitlement(token, { appId: APP, keys: [frozen] })
    expect(result).toMatchObject({ ok: true, entitlement: { licenseId: "lic_0001", seats: 3, edition: "personal", keyId: "acme-frozen" } })
  })

  it.each([
    ["an empty list", { req: [] }],
    ["a name repeated", { req: ["useUntil", "useUntil"] }],
    ["a non-string name", { req: [7] }],
    ["an empty name", { req: [""] }],
    ["a string instead of a list", { req: "useUntil" }],
    ["an object", { req: { useUntil: true } }],
    ["null", { req: null }],
    ["useUntil without req", { useUntil: 1_830_297_599 }],
    ["device without req", { device: "dev_1" }],
    ["useUntil not named in req", { useUntil: 1_830_297_599, req: ["device"] }],
    ["device not named in req", { device: "dev_1", req: ["other"] }],
  ])("refuses signed claims with %s as malformed", async (_label, extra) => {
    expect(await refusal(withClaims(extra))).toBe("malformed")
  })

  it.each([
    ["a known-in-future name", { req: ["useUntil"], useUntil: 1_830_297_599 }],
    ["both names", { req: ["useUntil", "device"], useUntil: 1_830_297_599, device: "dev_1" }],
    ["a name nobody knows", { req: ["somethingNew"] }],
  ])("refuses a well formed `req` (%s) as unsupported, with the newer-agentproto message", async (_label, extra) => {
    const result = await verify(withClaims(extra))
    expect(result).toMatchObject({ ok: false, reason: "unsupported", message: "the entitlement needs a newer agentproto" })
  })

  it("verifies the signature before it says unsupported or malformed", async () => {
    const [header, , signature] = mint().split(".")
    for (const extra of [{ req: ["useUntil"], useUntil: 1 }, { req: [] }, { useUntil: 1 }]) {
      expect(await refusal(`${header}.${b64({ ...CLAIMS, ...extra })}.${signature}`)).toBe("tampered")
      expect(await refusal(withClaims(extra), APP, [stranger.key])).toBe("tampered")
    }
  })

  it("keeps refusing an expiry and a not-before", async () => {
    expect(await refusal(withClaims({ exp: 4_000_000_000, req: ["useUntil"], useUntil: 1 }))).toBe("malformed")
    expect(await refusal(withClaims({ nbf: 1 }))).toBe("malformed")
  })

  it("says wrong-app before unsupported for another app's token", async () => {
    expect(await refusal(withClaims({ req: ["somethingNew"] }), "@acme/other")).toBe("wrong-app")
  })

  it("leaves `kind` and `devices` alone: they change nothing yet", async () => {
    expect((await verify(withClaims({ kind: "subscription", devices: 3 }))).ok).toBe(true)
  })
})

describe("coversRelease", () => {
  const window = { updatesUntil: new Date("2027-12-31T23:59:59Z") }

  it.each(["2026-01-01", "2027-12-31", "2027-12-31T23:59:59Z", "2027-12-31T23:59:59.000Z"])(
    "covers %s",
    date => {
      expect(coversRelease(window, date)).toBe(true)
    },
  )

  it.each(["2028-01-01", "2027-12-31T23:59:59.001Z", "2028-06-01T00:00:00Z"])("does not cover %s", date => {
    expect(coversRelease(window, date)).toBe(false)
  })

  it.each(["", "2027", "2027-1-5", "2027-02-30", "2027-13-01", "2027-01-01T24:00:00Z", "2027-01-01T10:00:00", "2027-01-01T10:00:00+02:00", "January 1, 2027"])(
    "does not cover the loosely written date %j",
    date => {
      expect(coversRelease(window, date)).toBe(false)
    },
  )
})
