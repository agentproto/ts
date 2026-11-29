import { afterEach, describe, expect, it, vi } from "vitest"
import { readPersisted } from "../channel.js"
import { combineRecoveryStores, createMemoryRecoveryStore, generateRecoverySecret } from "../recovery.js"

afterEach(() => vi.unstubAllGlobals())

describe("readPersisted", () => {
  it("maps navigator.storage.persisted() to yes / no", async () => {
    vi.stubGlobal("navigator", { storage: { persisted: async () => true } })
    expect(await readPersisted()).toBe("yes")
    vi.stubGlobal("navigator", { storage: { persisted: async () => false } })
    expect(await readPersisted()).toBe("no")
  })
  it("is unknown (undefined) when the API is missing or throws", async () => {
    vi.stubGlobal("navigator", {})
    expect(await readPersisted()).toBeUndefined()
    vi.stubGlobal("navigator", { storage: { persisted: async () => Promise.reject(new Error("x")) } })
    expect(await readPersisted()).toBeUndefined()
  })
})

describe("recovery stores", () => {
  const rec = {
    v: 1 as const,
    fingerprint: "a".repeat(32),
    name: "d",
    clientName: "c",
    daemonX25519Pub: "x",
    daemonEd25519Pub: "e",
    rendezvousUrl: "wss://r",
    secret: "s",
  }
  it("writes to every store and reads from whichever still has it", async () => {
    const a = createMemoryRecoveryStore()
    const b = createMemoryRecoveryStore()
    const both = combineRecoveryStores(a, b)
    await both.put(rec)
    await a.delete(rec.fingerprint) // the cookie got evicted, say
    expect(await both.get(rec.fingerprint)).toEqual(rec)
    await both.delete(rec.fingerprint)
    expect(await both.get(rec.fingerprint)).toBeUndefined()
  })
  it("tolerates a store that throws, and generates distinct 256-bit secrets", async () => {
    const broken = { get: async () => Promise.reject(new Error("x")), put: async () => Promise.reject(new Error("x")), delete: async () => Promise.reject(new Error("x")) }
    const ok = createMemoryRecoveryStore()
    const both = combineRecoveryStores(broken, ok)
    await both.put(rec)
    expect(await both.get(rec.fingerprint)).toEqual(rec)
    const s1 = generateRecoverySecret()
    expect(s1).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(generateRecoverySecret()).not.toBe(s1)
  })
})
