import { describe, expect, it, vi } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import { completeModel } from "../model-complete.js"
import { AccountSlotError, AccountSlotExhaustedError } from "../slots.js"

function profile(over: Partial<AuthProfile> = {}): AuthProfile {
  return { id: "p1", endpoint: "openrouter", method: "api-key", credentialRef: "ref", ...over } as AuthProfile
}

function deps(over: Record<string, unknown> = {}) {
  return {
    getProfile: async () => profile(),
    resolveCredential: async () => "sk-test",
    accountHealth: { mark: vi.fn(async () => ({}) as never), clear: vi.fn(async () => false) },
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

  it("maps upstream failures; only a real usage limit marks the account", async () => {
    const d = deps()
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      { ...d, fetchImpl: (async () => json(429, { error: "slow down" })) as never },
    )
    expect(r).toMatchObject({ ok: false, error: "rate_limit" })
    expect(d.accountHealth.mark).not.toHaveBeenCalled()
    const wallet = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      { ...d, fetchImpl: (async () => json(402, { error: "insufficient credit" })) as never },
    )
    expect(wallet).toMatchObject({ ok: false, error: "usage_limit" })
    expect(d.accountHealth.mark).toHaveBeenCalledWith("p1", expect.objectContaining({ reason: expect.any(String) }))
    const d2 = deps()
    await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      { ...d2, fetchImpl: (async () => json(429, { error: "Free usage limit reached" })) as never },
    )
    expect(d2.accountHealth.mark).not.toHaveBeenCalled()
    const five = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: (async () => json(503, {})) as never })
    expect(five).toMatchObject({ ok: false, error: "upstream_5xx" })
    const bad = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: (async () => json(401, {})) as never })
    expect(bad).toMatchObject({ ok: false, error: "credential_rejected" })
  })

  it("clears the account health entry on success", async () => {
    const d = deps()
    await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      { ...d, fetchImpl: (async () => json(200, { choices: [{ message: { content: "a" } }] })) as never },
    )
    expect(d.accountHealth.clear).toHaveBeenCalledWith("p1")
  })

  it("never throws on malformed input", async () => {
    for (const bad of [null, "x", {}, { profileRef: 1, model: "m", prompt: "q" }, { profileRef: "p1", model: "m", messages: "hi" }, { profileRef: "p1", model: "m", prompt: "q", maxTokens: 0 }, { profileRef: "p1", model: "m", prompt: "q", timeoutMs: -5 }, { profileRef: "p1", model: "m", prompt: "q", temperature: 9 }]) {
      expect(await completeModel(bad, deps())).toMatchObject({ ok: false, error: "invalid_input" })
    }
  })

  it("refuses a sub-account pinned profile", async () => {
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q" },
      deps({ getProfile: async () => profile({ subaccount: { kind: "org", id: "o1" } }) }),
    )
    expect(r).toMatchObject({ ok: false, error: "unsupported_for_oneshot" })
  })

  it("maps slot errors by code", async () => {
    const run = (err: Error) =>
      completeModel(
        { profileRef: "slot:fast", model: "m", prompt: "q" },
        {
          ...deps(),
          resolveRef: async () => {
            throw err
          },
        },
      )
    expect(await run(new AccountSlotError("account_slot_profile_ineligible", "fast", "x"))).toMatchObject({ error: "model_not_allowed" })
    expect(await run(new AccountSlotError("account_slot_unknown", "fast", "x"))).toMatchObject({ error: "profile_not_found" })
    const exhausted = new AccountSlotExhaustedError("fast", [
      { profileRef: "p1", state: "exhausted", until: "2026-12-24T00:00:00Z", untilBasis: "observed", reason: "r" } as never,
    ])
    expect(await run(exhausted)).toMatchObject({
      error: "slot_exhausted",
      retryAfter: "2026-12-24T00:00:00Z",
    })
  })

  it("aborts at the deadline", async () => {
    const fetchImpl = (async (_u: string, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")))
      })) as never
    const r = await completeModel({ profileRef: "p1", model: "m", prompt: "q", timeoutMs: 20 }, { ...deps(), fetchImpl })
    expect(r).toMatchObject({ ok: false, error: "timeout" })
  })

  it("reads a content sent as an array of parts, and keeps thinking out of the answer", async () => {
    const parts = async () =>
      json(200, {
        choices: [
          {
            message: {
              content: [
                { type: "thinking", thinking: [{ type: "text", text: "the user wants JSON" }] },
                { type: "text", text: '{"emploi":false,' },
                { type: "text", text: '"reason":"technique"}' },
              ],
            },
          },
        ],
      })
    const r = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: parts as never })
    expect(r).toMatchObject({ ok: true, text: '{"emploi":false,"reason":"technique"}' })

    const thinkingOnly = async () =>
      json(200, { choices: [{ message: { content: [{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }] } }] })
    const empty = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: thinkingOnly as never })
    expect(empty).toMatchObject({ ok: false, error: "upstream_error", message: "Upstream answered without any text." })
  })

  it("retries once without a temperature when the model takes it through reasoning_effort", async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      const sent = JSON.parse(init.body as string) as Record<string, unknown>
      return "temperature" in sent
        ? json(400, { message: "temperature is controlled by reasoning_effort for this model; omit it or use 1.0.", code: "3051" })
        : json(200, { choices: [{ message: { content: "ok" } }] })
    })
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q", temperature: 0 },
      { ...deps(), fetchImpl: fetchImpl as never },
    )
    expect(r).toMatchObject({ ok: true, text: "ok" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(bodies[0]).toMatchObject({ temperature: 0 })
    expect(bodies[1]).not.toHaveProperty("temperature")
    expect(bodies[1]).toMatchObject({ model: "m", messages: [{ role: "user", content: "q" }] })
  })

  it("does not retry any other 400, nor when no temperature was sent", async () => {
    const other = vi.fn(async () => json(400, { message: "invalid model for this account" }))
    const refused = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q", temperature: 0 },
      { ...deps(), fetchImpl: other as never },
    )
    expect(refused).toMatchObject({ ok: false, error: "upstream_error" })
    expect(other).toHaveBeenCalledTimes(1)

    const noTemperature = vi.fn(async () =>
      json(400, { message: "temperature is controlled by reasoning_effort for this model" }),
    )
    const bare = await completeModel({ profileRef: "p1", model: "m", prompt: "q" }, { ...deps(), fetchImpl: noTemperature as never })
    expect(bare).toMatchObject({ ok: false, error: "upstream_error" })
    expect(noTemperature).toHaveBeenCalledTimes(1)
  })

  it("fails a second refusal without a third request", async () => {
    const fetchImpl = vi.fn(async () =>
      json(400, { message: "temperature is controlled by reasoning_effort for this model; omit it or use 1.0.", code: "3051" }),
    )
    const r = await completeModel(
      { profileRef: "p1", model: "m", prompt: "q", temperature: 0 },
      { ...deps(), fetchImpl: fetchImpl as never },
    )
    expect(r).toMatchObject({ ok: false, error: "upstream_error" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("treats an empty answer the same in both content shapes, and fails only when no text part exists", async () => {
    const ask = (content: unknown) =>
      completeModel(
        { profileRef: "p1", model: "m", prompt: "q" },
        { ...deps(), fetchImpl: (async () => json(200, { choices: [{ message: { content } }] })) as never },
      )
    expect(await ask("")).toMatchObject({ ok: true, text: "" })
    expect(await ask([{ type: "text", text: "" }])).toMatchObject({ ok: true, text: "" })
    expect(await ask([])).toMatchObject({ ok: false, error: "upstream_error", message: "Upstream answered without any text." })
    expect(await ask([{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }])).toMatchObject({
      ok: false,
      error: "upstream_error",
    })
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
