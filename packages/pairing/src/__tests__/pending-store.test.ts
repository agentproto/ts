import { describe, it, expect } from "vitest"
import { importPairRootKey } from "@agentproto/secrets/pairing"
import {
  createIndexedDbPendingPairingStore,
  createMemoryPendingPairingStore,
  isPendingPairingRecord,
  type PendingPairingRecord,
} from "../pending.js"

async function record(id: string, expiresAt = "2030-01-01T00:00:00.000Z"): Promise<PendingPairingRecord> {
  return {
    id,
    credential: {
      id,
      fingerprint: id,
      name: `daemon-${id}`,
      clientName: "phone",
      daemonX25519Pub: "x",
      daemonEd25519Pub: "e",
      rendezvousUrl: "wss://rdv.example/v1",
      pairRoot: await importPairRootKey(Buffer.alloc(32, 1).toString("base64")),
      createdAt: "2026-12-02T21:31:19.000Z",
      lastSeen: "2026-12-02T21:31:19.000Z",
    },
    expiresAt,
    code: id.slice(0, 8),
    clientFingerprint: `${id}-client`,
    createdAt: "2026-12-02T21:31:19.000Z",
  }
}

describe("isPendingPairingRecord", () => {
  it("accepts a well-formed record and rejects junk", async () => {
    expect(isPendingPairingRecord(await record("a"))).toBe(true)
    expect(isPendingPairingRecord(null)).toBe(false)
    expect(isPendingPairingRecord({})).toBe(false)
    expect(isPendingPairingRecord({ id: "a", credential: {} })).toBe(false)
  })
})

describe("createMemoryPendingPairingStore", () => {
  it("get / put (upsert by id) / list / delete", async () => {
    const store = createMemoryPendingPairingStore()
    expect(await store.list()).toEqual([])
    expect(await store.get("a")).toBeUndefined()

    const a = await record("a")
    await store.put(a)
    await store.put(await record("b"))
    expect(await store.get("a")).toBe(a)
    expect((await store.list()).map(r => r.id).sort()).toEqual(["a", "b"])

    await store.put({ ...a, code: "renamed" })
    expect((await store.get("a"))?.code).toBe("renamed")
    expect(await store.list()).toHaveLength(2)

    expect(await store.delete("a")).toBe(true)
    expect(await store.delete("a")).toBe(false)
    expect((await store.list()).map(r => r.id)).toEqual(["b"])
  })

  it("keeps the pair root a non-extractable CryptoKey across a read-back", async () => {
    const store = createMemoryPendingPairingStore([await record("a")])
    const root = (await store.get("a"))!.credential.pairRoot as CryptoKey
    expect(root.extractable).toBe(false)
    await expect(globalThis.crypto.subtle.exportKey("raw", root)).rejects.toThrow()
  })
})

describe("createIndexedDbPendingPairingStore", () => {
  it("fails with a clear error where IndexedDB is unavailable", async () => {
    const store = createIndexedDbPendingPairingStore()
    await expect(store.list()).rejects.toThrow(/IndexedDB is not available/)
  })
})
