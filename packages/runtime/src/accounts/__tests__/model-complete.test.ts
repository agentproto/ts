import { describe, expect, it, vi } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import { completeModel } from "../model-complete.js"

function profile(over: Partial<AuthProfile> = {}): AuthProfile {
  return { id: "p1", endpoint: "openrouter", method: "api-key", credentialRef: "ref", ...over } as AuthProfile
}

function deps(over: Record<string, unknown> = {}) {
  return {
    getProfile: async () => profile(),
    resolveCredential: async () => "sk-test",
    accountHealth: { mark: vi.fn(async () => ({}) as never) },
    ...over,
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

describe("completeModel", () => {
  it("returns text and usage from an OpenAI-compatible endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { model: "m", choices: [{ message: { content: "yes" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
    )
    const r = await completeModel({ profileRef: "p1", model: "m", prompt: "q", system: "s" }, { ...deps(), fetchImpl: fetchImpl as never })
    expect(r).toMatchObject({ ok: true, text: "yes", usage: { inputTokens: 3, outputTokens: 1 } })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-test")
    expect(JSON.parse(init.body as string).messages).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "q" },
    ])
  })

  it("calls the Anthropic messages API with the system prompt split out", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 2, output_tokens: 1 } }),
    )
    const r = await completeModel(
      { profileRef: "p1", model: "claude-x", prompt: "q", system: "s" },
      { ...deps({ getProfile: async () => profile({ endpoint: "anthropic" }) }), fetchImpl: fetchImpl as never },
    )
    expect(r).toMatchObject({ ok: true, text: "ok" })
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ system: "s", messages: [{ role: "user", content: "q" }] })
  })

  it("rejects subscription profiles as unsupported for one-shot", async () => {
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      deps({ getProfile: async () => profile({ method: "oauth-bearer", credentialRef: undefined, source: "x" }) }),
    )
    expect(r).toMatchObject({ ok: false, error: "unsupported_for_oneshot" })
  })

  it("enforces the model allow-list and disabled profiles", async () => {
    const allow = await completeModel(
      { profileRef: "p1", model: "other", prompt: "q" },
      deps({ getProfile: async () => profile({ models: { mode: "allow", ids: ["vendor/m"] } }) }),
    )
    expect(allow).toMatchObject({ ok: false, error: "model_not_allowed" })
    const off = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, deps({ getProfile: async () => profile({ disabled: true }) }))
    expect(off).toMatchObject({ ok: false, error: "profile_disabled" })
  })

  it("maps upstream failures and marks the account on a rate limit", async () => {
    const d = deps()
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      { ...d, fetchImpl: (async () => json(429, { error: "slow down" })) as never },
    )
    expect(r).toMatchObject({ ok: false, error: "rate_limit" })
    expect(d.accountHealth.mark).toHaveBeenCalledWith("p1", expect.objectContaining({ reason: expect.any(String) }))
    const five = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: (async () => json(503, {})) as never })
    expect(five).toMatchObject({ ok: false, error: "upstream_5xx" })
    const bad = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: (async () => json(401, {})) as never })
    expect(bad).toMatchObject({ ok: false, error: "credential_rejected" })
  })

  it("aborts at the deadline", async () => {
    const fetchImpl = (async (_u: string, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")))
      })) as never
    const r = await completeModel({ profileRef: "p1", model: "m", prompt: "q", timeoutMs: 20 }, { ...deps(), fetchImpl })
    expect(r).toMatchObject({ ok: false, error: "timeout" })
  })

  it("resolves a slot ref and requires input", async () => {
    const fetchImpl = vi.fn(async () => json(200, { choices: [{ message: { content: "a" } }] }))
    const r = await completeModel(
      { profileRef: "slot:fast", model: "m", prompt: "q" },
      { ...deps(), resolveRef: async () => ({ profileRef: "p1", slot: "fast" }), fetchImpl: fetchImpl as never },
    )
    expect(r).toMatchObject({ ok: true, profileRef: "p1", slot: "fast" })
    expect(await completeModel({ profileRef: "p1", model: "m" }, deps())).toMatchObject({ ok: false, error: "invalid_input" })
  })
})
