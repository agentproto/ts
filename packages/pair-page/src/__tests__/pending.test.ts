import { describe, it, expect } from "vitest"
import {
  createMemoryPendingPairingStore,
  type PendingPairingRecord,
} from "@agentproto/pairing"
import type { PageMode } from "../lib/host"
import { selectResumablePending } from "../lib/pending"

const DAEMON = "ae5be03faa146dd70123456789abcdef"
const OTHER = "fedcba9876543210fedcba9876543210"
const NOW = Date.parse("2026-12-02T21:40:00.000Z")

function record(
  fingerprint: string,
  opts: { expiresAt?: string; createdAt?: string } = {},
): PendingPairingRecord {
  return {
    id: fingerprint,
    credential: {
      id: fingerprint,
      fingerprint,
      name: `daemon-${fingerprint.slice(0, 4)}`,
      clientName: "phone",
      daemonX25519Pub: "x",
      daemonEd25519Pub: "e",
      rendezvousUrl: "wss://rdv.example/v1",
      pairRoot: "cm9vdA==",
      createdAt: opts.createdAt ?? "2026-12-02T21:31:19.000Z",
      lastSeen: opts.createdAt ?? "2026-12-02T21:31:19.000Z",
    },
    expiresAt: opts.expiresAt ?? "2026-12-02T21:41:06.000Z",
    code: fingerprint.slice(0, 8),
    clientFingerprint: `${fingerprint}-client`,
    createdAt: opts.createdAt ?? "2026-12-02T21:31:19.000Z",
  }
}

const daemonMode: PageMode = { kind: "daemon", fingerprint: DAEMON }
const previewMode: PageMode = { kind: "preview" }

describe("selectResumablePending", () => {
  it("resumes this origin's unexpired pending pairing (the reload case)", () => {
    const r = record(DAEMON)
    const { resume, expired } = selectResumablePending([r], daemonMode, NOW)
    expect(resume).toBe(r)
    expect(expired).toEqual([])
  })

  it("never resumes another daemon's pending on a daemon origin (§5.8)", () => {
    const foreign = record(OTHER, { expiresAt: "2030-01-01T00:00:00.000Z" })
    const { resume } = selectResumablePending([foreign], daemonMode, NOW)
    expect(resume).toBeUndefined()
    // It is fresh, so it is not reported for deletion either: this origin
    // simply must not touch it.
    expect(selectResumablePending([foreign], daemonMode, NOW).expired).toEqual([])
  })

  it("reports an expired pending as stale and never resumes it", () => {
    const stale = record(DAEMON, { expiresAt: "2026-12-02T21:35:00.000Z" })
    const { resume, expired } = selectResumablePending([stale], daemonMode, NOW)
    expect(resume).toBeUndefined()
    expect(expired).toEqual([stale])
  })

  it("picks the newest eligible record", () => {
    const older = record(DAEMON, { createdAt: "2026-12-02T21:31:00.000Z" })
    const newer = record(DAEMON, { createdAt: "2026-12-02T21:36:00.000Z" })
    const { resume } = selectResumablePending([older, newer], daemonMode, NOW)
    expect(resume).toBe(newer)
  })

  it("on a preview host, resumes any daemon's newest eligible record", () => {
    const a = record(DAEMON, { createdAt: "2026-12-02T21:31:00.000Z" })
    const b = record(OTHER, { createdAt: "2026-12-02T21:36:00.000Z" })
    const { resume } = selectResumablePending([a, b], previewMode, NOW)
    expect(resume).toBe(b)
  })
})

describe("resume store lifecycle", () => {
  it("a reload that finds a persisted pending resumes it; after promotion it is gone", async () => {
    const store = createMemoryPendingPairingStore()
    const r = record(DAEMON)
    await store.put(r)

    // First load (or a reload): the record is found and resumed.
    expect(selectResumablePending(await store.list(), daemonMode, NOW).resume).toBe(r)

    // The confirmation completes and the page promotes it to a credential,
    // deleting the pending record.
    expect(await store.delete(r.id)).toBe(true)

    // A later reload no longer resumes anything (and shows the paired daemon).
    expect(selectResumablePending(await store.list(), daemonMode, NOW).resume).toBeUndefined()
  })

  it("two browser profiles are isolated: a pending in one is invisible to the other", async () => {
    const profileA = createMemoryPendingPairingStore()
    const profileB = createMemoryPendingPairingStore()
    const r = record(DAEMON)
    await profileA.put(r)

    expect(selectResumablePending(await profileA.list(), daemonMode, NOW).resume).toBe(r)
    expect(selectResumablePending(await profileB.list(), daemonMode, NOW).resume).toBeUndefined()
  })

  it("a decline/refusal leaves the record only until it expires, then it is dropped", async () => {
    const store = createMemoryPendingPairingStore()
    const r = record(DAEMON, { expiresAt: "2026-12-02T21:41:06.000Z" })
    await store.put(r)

    // Declined on the daemon but not yet expired: still resumed (the page
    // cannot tell; it keeps waiting), so no credential is ever written.
    expect(selectResumablePending(await store.list(), daemonMode, NOW).resume).toBe(r)

    // Past the offer TTL the daemon has dropped it; the selector reports it.
    const later = Date.parse("2026-12-02T21:42:00.000Z")
    const { resume, expired } = selectResumablePending(await store.list(), daemonMode, later)
    expect(resume).toBeUndefined()
    expect(expired).toEqual([r])
  })
})
