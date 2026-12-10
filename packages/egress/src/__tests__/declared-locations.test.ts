import { describe, expect, it, vi } from "vitest"
import { proxyEgressRequest } from "../proxy.js"
import type { EgressProvider } from "../providers.js"

// Attack-oriented unit tests (fake token to an unauthorized destination
// is refused; duplicate or mislocated fakes). Canary values only.
const providers: Record<string, EgressProvider> = {
  good: { id: "good", upstream: "https://good.example" },
  evil: { id: "evil", upstream: "https://evil.example" },
}
const REAL = "TEST_CANARY_SECRET_abc"
const resolver = vi.fn((n: string) => (n === "CANARY" ? REAL : null))
const mk = (providerId: string, headers: Record<string, string>) => ({
  providerId,
  path: "/echo",
  method: "GET",
  search: "",
  headers,
})
const P = "$$SECRET[CANARY]$$"

describe("fake to an unauthorized destination", () => {
  it("refuses and never resolves the value when the provider is not intended", async () => {
    resolver.mockClear()
    await expect(
      proxyEgressRequest({
        request: mk("evil", { authorization: `Bearer ${P}` }),
        providers,
        resolver,
        intendedProviders: () => ["good"],
      }),
    ).rejects.toMatchObject({ code: "provider_not_allowed" })
    expect(resolver).not.toHaveBeenCalled()
  })
  it("unknown destination: unknown_provider, no resolution", async () => {
    resolver.mockClear()
    await expect(
      proxyEgressRequest({ request: mk("nope", { authorization: `Bearer ${P}` }), providers, resolver }),
    ).rejects.toMatchObject({ code: "unknown_provider" })
    expect(resolver).not.toHaveBeenCalled()
  })
  it("requireIntendedProviders closes the legacy 'declares nothing' hole", async () => {
    await expect(
      proxyEgressRequest({
        request: mk("evil", { authorization: `Bearer ${P}` }),
        providers,
        resolver,
        intendedProviders: () => undefined,
        requireIntendedProviders: true,
      }),
    ).rejects.toMatchObject({ code: "provider_not_allowed" })
  })
  it("documented gap (legacy default): a secret declaring no provider IS substituted for any listed upstream", async () => {
    const out = await proxyEgressRequest({
      request: mk("evil", { authorization: `Bearer ${P}` }),
      providers,
      resolver,
      intendedProviders: () => undefined,
    })
    expect(out.headers.authorization).toBe(`Bearer ${REAL}`)
  })
})

describe("declared locations and single occurrence", () => {
  const loc = () => ["authorization"]
  it("substitutes once in the declared header (positive control)", async () => {
    const out = await proxyEgressRequest({
      request: mk("good", { authorization: `Bearer ${P}` }),
      providers,
      resolver,
      intendedProviders: () => ["good"],
      locations: loc,
    })
    expect(out.headers.authorization).toBe(`Bearer ${REAL}`)
  })
  it("refuses a second header carrying the fake before resolving anything", async () => {
    resolver.mockClear()
    const onDenied = vi.fn()
    await expect(
      proxyEgressRequest({
        request: mk("good", { authorization: `Bearer ${P}`, "x-dup": P }),
        providers,
        resolver,
        intendedProviders: () => ["good"],
        locations: loc,
        onDenied,
      }),
    ).rejects.toMatchObject({ code: "location_not_allowed" })
    expect(resolver).not.toHaveBeenCalled()
    expect(JSON.stringify(onDenied.mock.calls)).not.toContain(REAL)
  })
  it("refuses two occurrences inside the declared header", async () => {
    await expect(
      proxyEgressRequest({
        request: mk("good", { authorization: `Bearer ${P} ${P}` }),
        providers,
        resolver,
        locations: loc,
      }),
    ).rejects.toMatchObject({ code: "too_many_occurrences" })
  })
  it("header name match is case-insensitive; undeclared secret keeps legacy behaviour", async () => {
    const ok = await proxyEgressRequest({
      request: mk("good", { Authorization: `Bearer ${P}` }),
      providers,
      resolver,
      locations: loc,
    })
    expect(ok.headers.Authorization).toBe(`Bearer ${REAL}`)
    const legacy = await proxyEgressRequest({
      request: mk("good", { "x-a": P, "x-b": P }),
      providers,
      resolver,
      locations: () => undefined,
    })
    expect(legacy.headers["x-a"]).toBe(REAL)
  })
  it("mixed-case declared names match, and an empty declaration refuses everywhere (fail-closed)", async () => {
    const ok = await proxyEgressRequest({
      request: mk("good", { authorization: `Bearer ${P}` }),
      providers,
      resolver,
      locations: () => ["Authorization"],
    })
    expect(ok.headers.authorization).toBe(`Bearer ${REAL}`)
    await expect(
      proxyEgressRequest({
        request: mk("good", { authorization: `Bearer ${P}` }),
        providers,
        resolver,
        locations: () => [],
      }),
    ).rejects.toMatchObject({ code: "location_not_allowed" })
  })
  it("CRLF in a real value is refused", async () => {
    await expect(
      proxyEgressRequest({
        request: mk("good", { authorization: `Bearer ${P}` }),
        providers,
        resolver: () => "TEST_CANARY\r\nX-Injected: 1",
        locations: loc,
      }),
    ).rejects.toMatchObject({ code: "secret_value_unsafe" })
  })
  it("a base64-wrapped placeholder is never decoded or substituted", async () => {
    const b64 = Buffer.from(`user:${P}`).toString("base64")
    const out = await proxyEgressRequest({
      request: mk("good", { authorization: `Basic ${b64}` }),
      providers,
      resolver,
      locations: loc,
    })
    expect(out.headers.authorization).toBe(`Basic ${b64}`)
    expect(JSON.stringify(out)).not.toContain(REAL)
  })
})
