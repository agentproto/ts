import { describe, expect, it } from "vitest"
import { createMemoryCredentialStore, type CredentialStore, type PairCredential } from "@agentproto/pairing"
import { CredentialNotKeptError, describePersistence, ensurePersistence, putVerified, requestPersistence } from "../lib/storage"

const FP = "ae5be03faa146dd70123456789abcdef"
const cred: PairCredential = {
  id: FP,
  fingerprint: FP,
  name: "daemon",
  clientName: "test",
  daemonX25519Pub: "x",
  daemonEd25519Pub: "e",
  rendezvousUrl: "wss://rdv.example/v1",
  pairRoot: "cm9vdA==",
  createdAt: "2026-11-29T00:00:00.000Z",
  lastSeen: "2026-11-29T00:00:00.000Z",
}

describe("putVerified", () => {
  it("resolves when the credential reads back", async () => {
    const store = createMemoryCredentialStore()
    await putVerified(store, cred)
    expect(await store.get(FP)).toEqual(cred)
  })

  it("rejects when the store accepts the write but loses it", async () => {
    const lossy: CredentialStore = { ...createMemoryCredentialStore(), put: async () => {} }
    await expect(putVerified(lossy, cred)).rejects.toBeInstanceOf(CredentialNotKeptError)
  })

  it("rejects when the read-back throws", async () => {
    const broken: CredentialStore = {
      ...createMemoryCredentialStore(),
      put: async () => {},
      get: async () => {
        throw new Error("boom")
      },
    }
    await expect(putVerified(broken, cred)).rejects.toThrow(/could not read it back \(boom\)/)
  })
})

describe("persistence", () => {
  it("reports the grant, a refusal, and unavailability", async () => {
    expect(await requestPersistence({ persist: async () => true })).toBe(true)
    expect(await requestPersistence({ persist: async () => false })).toBe(false)
    expect(await requestPersistence({ persist: async () => Promise.reject(new Error("x")) })).toBeNull()
    expect(await requestPersistence(undefined)).toBeNull()
  })

  it("describes persisted() for the not-paired screen", async () => {
    expect(await describePersistence({ persisted: async () => false })).toBe("storage persisted: no")
    expect(await describePersistence({ persisted: async () => true })).toBe("storage persisted: yes")
    expect(await describePersistence({})).toBe("storage persistence: unsupported")
  })
})

describe("ensurePersistence", () => {
  it("reports an already persistent origin without asking again", async () => {
    let asked = 0
    const state = await ensurePersistence({
      persisted: async () => true,
      persist: async () => {
        asked++
        return true
      },
    })
    expect(state).toBe("persistent")
    expect(asked).toBe(0)
  })

  it("asks again when not persistent, and reports a grant", async () => {
    expect(await ensurePersistence({ persisted: async () => false, persist: async () => true })).toBe("persistent")
  })

  it("reports best-effort when the browser refuses", async () => {
    expect(await ensurePersistence({ persisted: async () => false, persist: async () => false })).toBe("best-effort")
  })

  it("reports unknown when the browser has no storage manager", async () => {
    expect(await ensurePersistence(undefined)).toBe("unknown")
    expect(await ensurePersistence({})).toBe("unknown")
  })
})
