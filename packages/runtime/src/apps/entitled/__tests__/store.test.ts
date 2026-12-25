import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { recordFileName } from "../private-records.js"
import { createEntitlementStore, defaultEntitlementsDir } from "../store.js"
import { signer } from "./fixtures.js"

const posix = process.platform !== "win32"

describe("entitlement store", () => {
  let root: string
  let dir: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "entitlements-"))
    dir = join(root, "entitlements")
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it("lives under the agentproto home", () => {
    expect(defaultEntitlementsDir()).toBe(join(process.env.HOME!, ".agentproto", "entitlements"))
  })

  it("writes, replaces and removes one record per app", async () => {
    const store = createEntitlementStore(dir)
    expect(await store.readToken("@acme/a")).toEqual({ status: "absent" })
    await store.writeToken("@acme/a", "one")
    await store.writeToken("@acme/b", "other")
    await store.writeToken("@acme/a", "two")
    expect(await store.readToken("@acme/a")).toEqual({ status: "ok", token: "two" })
    expect(await store.readToken("@acme/b")).toEqual({ status: "ok", token: "other" })
    expect(await store.removeToken("@acme/a")).toBe(true)
    expect(await store.removeToken("@acme/a")).toBe(false)
    expect(await store.readToken("@acme/a")).toEqual({ status: "absent" })
    // No temporary file is left behind.
    expect(await readdir(dir)).toEqual([recordFileName("@acme/b")])
  })

  it.runIf(posix)("is readable by the user only, even in a folder that was open", async () => {
    await mkdir(dir, { mode: 0o755 })
    const store = createEntitlementStore(dir)
    await store.writeToken("@acme/a", "one")
    await store.writePublisherKeys("https://apps.acme.example/", [signer("k").key])
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(join(dir, "publishers"))).mode & 0o777).toBe(0o700)
    expect((await stat(join(dir, recordFileName("@acme/a")))).mode & 0o777).toBe(0o600)
  })

  it.each(["../../escape", "..", ".", "/etc/passwd", "a\\..\\b", "a\0b", "x".repeat(5000), "CON"])(
    "keeps the record of %j inside the folder",
    async id => {
      const store = createEntitlementStore(dir)
      await store.writeToken(id, "t")
      expect(await store.readToken(id)).toEqual({ status: "ok", token: "t" })
      expect(await readdir(root)).toEqual(["entitlements"])
      const [name, ...others] = await readdir(dir)
      expect(others).toEqual([])
      expect(name).toMatch(/^[0-9a-f]{64}\.json$/)
    },
  )

  it("does not mix ids that differ by case only", async () => {
    const store = createEntitlementStore(dir)
    await store.writeToken("@acme/a", "lower")
    await store.writeToken("@acme/A", "upper")
    expect(await store.readToken("@acme/a")).toEqual({ status: "ok", token: "lower" })
  })

  it("a record of a renamed app is found under its current id", async () => {
    const store = createEntitlementStore(dir)
    const { RENAMED_APPS } = await import("@agentproto/apps")
    const [old, current] = Object.entries(RENAMED_APPS)[0]!
    await store.writeToken(old, "t")
    expect(await store.readToken(current)).toEqual({ status: "ok", token: "t" })
  })

  it("a damaged record, or the record of another app, is unreadable and never quoted", async () => {
    const store = createEntitlementStore(dir)
    await store.writeToken("@acme/a", "secret-token")
    const file = join(dir, recordFileName("@acme/a"))
    const good = await readFile(file, "utf8")
    for (const bad of ["secret-token", good.slice(0, -4), "null", "[]", good.replace("@acme/a", "@acme/b"), JSON.stringify({ id: "@acme/a" }), "x".repeat(300_000)]) {
      await writeFile(file, bad)
      expect(await store.readToken("@acme/a")).toEqual({ status: "unreadable" })
    }
  })

  it.runIf(posix)("does not follow a link", async () => {
    const store = createEntitlementStore(dir)
    await store.writeToken("@acme/a", "t")
    const file = join(dir, recordFileName("@acme/a"))
    const elsewhere = join(root, "elsewhere.json")
    await writeFile(elsewhere, await readFile(file))
    await rm(file)
    await symlink(elsewhere, file)
    expect(await store.readToken("@acme/a")).toEqual({ status: "unreadable" })
  })

  it("retains the keys of each publisher apart, and refuses damaged ones", async () => {
    const store = createEntitlementStore(dir)
    const [a, b] = [signer("k1").key, signer("k1").key]
    await store.writePublisherKeys("https://a.example/", [a])
    await store.writePublisherKeys("https://b.example/", [b])
    expect(await store.readPublisherKeys("https://a.example/")).toEqual({ status: "ok", keys: [a] })
    expect(await store.readPublisherKeys("https://c.example/")).toEqual({ status: "absent" })
    await writeFile(join(dir, "publishers", recordFileName("https://a.example/")), JSON.stringify({ id: "https://a.example/", keys: [{ ...a, publicKey: "AAAA" }] }))
    expect(await store.readPublisherKeys("https://a.example/")).toEqual({ status: "unreadable" })
  })
})
