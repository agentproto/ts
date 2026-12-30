import { describe, expect, it, vi } from "vitest"
import { controlCenterUrl, statusPath } from "../lib/pair"
import { RESUME_KEY, consumeResume, rememberResume, type ResumeStorage } from "../lib/resume"
import { notPairedCopy } from "../lib/status-text"
import {
  chooseOpenTarget,
  pairingCompletePath,
  pairingFailed,
  planStatusTargets,
  rememberMissingTarget,
  resolveNext,
} from "../lib/status-target"

const A = "ae5be03faa146dd70123456789abcdef"
const DEEP = `/d/${A}/apps/%40scope%2Fname/ui/`
const ORIGIN = `https://${A}.agentproto.cloud`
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

describe("planStatusTargets", () => {
  it("remembers the validated next target on the worker-redirect not_paired path", () => {
    const search = `?state=not_paired&next=${encodeURIComponent(DEEP)}`
    const plan = planStatusTargets(A, { pathname: `/d/${A}`, search, deep: false, origin: ORIGIN })
    expect(plan.next).toBe(DEEP)
    expect(plan.requestedDeep).toBe(true)
    expect(plan.resumePath).toBe(DEEP)
    expect(notPairedCopy("fr", "phone", plan.requestedDeep).once).toBe(
      "C'est à faire une seule fois. L'app s'ouvrira ensuite toute seule.",
    )
    expect(notPairedCopy("en", "computer", plan.requestedDeep).once).toContain("The app will open on its own afterwards.")
  })

  it("does not treat a bare not_paired redirect as a deep target", () => {
    const plan = planStatusTargets(A, {
      pathname: `/d/${A}`,
      search: "?state=not_paired",
      deep: false,
      origin: ORIGIN,
    })
    expect(plan.next).toBe(controlCenterUrl(A))
    expect(plan.requestedDeep).toBe(false)
    expect(plan.resumePath).toBeNull()
    expect(notPairedCopy("fr", "phone", plan.requestedDeep).once).toBe("C'est à faire une seule fois.")
  })

  it("keeps the direct deep path and strips its query from the remembered path", () => {
    const plan = planStatusTargets(A, {
      pathname: DEEP,
      search: "?foo=bar",
      deep: true,
      origin: ORIGIN,
    })
    expect(plan.next).toBe(`${DEEP}?foo=bar`)
    expect(plan.requestedDeep).toBe(true)
    expect(plan.resumePath).toBe(DEEP)
  })

  it("keeps the requested app's query/session when the page's own target wins over a stored path", () => {
    const withSession = `${DEEP}?session=s1`
    const search = `?state=not_paired&next=${encodeURIComponent(withSession)}`
    const plan = planStatusTargets(A, { pathname: `/d/${A}`, search, deep: false, origin: ORIGIN })
    expect(plan.next).toBe(withSession)
    expect(plan.requestedDeep).toBe(true)
    const storage = memoryStorage()
    rememberResume(storage, A, `/d/${A}/apps/other/ui/`, NOW)
    const target = chooseOpenTarget(A, plan, plan.next, storage, NOW + 1_000)
    expect(target).toBe(withSession)
    // The slot is cleared even though the stored path did not win.
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
  })

  it("uses the stored path only when no app was requested, and clears it", () => {
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP, NOW)
    const plan = { requestedDeep: false, explicitTarget: false }
    expect(chooseOpenTarget(A, plan, controlCenterUrl(A), storage, NOW + 1_000)).toBe(DEEP)
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
  })

  it("opens the Control Center and clears the remembered app when next is explicitly the Control Center", () => {
    const center = controlCenterUrl(A)
    const plan = planStatusTargets(A, {
      pathname: `/d/${A}`,
      search: `?state=not_paired&next=${encodeURIComponent(center)}`,
      deep: false,
      origin: ORIGIN,
    })
    expect(plan.next).toBe(center)
    expect(plan.requestedDeep).toBe(false)
    expect(plan.explicitTarget).toBe(true)
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP, NOW)
    expect(chooseOpenTarget(A, plan, plan.next, storage, NOW + 1_000)).toBe(center)
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
  })

  it("remembers the requested target only once the missing credential is confirmed", () => {
    const plan = planStatusTargets(A, {
      pathname: `/d/${A}`,
      search: `?state=not_paired&next=${encodeURIComponent(DEEP)}`,
      deep: false,
      origin: ORIGIN,
    })
    const hintedOnly = memoryStorage()
    expect(rememberMissingTarget(A, plan, false, hintedOnly, NOW)).toBe(false)
    expect(hintedOnly.store.size).toBe(0)
    const confirmed = memoryStorage()
    expect(rememberMissingTarget(A, plan, true, confirmed, NOW)).toBe(true)
    expect(consumeResume(confirmed, A, NOW + 1_000)).toBe(DEEP)
  })

  it("clears the remembered app when the missing-credential target is explicitly the Control Center", () => {
    const center = controlCenterUrl(A)
    const plan = planStatusTargets(A, {
      pathname: `/d/${A}`,
      search: `?state=not_paired&next=${encodeURIComponent(center)}`,
      deep: false,
      origin: ORIGIN,
    })
    expect(plan.explicitTarget).toBe(true)
    expect(plan.requestedDeep).toBe(false)
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP, NOW)
    expect(rememberMissingTarget(A, plan, true, storage, NOW)).toBe(false)
    expect(consumeResume(storage, A, NOW + 1_000)).toBeNull()
  })

  it("goes through the status page after pairing so the storage warning still shows", () => {
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP, NOW)
    expect(pairingCompletePath(A, storage, NOW)).toBe(statusPath(A))
    // The slot stays for the status page to consume after the warning.
    expect(consumeResume(storage, A, NOW + 1_000)).toBe(DEEP)
  })

  it("clears the slot when a pairing is declined or fails, without touching another daemon's slot", () => {
    const B = "0123456789abcdef0123456789abcdef"
    const storage = memoryStorage()
    rememberResume(storage, A, DEEP, NOW)
    pairingFailed(storage, B)
    expect(consumeResume(storage, A, NOW + 1_000)).toBe(DEEP)
    rememberResume(storage, A, DEEP, NOW)
    pairingFailed(storage, A)
    expect(consumeResume(storage, A, NOW + 2_000)).toBeNull()
  })

  it("refuses dot segments in next and in the direct deep path", () => {
    for (const bad of [
      `/d/${A}/../pair`,
      `/d/${A}/%2e%2e/other`,
      `/d/${A}/%252e%252e/other`,
      `/d/${A}/apps/%2e%2e/%2e%2e/pair`,
      `/d/${A}/apps/%252e%252e/%252e%252e/pair`,
    ]) {
      const redirect = planStatusTargets(A, {
        pathname: `/d/${A}`,
        search: `?state=not_paired&next=${encodeURIComponent(bad)}`,
        deep: false,
        origin: ORIGIN,
      })
      expect(redirect.next, bad).toBe(controlCenterUrl(A))
      expect(redirect.requestedDeep, bad).toBe(false)
      expect(redirect.resumePath, bad).toBeNull()
      const direct = planStatusTargets(A, { pathname: bad, search: "", deep: true, origin: ORIGIN })
      expect(direct.next, bad).toBe(controlCenterUrl(A))
      expect(direct.requestedDeep, bad).toBe(false)
      expect(direct.resumePath, bad).toBeNull()
    }
  })

  it("accepts a long same-scope path for a paired browser (the 2048 cap is resume-only)", () => {
    const long = `/d/${A}/apps/` + "a".repeat(2049 - `/d/${A}/apps/`.length)
    expect(resolveNext(A, long, null, ORIGIN)).toBe(long)
    const plan = planStatusTargets(A, {
      pathname: `/d/${A}`,
      search: `?state=not_paired&next=${encodeURIComponent(long)}`,
      deep: false,
      origin: ORIGIN,
    })
    expect(plan.next).toBe(long)
    expect(plan.requestedDeep).toBe(true)
  })
})

describe("resolveNext", () => {
  it("accepts same-scope paths with encoded slashes in app ids", () => {
    for (const path of [
      `/d/${A}/apps/%40scope%2Fname/ui/`,
      `/d/${A}/apps/@scope%2Fname/ui/`,
      `/d/${A}/apps/@agentproto/config/ui/`,
    ]) {
      expect(resolveNext(A, path, null, ORIGIN), path).toBe(path)
    }
  })

  it("accepts paths with percent-encoded spaces, braces and UTF-8 segments", () => {
    for (const path of [
      `/d/${A}/apps/my%20app/ui/`,
      `/d/${A}/apps/a%7Bb%7D/ui/`,
      `/d/${A}/apps/caf%C3%A9/ui/`,
      `/d/${A}/apps/100%25/ui/`,
    ]) {
      expect(resolveNext(A, path, null, ORIGIN), path).toBe(path)
    }
  })

  it("ignores encoded # or ? followed by dots and backslashes in the query string", () => {
    for (const path of [
      `/d/${A}/apps/x/ui/?p=%23/../b`,
      `/d/${A}/apps/x/ui/?p=%3F/%2e%2e/%2e%2e/pair`,
      `/d/${A}/apps/x/ui/?p=a\\b`,
    ]) {
      expect(resolveNext(A, path, null, ORIGIN), path).toBe(path)
    }
  })

  it("refuses foreign daemons, absolute URLs, // and dot segments", () => {
    const B = "0123456789abcdef0123456789abcdef"
    for (const bad of [
      `/d/${B}/apps/x/ui/`,
      `https://evil.example/d/${A}/apps/x/ui/`,
      `//evil.example/d/${A}/apps/x/ui/`,
      `/d/${A}/../pair`,
      `/d/${A}/%2e%2e/other`,
      `/d/${A}/%252e%252e/other`,
    ]) {
      expect(resolveNext(A, bad, null, ORIGIN), bad).toBe(controlCenterUrl(A))
    }
  })
})
