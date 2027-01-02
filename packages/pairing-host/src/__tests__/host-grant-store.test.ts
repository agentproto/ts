import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPairingRegistry, type PairingHostRegistry } from "../index.js"

const hooks = vi.hoisted(() => ({ afterTemporaryWrite: undefined as (() => Promise<void>) | undefined }))
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args)
      if (!String(args[0]).includes(".tmp-")) return
      const hook = hooks.afterTemporaryWrite
      hooks.afterTemporaryWrite = undefined
      await hook?.()
    },
  }
})

const wide = { v: 1, actions: ["start", "prompt", "read", "stop"], folders: ["/work"], confinement: "start-only" }
const narrow = { ...wide, actions: ["read"] }
const host = {
  clientPub: "pub", name: "controller", fingerprint: "host-1", createdAt: "2027-01-01T00:00:00.000Z",
  lastSeen: "2027-01-01T00:00:00.000Z", pairRoot: "root", rendezvousUrl: "ws://broker.invalid", scope: "host",
}
const phone = { ...host, clientPub: "pub-2", name: "phone", fingerprint: "phone-1", scope: undefined }

describe("host grants in the pairing store", () => {
  let dir: string
  let path: string
  const registries: PairingHostRegistry[] = []
  const make = (manageHostGrants?: boolean): PairingHostRegistry => {
    const registry = createPairingRegistry({
      loadIdentity: async () => { throw new Error("unused") },
      pairingsPath: path,
      dial: async () => { throw new Error("unused") },
      serve: () => { throw new Error("unused") },
      ...(manageHostGrants === undefined ? {} : { manageHostGrants }),
    })
    registries.push(registry)
    return registry
  }
  const store = (...pairings: object[]) => writeFile(path, JSON.stringify({ v: 2, pairings }))
  const stored = async (fingerprint = "host-1") =>
    JSON.parse(await readFile(path, "utf8")).pairings.find((r: { fingerprint: string }) => r.fingerprint === fingerprint)

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "host-grant-store-"))
    path = join(dir, "pairings.json")
  })
  afterEach(async () => {
    hooks.afterTemporaryWrite = undefined
    for (const registry of registries.splice(0)) await registry.shutdown()
    await rm(dir, { recursive: true, force: true })
  })

  it("does not read, mark or rewrite grants when they are not managed", async () => {
    await store({ ...host, hostGrant: wide })
    const before = await readFile(path, "utf8")
    const registry = make()
    await registry.list()
    await expect(registry.readHostGrant("host-1")).rejects.toThrow()
    expect(await readFile(path, "utf8")).toBe(before)
  })

  it("recreates a damaged store from memory when grants are not managed", async () => {
    await store(host, phone)
    const registry = make(false)
    await registry.list()
    await writeFile(path, "{")
    expect(await registry.rename("phone-1", "renamed")).toBe(true)
    expect(await stored()).toMatchObject(host)
  })

  it("keeps a grant added to the file when it is read for the first time", async () => {
    await store(host)
    const registry = make(true)
    await registry.list()
    expect(await registry.readHostGrant("host-1")).toBeUndefined()
    await store({ ...host, hostGrant: narrow })
    expect(await registry.readHostGrant("host-1")).toEqual(narrow)
    expect(await stored()).toMatchObject({ hostGrant: narrow, hostGrantManaged: true })
  })

  it("keeps a restriction made on disk over the copy in memory", async () => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    expect(await registry.readHostGrant("host-1")).toEqual(wide)
    await store({ ...host, hostGrant: narrow, hostGrantManaged: true })
    await registry.rename("host-1", "renamed")
    expect(await stored()).toMatchObject({ name: "renamed", hostGrant: narrow })
  })

  it("keeps a restriction that lands while the store is being written", async () => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    await registry.readHostGrant("host-1")
    hooks.afterTemporaryWrite = () => store({ ...host, hostGrant: narrow, hostGrantManaged: true })
    await registry.rename("host-1", "renamed")
    expect(await stored()).toMatchObject({ name: "renamed", hostGrant: narrow })
  })

  it("does not write back a host that was removed from the file", async () => {
    await store({ ...host, hostGrant: wide }, phone)
    const registry = make(true)
    await registry.readHostGrant("host-1")
    await store(phone)
    await registry.rename("phone-1", "renamed")
    expect(await stored()).toBeUndefined()
    await expect(registry.readHostGrant("host-1")).rejects.toThrow()
  })

  it("leaves a host closed when its scope is removed from the file", async () => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    await registry.readHostGrant("host-1")
    await store({ ...host, scope: undefined })
    await expect(registry.readHostGrant("host-1")).rejects.toThrow()
    await registry.rename("host-1", "renamed")
    expect(await registry.readHostGrant("host-1")).toBeNull()
  })

  it("leaves a host closed when its grant and marker are removed from the file", async () => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    await registry.readHostGrant("host-1")
    await store(host)
    expect(await registry.readHostGrant("host-1")).toBeNull()
    expect(await make(true).readHostGrant("host-1")).toBeNull()
  })

  it.each([
    ["damaged", "{"],
    ["of an unknown format", '{"v":9,"pairings":[]}'],
    ["ambiguous", JSON.stringify({ v: 2, pairings: [host, { ...host, hostGrant: narrow }] })],
  ])("refuses and never rewrites a store that is %s", async (_label, text) => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    await registry.readHostGrant("host-1")
    await writeFile(path, text)
    await expect(registry.readHostGrant("host-1")).rejects.toThrow()
    await expect(registry.rename("host-1", "renamed")).rejects.toThrow()
    expect(await readFile(path, "utf8")).toBe(text)
  })

  it("refuses and does not recreate a store that disappeared", async () => {
    await store({ ...host, hostGrant: wide })
    const registry = make(true)
    await registry.readHostGrant("host-1")
    await unlink(path)
    await expect(registry.readHostGrant("host-1")).rejects.toThrow()
    await expect(registry.rename("host-1", "renamed")).rejects.toThrow()
    await expect(readFile(path, "utf8")).rejects.toThrow()
  })

  it("keeps the grants of a store that was unreadable at start and then repaired", async () => {
    await writeFile(path, "{")
    const registry = make(true)
    await registry.list()
    await store({ ...host, hostGrant: narrow }, phone)
    await registry.mintLocalDevice({ name: "editor" })
    expect(await stored()).toMatchObject({ hostGrant: narrow, hostGrantManaged: true })
    expect(await stored("phone-1")).toBeDefined()
  })
})
