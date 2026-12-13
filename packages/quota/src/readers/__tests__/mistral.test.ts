/**
 * Coverage for the Mistral budget reader: both budget blocks mapped to monthly
 * windows, a missing block left out, a fully used budget kept at 0 remaining,
 * and every failure mode collapsing to undefined with a diagnostic.
 */
import { describe, expect, it } from "vitest"
import { createMistralQuotaReader } from "../../index.js"
import type { QuotaProfile, QuotaReadContext, QuotaReadFailure } from "../../index.js"

const FIXED = new Date("2026-12-13T00:00:00.000Z")
const BASE = "https://mistral.test"

const PROFILE: QuotaProfile = {
  profileRef: "mistral-main",
  endpoint: "mistral",
  method: "api-key",
  credentialRef: "cred/mistral",
}

const BUDGET = {
  vibe_budget: {
    usage_percentage: 63.5,
    initial_budget: 255,
    currency: "EUR",
    reset_at: "2027-01-01T00:00:00Z",
    windows: [
      {
        name: "month",
        amount: 255,
        used: 161.9,
        usage_percentage: 63.5,
        resets_at: "2027-01-01T00:00:00Z",
      },
    ],
  },
  api_budget: {
    usage_percentage: 2.5,
    initial_budget: 25.5,
    currency: "EUR",
    reset_at: "2027-01-01T00:00:00Z",
    windows: [],
  },
}

function jsonFetch(body: unknown, status = 200): { fetchImpl: typeof fetch; urls: string[]; auth: string[] } {
  const urls: string[] = []
  const auth: string[] = []
  const fn = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    urls.push(String(url))
    auth.push(new Headers(init?.headers).get("authorization") ?? "")
    return new Response(JSON.stringify(body), { status })
  }
  return { fetchImpl: fn as unknown as typeof fetch, urls, auth }
}

function ctxWith(
  fetchImpl: typeof fetch,
  failures: QuotaReadFailure[] = [],
  overrides?: Partial<QuotaReadContext>,
): QuotaReadContext {
  return {
    resolveCredential: async () => "secret-key",
    fetchImpl,
    now: () => FIXED,
    reportFailure: (f) => failures.push(f),
    ...overrides,
  }
}

const reader = createMistralQuotaReader({ baseUrl: BASE })

describe("createMistralQuotaReader", () => {
  it("supports only mistral api-key profiles", () => {
    expect(reader.id).toBe("mistral-budget")
    expect(reader.supports(PROFILE)).toBe(true)
    expect(reader.supports({ ...PROFILE, method: "oauth-bearer" })).toBe(false)
    expect(reader.supports({ ...PROFILE, endpoint: "openai" })).toBe(false)
  })

  it("maps both budgets to monthly windows", async () => {
    const { fetchImpl, urls, auth } = jsonFetch(BUDGET)
    const status = await reader.read(PROFILE, ctxWith(fetchImpl))
    expect(urls).toEqual([`${BASE}/v1/billing/budget`])
    expect(auth).toEqual(["Bearer secret-key"])
    expect(status?.basis).toBe("provider")
    expect(status?.source).toBe("mistral:/v1/billing/budget")
    const vibe = status?.windows.find((w) => w.id === "vibe-month")
    expect(vibe).toEqual({
      id: "vibe-month",
      remainingPct: 36.5,
      used: 161.9,
      limit: 255,
      remaining: 93.1,
      unit: "EUR",
      resetsAt: "2027-01-01T00:00:00Z",
    })
    const api = status?.windows.find((w) => w.id === "api-month")
    expect(api?.remainingPct).toBe(97.5)
    expect(api?.limit).toBe(25.5)
    expect(api?.used).toBe(0.64)
    expect(api?.resetsAt).toBe("2027-01-01T00:00:00Z")
  })

  it("leaves out a budget block that is absent", async () => {
    const { fetchImpl } = jsonFetch({ api_budget: BUDGET.api_budget })
    const status = await reader.read(PROFILE, ctxWith(fetchImpl))
    expect(status?.windows.map((w) => w.id)).toEqual(["api-month"])
  })

  it("keeps a fully used budget at 0 remaining", async () => {
    const spent = { vibe_budget: { ...BUDGET.vibe_budget, usage_percentage: 100, windows: [] } }
    const { fetchImpl } = jsonFetch(spent)
    const status = await reader.read(PROFILE, ctxWith(fetchImpl))
    expect(status?.windows[0]?.remainingPct).toBe(0)
  })

  it("reports why it has no figures", async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, {}, "credential_rejected"],
      [403, {}, "credential_rejected"],
      [429, {}, "rate_limited"],
      [500, {}, "provider_unreachable"],
      [200, { unrelated: true }, "no_usable_figures"],
    ]
    for (const [status, body, code] of cases) {
      const failures: QuotaReadFailure[] = []
      const { fetchImpl } = jsonFetch(body, status)
      expect(await reader.read(PROFILE, ctxWith(fetchImpl, failures))).toBeUndefined()
      expect(failures.map((f) => f.code)).toEqual([code])
    }
  })

  it("reads a window that only carries its own percentage", async () => {
    const body = { vibe_budget: { windows: [{ name: "month", amount: 10, used: 4, usage_percentage: 40 }] } }
    const { fetchImpl } = jsonFetch(body)
    const status = await reader.read(PROFILE, ctxWith(fetchImpl))
    expect(status?.windows[0]).toMatchObject({ id: "vibe-month", remainingPct: 60, used: 4, limit: 10 })
  })

  it("reports a body that is not JSON as no usable figures", async () => {
    const failures: QuotaReadFailure[] = []
    const fetchImpl = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch
    expect(await reader.read(PROFILE, ctxWith(fetchImpl, failures))).toBeUndefined()
    expect(failures.map((f) => f.code)).toEqual(["no_usable_figures"])
  })

  it("collapses a thrown fetch to undefined", async () => {
    const failures: QuotaReadFailure[] = []
    const fetchImpl = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    expect(await reader.read(PROFILE, ctxWith(fetchImpl, failures))).toBeUndefined()
    expect(failures.map((f) => f.code)).toEqual(["provider_unreachable"])
  })

  it("does not fetch without a resolvable credential", async () => {
    let hit = false
    const fetchImpl = (async () => {
      hit = true
      return new Response("{}")
    }) as unknown as typeof fetch
    const failures: QuotaReadFailure[] = []
    const none = ctxWith(fetchImpl, failures, { resolveCredential: async () => undefined })
    expect(await reader.read(PROFILE, none)).toBeUndefined()
    expect(failures.map((f) => f.code)).toEqual(["credential_missing"])
    const noRef: QuotaReadFailure[] = []
    expect(await reader.read({ ...PROFILE, credentialRef: undefined }, ctxWith(fetchImpl, noRef))).toBeUndefined()
    expect(noRef.map((f) => f.code)).toEqual(["credential_missing"])
    expect(hit).toBe(false)
  })
})
