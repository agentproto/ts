import { describe, expect, it, vi } from "vitest"
import {
  RESUME_KEY,
  RESUME_TTL_MS,
  consumeResume,
  forgetDaemonPairing,
  rememberResume,
  validResumePath,
  type ResumeStorage,
} from "../lib/resume"

const A = "ae5be03faa146dd70123456789abcdef"
const B = "0123456789abcdef0123456789abcdef"
const DEEP_A = `/d/${A}/apps/@agentproto/config/ui/`
const NOW = Date.parse("2026-12-30T12:00:00.000Z")

function memoryStorage(): ResumeStorage & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: key => void store.delete(key),
  }
}

function stored(id: string, path: string, expiresAt: number): ResumeStorage {
  const storage = memoryStorage()
  storage.setItem(RESUME_KEY, JSON.stringify({ id, path, expiresAt }))
  return storage
}

describe("resume path", () => {
  it("accepts a same-scope path and consumes it once", () => {
    const storage = memoryStorage()
    expect(rememberResume(storage, A, DEEP_A, NOW)).toBe(true)
    expect(consumeResume(storage, A, NOW + 1_000)).toBe(DEEP_A)
    // Used twice: the second read finds nothing.
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
    expect(storage.store.size).toBe(0)
  })

  it("rejects a foreign daemon's record and another daemon's path", () => {
    const foreign = stored(B, `/d/${B}/apps/@agentproto/config/ui/`, NOW + 60_000)
    expect(consumeResume(foreign, A, NOW)).toBeNull()
    // Even with this daemon's path, a record tagged with another daemon's id is refused.
    const foreignId = stored(B, DEEP_A, NOW + 60_000)
    expect(consumeResume(foreignId, A, NOW)).toBeNull()
    // Reading A's slot never drops B's record.
    expect(consumeResume(foreign, B, NOW + 1_000)).toBe(`/d/${B}/apps/@agentproto/config/ui/`)
    // Even a record claiming this daemon's id must not carry another daemon's path.
    const wrongPath = stored(A, `/d/${B}/apps/@agentproto/config/ui/`, NOW + 60_000)
    expect(consumeResume(wrongPath, A, NOW)).toBeNull()
    expect(rememberResume(memoryStorage(), A, `/d/${B}/apps/@agentproto/config/ui/`, NOW)).toBe(false)
  })

  it("rejects a non-fingerprint id", () => {
    expect(validResumePath("not-a-fingerprint", "/d/not-a-fingerprint/apps/x/ui/")).toBe(false)
    expect(rememberResume(memoryStorage(), "not-a-fingerprint", "/d/not-a-fingerprint/apps/x/ui/", NOW)).toBe(false)
  })

  it("rejects absolute URLs", () => {
    const absolute = [
      `https://evil.example${DEEP_A}`,
      `https://${A}.agentproto.cloud${DEEP_A}`,
      `http://evil.example/d/${A}/apps/x/ui/`,
      `//evil.example/d/${A}/apps/x/ui/`,
    ]
    for (const path of absolute) {
      expect(validResumePath(A, path), path).toBe(false)
      expect(rememberResume(memoryStorage(), A, path, NOW), path).toBe(false)
      expect(consumeResume(stored(A, path, NOW + 60_000), A, NOW), path).toBeNull()
    }
  })

  it("rejects a double slash or backslash inside the scope", () => {
    for (const path of [`/d/${A}//evil`, `/d/${A}/apps//x`, `/d/${A}/\\evil.example`]) {
      expect(validResumePath(A, path), path).toBe(false)
      expect(rememberResume(memoryStorage(), A, path, NOW), path).toBe(false)
      expect(consumeResume(stored(A, path, NOW + 60_000), A, NOW), path).toBeNull()
    }
  })

  it("rejects raw, percent-encoded and double-encoded dot segments", () => {
    for (const path of [
      `/d/${A}/../pair`,
      `/d/${A}/%2e%2e/other`,
      `/d/${A}/%252e%252e/other`,
      `/d/${A}/apps/%2e%2e/%2e%2e/pair`,
      `/d/${A}/apps/%252e%252e/%252e%252e/pair`,
    ]) {
      expect(validResumePath(A, path), path).toBe(false)
      expect(rememberResume(memoryStorage(), A, path, NOW), path).toBe(false)
      expect(consumeResume(stored(A, path, NOW + 60_000), A, NOW), path).toBeNull()
    }
  })

  it("keeps app ids with an encoded slash", () => {
    for (const path of [`/d/${A}/apps/%40scope%2Fname/ui/`, `/d/${A}/apps/@scope%2Fname/ui/`]) {
      expect(validResumePath(A, path), path).toBe(true)
      const storage = memoryStorage()
      expect(rememberResume(storage, A, path, NOW), path).toBe(true)
      expect(consumeResume(storage, A, NOW + 1_000), path).toBe(path)
    }
  })

  it("accepts a path with an encoded percent sign", () => {
    const path = `/d/${A}/apps/100%25.txt`
    expect(validResumePath(A, path), path).toBe(true)
    const storage = memoryStorage()
    expect(rememberResume(storage, A, path, NOW)).toBe(true)
    expect(consumeResume(storage, A, NOW + 1_000)).toBe(path)
  })

  it("accepts percent-encoded spaces, braces and UTF-8 segments", () => {
    for (const path of [
      `/d/${A}/apps/my%20app/ui/`,
      `/d/${A}/apps/a%7Bb%7D/ui/`,
      `/d/${A}/apps/caf%C3%A9/ui/`,
      `/d/${A}/apps/100%25/ui/`,
    ]) {
      expect(validResumePath(A, path), path).toBe(true)
      const storage = memoryStorage()
      expect(rememberResume(storage, A, path, NOW), path).toBe(true)
      expect(consumeResume(storage, A, NOW + 1_000), path).toBe(path)
    }
  })

  it("refuses an encoded ? or # followed by dot segments", () => {
    for (const path of [
      `/d/${A}/apps/x%3F/../pair`,
      `/d/${A}/apps/x%3F/%2e%2e/%2e%2e/pair`,
      `/d/${A}/apps/x%3F/%252e%252e/%252e%252e/pair`,
      `/d/${A}/apps/x%23/../pair`,
      `/d/${A}/apps/x%23/%252e%252e/%252e%252e/pair`,
    ]) {
      expect(validResumePath(A, path), path).toBe(false)
      expect(rememberResume(memoryStorage(), A, path, NOW), path).toBe(false)
      expect(consumeResume(stored(A, path, NOW + 60_000), A, NOW), path).toBeNull()
    }
  })

  it("refuses paths over 2048 characters", () => {
    const long = `/d/${A}/apps/` + "a".repeat(2049 - `/d/${A}/apps/`.length)
    expect(long.length).toBe(2049)
    expect(validResumePath(A, long)).toBe(false)
    expect(rememberResume(memoryStorage(), A, long, NOW)).toBe(false)
    expect(consumeResume(stored(A, long, NOW + 60_000), A, NOW)).toBeNull()
  })

  it("rejects an expired record", () => {
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP_A, NOW)
    expect(consumeResume(storage, A, NOW + RESUME_TTL_MS)).toBeNull()
    // A rejected record is dropped too, never retried.
    expect(storage.store.size).toBe(0)
  })

  it("rejects an expiresAt beyond now + 10 minutes", () => {
    expect(consumeResume(stored(A, DEEP_A, NOW + RESUME_TTL_MS + 1), A, NOW)).toBeNull()
    expect(consumeResume(stored(A, DEEP_A, NOW + RESUME_TTL_MS), A, NOW)).toBe(DEEP_A)
  })

  it("never trusts a query string or fragment in the remembered path", () => {
    for (const path of [`${DEEP_A}?next=//evil`, `${DEEP_A}#frag`]) {
      expect(validResumePath(A, path), path).toBe(false)
      expect(rememberResume(memoryStorage(), A, path, NOW), path).toBe(false)
      expect(consumeResume(stored(A, path, NOW + 60_000), A, NOW), path).toBeNull()
    }
  })

  it("forgetting a daemon clears its slot but leaves another daemon's slot alone", async () => {
    const storage = memoryStorage()
    rememberResume(storage, B, `/d/${B}/apps/x/ui/`, NOW)
    const forget = vi.fn(async () => {})
    await forgetDaemonPairing(A, storage, forget)
    expect(forget).toHaveBeenCalledWith(A)
    // B's slot survived A's Forget.
    expect(consumeResume(storage, B, NOW + 1_000)).toBe(`/d/${B}/apps/x/ui/`)
    rememberResume(storage, A, DEEP_A, NOW)
    await forgetDaemonPairing(A, storage, forget)
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
  })

  it("survives missing or throwing storage and malformed records", () => {
    expect(rememberResume(undefined, A, DEEP_A, NOW)).toBe(false)
    expect(consumeResume(undefined, A, NOW)).toBeNull()
    const broken: ResumeStorage = {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => {
        throw new Error("denied")
      },
      removeItem: () => {
        throw new Error("denied")
      },
    }
    expect(rememberResume(broken, A, DEEP_A, NOW)).toBe(false)
    expect(consumeResume(broken, A, NOW)).toBeNull()
    const garbage = memoryStorage()
    garbage.setItem(RESUME_KEY, "not json")
    expect(consumeResume(garbage, A, NOW)).toBeNull()
  })
})
