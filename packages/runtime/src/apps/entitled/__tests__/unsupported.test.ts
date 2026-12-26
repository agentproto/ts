import { existsSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { acceptEntitlement, checkAppEntitlement, keysFingerprint } from "../check.js"
import { createEntitlementStore } from "../store.js"
import { APP, CATALOG, catalogOf, mint, signer } from "./fixtures.js"

const acme = signer("acme-1")
const catalog = catalogOf([acme])
const confirmed = { catalogUrl: CATALOG, fingerprint: keysFingerprint(catalog.keys) }
const REQUIRING = { req: ["phase-of-the-moon"], "phase-of-the-moon": "full" }

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "entitled-unsupported-"))
})
afterEach(() => rm(root, { recursive: true, force: true }))

it.each([
  ["an unknown requirement", REQUIRING],
  ["a reserved one this version does not enforce", { req: ["useUntil"], useUntil: 1_900_000_000 }],
])("a genuine entitlement with %s is refused with its own code, records nothing, and says to update", async (_name, claims) => {
  const dir = join(root, "entitlements")
  const store = createEntitlementStore(dir)
  const token = mint(acme, claims)
  const refused = { ok: false, refusal: { appId: APP, code: "entitlement-unsupported", reason: expect.stringMatching(/update agentproto/) } }

  // toEqual: no confirmation is asked for either.
  expect(await acceptEntitlement({ token, appId: APP, catalog, confirmed }, store)).toEqual(refused)
  expect(existsSync(dir)).toBe(false)

  // Recorded all the same, by other means: not used.
  await store.writePublisherKeys(CATALOG, catalog.keys)
  await store.writeToken(APP, token)
  expect(await checkAppEntitlement({ appId: APP, catalog }, store)).toEqual(refused)
})

it("a requirement does not replace the entitlement already recorded", async () => {
  const store = createEntitlementStore(join(root, "entitlements"))
  const usual = mint(acme)
  await acceptEntitlement({ token: usual, appId: APP, catalog, confirmed }, store)
  const before = await readdir(root, { recursive: true })
  expect((await acceptEntitlement({ token: mint(acme, REQUIRING), appId: APP, catalog, confirmed }, store)).ok).toBe(false)
  expect(await store.readToken(APP)).toEqual({ status: "ok", token: usual })
  expect(await readdir(root, { recursive: true })).toEqual(before)
})

it("only a genuine entitlement is told to update: a forged or malformed one is invalid", async () => {
  const store = createEntitlementStore(join(root, "entitlements"))
  for (const token of [mint(signer("acme-1"), REQUIRING), mint(acme, { useUntil: 1_900_000_000 }), mint(acme, { req: [] })]) {
    expect(await acceptEntitlement({ token, appId: APP, catalog, confirmed }, store)).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
  }
})

it("a one-time purchase, with no `req`, is recorded and accepted as before", async () => {
  const store = createEntitlementStore(join(root, "entitlements"))
  const token = mint(acme)
  expect(await acceptEntitlement({ token, appId: APP, catalog, confirmed }, store)).toMatchObject({ ok: true, entitlement: { licenseId: "lic_0001" } })
  expect(await store.readToken(APP)).toEqual({ status: "ok", token })
  expect(await checkAppEntitlement({ appId: APP, catalog }, store)).toMatchObject({ ok: true, entitlement: { licenseId: "lic_0001" } })
})
