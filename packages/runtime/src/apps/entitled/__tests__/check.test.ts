import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect } from "node:util"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { acceptEntitlement, checkAppEntitlement, keysFingerprint, type PublisherCatalog, type PublisherConfirmation } from "../check.js"
import { recordFileName } from "../private-records.js"
import { createEntitlementStore, type EntitlementStore } from "../store.js"
import { APP, BUYER, CATALOG, catalogOf, mint, paidEntry, signer } from "./fixtures.js"

const acme = signer("acme-1")
const next = signer("acme-2")

describe("entitlements of an app", () => {
  let root: string
  let dir: string
  let store: EntitlementStore
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "entitled-"))
    dir = join(root, "entitlements")
    store = createEntitlementStore(dir)
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const accept = (token: string, catalog: PublisherCatalog = catalogOf([acme]), confirmed?: PublisherConfirmation) =>
    acceptEntitlement({ token, appId: APP, catalog, ...(confirmed ? { confirmed } : {}) }, store)
  const check = (catalog: PublisherCatalog = catalogOf([acme])) => checkAppEntitlement({ appId: APP, catalog }, store)

  /** Accept with the confirmation asked for. */
  async function acceptConfirmed(token: string, catalog: PublisherCatalog = catalogOf([acme])) {
    const asked = await accept(token, catalog)
    if (asked.ok || asked.confirm === undefined) throw new Error("expected a confirmation request")
    const result = await accept(token, catalog, asked.confirm)
    expect(result.ok).toBe(true)
  }

  describe("first contact with a publisher", () => {
    it("asks for a confirmation and writes nothing until it is given", async () => {
      const token = mint(acme)
      const asked = await accept(token)
      expect(asked).toMatchObject({
        ok: false,
        refusal: { appId: APP, code: "entitlement-invalid" },
        confirm: { catalogUrl: CATALOG, fingerprint: keysFingerprint([acme.key]), why: "first-contact" },
      })
      expect(existsSync(dir)).toBe(false)
      expect(await accept(token, catalogOf([acme]), (asked as { confirm: PublisherConfirmation }).confirm)).toMatchObject({ ok: true })
      expect(await check()).toMatchObject({ ok: true, entitlement: { licenseId: "lic_0001" } })
      // Known from now on: a second entitlement needs no confirmation.
      expect(await accept(mint(acme, { jti: "lic_0002" }))).toMatchObject({ ok: true })
    })

    it("a confirmation only counts for the address and the keys that were shown", async () => {
      const token = mint(acme)
      const shown = { catalogUrl: CATALOG, fingerprint: keysFingerprint([acme.key]) }
      const swapped = catalogOf([acme, signer("evil")])
      expect(await accept(token, swapped, shown)).toMatchObject({ ok: false, confirm: { why: "first-contact" } })
      expect(await accept(token, catalogOf([acme]), { ...shown, catalogUrl: "https://other.example/" })).toMatchObject({ ok: false })
      expect(existsSync(dir)).toBe(false)
    })

    it("a bad token is refused without asking to trust anyone, and leaves no trace even when confirmed", async () => {
      const confirmed = { catalogUrl: CATALOG, fingerprint: keysFingerprint([acme.key]) }
      for (const token of [mint(signer("acme-1")), mint(next), mint(acme, { app: "@acme/other" }), "junk"]) {
        const result = await accept(token, catalogOf([acme]), confirmed)
        expect(result).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
        expect(result).not.toHaveProperty("confirm")
      }
      expect(existsSync(dir)).toBe(false)
    })

    it("is never made from a stale copy, even with a confirmation", async () => {
      const result = await accept(mint(acme), catalogOf([acme], { stale: true }), { catalogUrl: CATALOG, fingerprint: keysFingerprint([acme.key]) })
      expect(result).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
      expect(result).not.toHaveProperty("confirm")
      expect(existsSync(dir)).toBe(false)
    })
  })

  describe("a publisher already known", () => {
    beforeEach(() => acceptConfirmed(mint(acme)))

    it("a new key leaves the retained one working and needs a confirmation to count", async () => {
      const both = catalogOf([acme, next])
      expect(await check(both)).toMatchObject({ ok: true })
      expect(await accept(mint(acme, { jti: "lic_2" }), both)).toMatchObject({ ok: true })
      expect(await accept(mint(next), both)).toMatchObject({ ok: false, confirm: { why: "keys-changed" } })
      await acceptConfirmed(mint(next), both)
      expect(await check(both)).toMatchObject({ ok: true, entitlement: { keyId: "acme-2" } })
    })

    it("another key under a known id counts for nothing without a confirmation", async () => {
      const impostor = signer("acme-1")
      expect(await accept(mint(impostor), catalogOf([impostor]))).toMatchObject({ ok: false, confirm: { why: "keys-changed" } })
      // Even with the token written behind the store's back.
      await store.writeToken(APP, mint(impostor))
      expect(await check(catalogOf([impostor]))).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
    })

    it("a key the publisher withdrew stops counting", async () => {
      expect(await check(catalogOf([next]))).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
    })

    it("a stale copy keeps the retained key working, and offers no new one", async () => {
      expect(await check(catalogOf([acme], { stale: true }))).toMatchObject({ ok: true })
      const result = await accept(mint(next), catalogOf([acme, next], { stale: true }))
      expect(result.ok).toBe(false)
      expect(result).not.toHaveProperty("confirm")
    })

    it("a refused replacement leaves the previous entitlement", async () => {
      expect((await accept(mint(signer("acme-1")))).ok).toBe(false)
      expect(await check()).toMatchObject({ ok: true, entitlement: { licenseId: "lic_0001" } })
    })

    it("a renewal replaces the entitlement", async () => {
      const later = catalogOf([acme], { entries: [paidEntry({ releasedAt: "2028-02-01" })] })
      expect(await check(later)).toMatchObject({ ok: false, refusal: { code: "entitlement-version-not-covered" } })
      expect(await accept(mint(acme, { updatesUntil: 1_861_919_999 }))).toMatchObject({ ok: true })
      expect(await check(later)).toMatchObject({ ok: true })
    })

    it("a version with no readable release date is not covered", async () => {
      for (const releasedAt of [undefined, "soon"]) {
        expect(await check(catalogOf([acme], { entries: [paidEntry({ releasedAt })] }))).toMatchObject({ ok: false, refusal: { code: "entitlement-version-not-covered" } })
      }
    })

    it("an entitlement of one publisher is worth nothing in another catalog, even with the same key", async () => {
      const elsewhere = catalogOf([acme], { catalogUrl: "https://mirror.example/catalog.json" })
      await store.writePublisherKeys("https://mirror.example/catalog.json", [acme.key])
      expect(await check(elsewhere)).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
      expect((await accept(mint(acme), elsewhere)).ok).toBe(false)
    })

    it("a catalog that is not https, or does not list the app, is refused", async () => {
      expect(await check(catalogOf([acme], { catalogUrl: undefined }))).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
      expect(await check(catalogOf([acme], { entries: [] }))).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
      expect(await accept(mint(acme), catalogOf([acme], { entries: [] }))).toMatchObject({ ok: false })
    })

    it("an unreadable record is a refusal, not a failure", async () => {
      await writeFile(join(dir, recordFileName(APP)), mint(acme))
      expect(await check()).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
    })

    it("shows neither the token nor the buyer", async () => {
      const token = mint(acme)
      const ok = await check()
      if (!ok.ok) throw new Error("expected a valid entitlement")
      for (const shown of [inspect(ok.credential, { showHidden: true, depth: 9 }), JSON.stringify(ok), String(ok.credential)]) expect(shown).not.toContain(token)
      const refusals = [await check(catalogOf([next])), await accept(mint(next)), await accept(`${token}x`)]
      for (const r of refusals) {
        expect(r.ok).toBe(false)
        const text = JSON.stringify(r)
        expect(text).not.toContain(BUYER)
        for (const part of token.split(".")) expect(text).not.toContain(part)
      }
    })
  })

  describe("editions and repairs", () => {
    const listing = (more: object, over: object = {}) => catalogOf([acme], { entries: [paidEntry({ entitlement: { required: true, purchaseUrl: "https://apps.acme.example/buy", ...more }, ...over })] })
    const code = async (catalog: PublisherCatalog) => check(catalog).then(r => (r.ok ? "ok" : r.refusal.code))

    it("the edition is judged before the version, and a repair only lifts the update window", async () => {
      await acceptConfirmed(mint(acme))
      const late = { releasedAt: "2028-06-01" }
      expect(await code(listing({ editions: ["personal"] }))).toBe("ok")
      expect(await code(listing({ editions: ["agency"] }))).toBe("entitlement-invalid")
      expect(await code(listing({ editions: ["agency"] }, late))).toBe("entitlement-invalid")
      expect(await code(listing({ editions: ["agency"], fix: true }, late))).toBe("entitlement-invalid")
      expect(await code(listing({}, late))).toBe("entitlement-version-not-covered")
      expect(await code(listing({ fix: true }, late))).toBe("ok")
      expect(await code(listing({ fix: true }, { releasedAt: undefined }))).toBe("ok")
    })

    it("a repair opens nothing to an entitlement that is missing, unconfirmed or has an unknown condition", async () => {
      const repair = listing({ fix: true })
      expect(await code(repair)).toBe("entitlement-required")
      await store.writeToken(APP, mint(acme))
      expect(await code(repair)).toBe("entitlement-invalid")
      await store.writePublisherKeys(CATALOG, [acme.key])
      await store.writeToken(APP, mint(acme, { req: ["useUntil"], useUntil: 1_900_000_000 }))
      expect(await code(repair)).toBe("entitlement-unsupported")
    })

    it("a replacement is compared with the installed package, else with the listing, before any question of trust", async () => {
      const agency = mint(acme, { jti: "lic_0002", edition: "agency" })
      const refused = await accept(agency, listing({ editions: ["personal"] }))
      expect(refused).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
      expect(refused).not.toHaveProperty("confirm")
      expect(existsSync(dir)).toBe(false)

      const token = mint(acme)
      await acceptConfirmed(token)
      const add = (installed: { editions?: string[] }) => acceptEntitlement({ token: agency, appId: APP, catalog: listing({ editions: ["agency"] }), installed }, store)
      expect(await add({ editions: ["personal"] })).toMatchObject({ ok: false, refusal: { reason: expect.stringMatching(/the recorded license is kept/) } })
      expect(await store.readToken(APP)).toEqual({ status: "ok", token })
      // No edition noted: the installed package accepts any.
      expect(await add({})).toMatchObject({ ok: true })
    })
  })

  it("a paid app with no entitlement says where it is sold", async () => {
    expect(await check()).toEqual({
      ok: false,
      refusal: { appId: APP, code: "entitlement-required", reason: "this app needs an entitlement; it is sold at https://apps.acme.example/buy" },
    })
  })

  it("a free app needs nothing", async () => {
    const result = await check(catalogOf([], { catalogUrl: undefined, entries: [paidEntry({ entitlement: undefined })] }))
    expect(result).toMatchObject({ ok: true })
    expect(result).not.toHaveProperty("credential")
  })
})
