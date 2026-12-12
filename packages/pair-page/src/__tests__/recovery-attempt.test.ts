import { describe, expect, it } from "vitest"
import { createMemoryCredentialStore, type PairCredential } from "@agentproto/pairing"
import { shouldAttemptRecovery } from "../lib/pair"

const FP = "ae5be03faa146dd70123456789abcdef"

const cred: PairCredential = {
  id: FP,
  fingerprint: FP,
  name: "daemon",
  clientName: "phone",
  daemonX25519Pub: "x",
  daemonEd25519Pub: "e",
  rendezvousUrl: "wss://rdv.example/v1",
  pairRoot: "cm9vdA==",
  createdAt: "2026-12-02T21:31:19.000Z",
  lastSeen: "2026-12-02T21:31:19.000Z",
}

/**
 * Repro of the "This phone isn't paired with that daemon" report, at the
 * decision level: two browser profiles are separate credential stores, and a
 * profile that still holds its recovery secret must not be declared unpaired.
 */
describe("pairing after approval — two profiles, then a reopen", () => {
  it("profile A pairs and reopens; profile B (never paired) stays unpaired", async () => {
    const profileA = createMemoryCredentialStore([cred])
    const profileB = createMemoryCredentialStore()

    // Reopen in A: the credential is read back, so it is a real pairing.
    expect(await profileA.get(FP)).toEqual(cred)
    expect(shouldAttemptRecovery((await profileA.get(FP)) !== undefined, false)).toBe(true)

    // Profile B has neither a credential nor a recovery record.
    expect(await profileB.get(FP)).toBeUndefined()
    expect(shouldAttemptRecovery(false, false)).toBe(false)
  })

  it("a profile that lost its credential but kept the recovery secret still attempts a reattach", () => {
    // Chrome evicted IndexedDB but the __Secure- cookie survived.
    expect(shouldAttemptRecovery(false, true)).toBe(true)
  })
})
