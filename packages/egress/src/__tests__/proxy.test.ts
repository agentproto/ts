import { describe, expect, it, vi } from "vitest"
import { EgressError, proxyEgressRequest } from "../proxy.js"
import type { EgressProvider } from "../providers.js"

const providers: Record<string, EgressProvider> = {
  a: { upstream: "https://api.a.example" } as EgressProvider,
  b: { upstream: "https://api.b.example" } as EgressProvider,
}
const resolver = (name: string) => (name === "KEY_A" ? "real-secret" : null)
const req = (providerId: string) => ({
  providerId,
  path: "/v1",
  method: "POST",
  search: "",
  headers: { authorization: "Bearer $$SECRET[KEY_A]$$" },
})

describe("intendedProviders enforcement", () => {
  it("substitutes when the upstream is an intended provider", async () => {
    const out = await proxyEgressRequest({
      request: req("a"),
      providers,
      resolver,
      intendedProviders: () => ["a"],
    })
    expect(out.headers.authorization).toBe("Bearer real-secret")
  })

  it("refuses (fail-closed) and logs without the value when upstream is not intended", async () => {
    const onDenied = vi.fn()
    await expect(
      proxyEgressRequest({
        request: req("b"),
        providers,
        resolver,
        intendedProviders: () => ["a"],
        onDenied,
      })
    ).rejects.toMatchObject({ code: "provider_not_allowed" })
    expect(onDenied).toHaveBeenCalledWith({ name: "KEY_A", providerId: "b" })
    expect(JSON.stringify(onDenied.mock.calls)).not.toContain("real-secret")
  })

  it("error message never carries the value", async () => {
    const err = await proxyEgressRequest({
      request: req("b"),
      providers,
      resolver,
      intendedProviders: () => ["a"],
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EgressError)
    expect((err as Error).message).not.toContain("real-secret")
  })

  it("stays permissive for secrets that declare nothing (legacy)", async () => {
    const out = await proxyEgressRequest({
      request: req("b"),
      providers,
      resolver,
      intendedProviders: () => undefined,
    })
    expect(out.headers.authorization).toBe("Bearer real-secret")
  })

  it("strict mode refuses secrets that declare nothing", async () => {
    await expect(
      proxyEgressRequest({
        request: req("b"),
        providers,
        resolver,
        intendedProviders: () => undefined,
        requireIntendedProviders: true,
      })
    ).rejects.toMatchObject({ code: "provider_not_allowed" })
  })

  it("treats an omitted option and an empty list as legacy", async () => {
    const base = { request: req("b"), providers, resolver }
    const none = await proxyEgressRequest(base)
    expect(none.headers.authorization).toBe("Bearer real-secret")
    const empty = await proxyEgressRequest({ ...base, intendedProviders: () => [] })
    expect(empty.headers.authorization).toBe("Bearer real-secret")
  })
})
