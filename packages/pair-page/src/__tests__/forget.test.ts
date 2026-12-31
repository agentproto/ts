import { describe, expect, it, vi } from "vitest"
import { createMemoryCredentialStore, type PairCredential, type RecoveryRecord, type RecoveryStore } from "@agentproto/pairing"
import { forgetStoredPairing } from "../lib/forget"

const A = "ae5be03faa146dd70123456789abcdef"
const B = "0123456789abcdef0123456789abcdef"

function cred(fp: string): PairCredential {
  return {
    id: fp,
    fingerprint: fp,
    name: `daemon ${fp}`,
    clientName: "test",
    daemonX25519Pub: "x",
    daemonEd25519Pub: "e",
    rendezvousUrl: "wss://rdv.example/v1",
    pairRoot: "cm9vdA==",
    createdAt: "2026-09-27T00:00:00.000Z",
    lastSeen: "2026-09-27T00:00:00.000Z",
  }
}

function recovery(fp: string): RecoveryRecord {
  return {
    v: 1,
    fingerprint: fp,
    name: `daemon ${fp}`,
    clientName: "test",
    daemonX25519Pub: "x",
    daemonEd25519Pub: "e",
    rendezvousUrl: "wss://rdv.example/v1",
    secret: "s".repeat(43),
  }
}

describe("forgetStoredPairing", () => {
  it("removes only the chosen daemon's credential, recovery record and worker", async () => {
    const store = createMemoryCredentialStore([cred(A), cred(B)])
    const records = new Map([
      [A, recovery(A)],
      [B, recovery(B)],
    ])
    const recoveryStore: RecoveryStore = {
      async get(fp) {
        return records.get(fp)
      },
      async put(record) {
        records.set(record.fingerprint, record)
      },
      async delete(fp) {
        records.delete(fp)
      },
    }
    const unregister = vi.fn(async (_id: string) => {})

    await forgetStoredPairing(A, { store, recovery: recoveryStore, unregister })

    expect(await store.get(A)).toBeUndefined()
    expect(records.has(A)).toBe(false)
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(unregister).toHaveBeenCalledWith(A)
    expect((await store.get(B))?.id).toBe(B)
    expect(records.has(B)).toBe(true)
  })
})
