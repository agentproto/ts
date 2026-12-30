import { describe, expect, it } from "vitest"
import { controlCenterUrl } from "../lib/pair"
import { notPairedCopy } from "../lib/status-text"
import { planStatusTargets, resolveNext } from "../lib/status-target"

const A = "ae5be03faa146dd70123456789abcdef"
const DEEP = `/d/${A}/apps/%40scope%2Fname/ui/`
const ORIGIN = `https://${A}.agentproto.cloud`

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
    }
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
