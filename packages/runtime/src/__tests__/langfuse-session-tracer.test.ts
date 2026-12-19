import { describe, expect, it } from "vitest"
import { langfuseSessionTracer, sessionOriginType } from "../langfuse-session-tracer.js"
import type { AgentStreamEvent } from "../sessions/sessions.js"

interface PostedItem {
  readonly id: string
  readonly type: string
  readonly timestamp: string
  readonly body: Record<string, unknown>
}

function makeTracer() {
  const posted: PostedItem[] = []
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init && typeof init.body === "string") {
      const parsed = JSON.parse(init.body)
      for (const item of parsed.batch) posted.push(item)
    }
    return new Response(JSON.stringify({ successes: posted.length }), { status: 207 })
  }
  const tracer = langfuseSessionTracer({
    publicKey: "pk",
    secretKey: "sk",
    baseUrl: "https://lf.example",
    environment: "test",
    redactor: "deny-list",
    fetchImpl,
    now: () => "2026-01-01T00:00:00.000Z",
  })
  const byType = (type: string): PostedItem[] => posted.filter((i) => i.type === type)
  return { tracer, posted, byType }
}

const ev = (e: AgentStreamEvent): AgentStreamEvent => e

describe("langfuseSessionTracer", () => {
  it("maps a full turn to trace + generation + tool span with usage/cost", async () => {
    const { tracer, byType } = makeTracer()

    tracer.recordPrompt("s1", "summarise the doc")
    tracer.recordEvent("s1", ev({ kind: "text-delta", text: "Hello " }))
    tracer.recordEvent("s1", ev({ kind: "text-delta", text: "world" }))
    tracer.recordEvent(
      "s1",
      ev({ kind: "tool-call", toolCallId: "t1", toolName: "http", arguments: { url: "x" } }),
    )
    tracer.recordEvent("s1", ev({ kind: "tool-result", toolCallId: "t1", result: { ok: true } }))
    tracer.recordEvent("s1", ev({ kind: "usage_update", tokensIn: 10, tokensOut: 20, cost: { amount: 0.01, currency: "USD" } }))
    tracer.recordEvent("s1", ev({ kind: "turn-end", reason: "completed" }))
    await tracer.flush()

    const trace = byType("trace-create").find((i) => i.id === "s1#trace-create")
    expect(trace?.body).toMatchObject({ id: "s1", name: "agent-session", input: "summarise the doc", environment: "test" })
    expect(trace?.body).not.toHaveProperty("metadata")
    expect(trace?.body).not.toHaveProperty("tags")

    const gen = byType("generation-create").find((i) => i.id === "s1:turn:1#gen-create")
    expect(gen?.body).toMatchObject({ id: "s1:turn:1", traceId: "s1", name: "turn:1", input: "summarise the doc" })

    const span = byType("span-create").find((i) => i.id === "s1:tool:t1#span-create")
    expect(span?.body).toMatchObject({ id: "s1:tool:t1", traceId: "s1", parentObservationId: "s1:turn:1", name: "http", input: { url: "x" } })

    const spanUpd = byType("span-update").find((i) => i.id === "s1:tool:t1#span-update")
    expect(spanUpd?.body).toMatchObject({ id: "s1:tool:t1", output: { ok: true } })

    const genUpd = byType("generation-update").find((i) => i.id === "s1:turn:1#gen-update")
    expect(genUpd?.body).toMatchObject({
      id: "s1:turn:1",
      endTime: "2026-01-01T00:00:00.000Z",
      output: "Hello world",
      usageDetails: { input: 10, output: 20 },
      costDetails: { total: 0.01 },
    })
  })

  it("puts session metadata and tags on the trace at creation", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s1", {
      origin: "ci:pr-review",
      harness: "claude-code",
      model: "claude-sonnet-4",
      profileRef: "acct-main",
      parentSessionId: "sess_parent",
    })
    tracer.recordPrompt("s1", "review the PR")
    await tracer.flush()

    const trace = byType("trace-create").find((i) => i.id === "s1#trace-create")
    expect(trace?.body).toMatchObject({
      id: "s1",
      metadata: {
        origin: "ci:pr-review",
        harness: "claude-code",
        model: "claude-sonnet-4",
        profileRef: "acct-main",
        parentSessionId: "sess_parent",
      },
      tags: ["origin:ci:pr-review", "harness:claude-code"],
    })
  })

  it("omits absent metadata keys and invents no placeholders", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s1", { model: "gpt-x" })
    tracer.recordPrompt("s1", "hi")
    await tracer.flush()

    const trace = byType("trace-create").find((i) => i.id === "s1#trace-create")
    expect(trace?.body).toMatchObject({ id: "s1", metadata: { model: "gpt-x" } })
    expect(trace?.body.metadata).toEqual({ model: "gpt-x" })
    expect(trace?.body).not.toHaveProperty("tags")
  })

  it("puts no metadata or tags when setSessionMetadata was never called", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s2", "hi")
    await tracer.flush()

    const trace = byType("trace-create").find((i) => i.id === "s2#trace-create")
    expect(trace?.body).not.toHaveProperty("metadata")
    expect(trace?.body).not.toHaveProperty("tags")
  })

  it("redacts secrets in tool args at the egress boundary", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s2", "go")
    tracer.recordEvent(
      "s2",
      ev({
        kind: "tool-call",
        toolCallId: "c1",
        toolName: "fetch",
        arguments: { url: "https://api", authorization: "Bearer sk-super-secret", body: { password: "hunter2" } },
      }),
    )
    await tracer.flush()

    const span = byType("span-create").find((i) => i.id === "s2:tool:c1#span-create")
    expect(span?.body.input).toEqual({
      url: "https://api",
      authorization: "[redacted]",
      body: { password: "[redacted]" },
    })
  })

  it("attaches authoritative cost from the usage snapshot to the turn's generation", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s3", "hi")
    tracer.recordEvent("s3", ev({ kind: "turn-end", reason: "completed" }))
    await tracer.flush()
    tracer.recordUsageSnapshot("s3", { source: "computed", costUsd: 0.05, tokensIn: 5, tokensOut: 7, model: "claude-x" })
    await tracer.flush()

    const usageUpd = byType("generation-update").find((i) => i.id === "s3:turn:1#gen-usage")
    expect(usageUpd?.body).toMatchObject({
      id: "s3:turn:1",
      model: "claude-x",
      usageDetails: { input: 5, output: 7 },
      costDetails: { total: 0.05 },
    })
  })

  it("omits costDetails for a zero-cost snapshot so Langfuse prices the model itself", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s10", { model: "deepseek-v4-1-flash-1017" })
    tracer.recordPrompt("s10", "hi")
    // Real CI reading: opencode-go/deepseek-v4.1-flash reports a cost it cannot
    // compute (0). Sending that 0 would override Langfuse's own model price.
    tracer.recordUsageSnapshot("s10", { source: "computed", costUsd: 0, tokensIn: 4703, tokensOut: 1033 })
    await tracer.flush()

    const usageUpd = byType("generation-update").find((i) => i.id === "s10:turn:1#gen-usage")
    expect(usageUpd?.body).not.toHaveProperty("costDetails")
    expect(usageUpd?.body).toMatchObject({ usageDetails: { input: 4703, output: 1033 } })
  })

  it("still sends a positive snapshot cost as costDetails", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s11", "hi")
    tracer.recordUsageSnapshot("s11", { source: "computed", costUsd: 0.02, tokensIn: 1000, tokensOut: 500 })
    await tracer.flush()

    const usageUpd = byType("generation-update").find((i) => i.id === "s11:turn:1#gen-usage")
    expect(usageUpd?.body).toMatchObject({
      usageDetails: { input: 1000, output: 500 },
      costDetails: { total: 0.02 },
    })
  })

  it("sends no costDetails when the snapshot carries no cost at all", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s12", "hi")
    tracer.recordUsageSnapshot("s12", { source: "no-pricing", tokensIn: 10, tokensOut: 20 })
    await tracer.flush()

    const usageUpd = byType("generation-update").find((i) => i.id === "s12:turn:1#gen-usage")
    expect(usageUpd).toBeDefined()
    expect(usageUpd?.body).not.toHaveProperty("costDetails")
    expect(usageUpd?.body).toMatchObject({ usageDetails: { input: 10, output: 20 } })
  })

  it("omits costDetails at turn-end when a zero-cost usage_update frame came first", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s13", { model: "deepseek-v4-1-flash-1017" })
    tracer.recordPrompt("s13", "hi")
    // applyUsageRead synthesizes this exact frame from a reader that cannot
    // price the route (costUsd: 0) — a later update that omits costDetails
    // would not clear it, so the turn-end update must not set it either.
    tracer.recordEvent(
      "s13",
      ev({ kind: "usage_update", tokensIn: 4703, tokensOut: 1033, cost: { amount: 0, currency: "USD" } }),
    )
    tracer.recordEvent("s13", ev({ kind: "turn-end", reason: "completed" }))
    await tracer.flush()

    const genUpd = byType("generation-update").find((i) => i.id === "s13:turn:1#gen-update")
    expect(genUpd).toBeDefined()
    expect(genUpd?.body).not.toHaveProperty("costDetails")
    expect(genUpd?.body).toMatchObject({ usageDetails: { input: 4703, output: 1033 } })
  })

  it("enqueues no id-only update for a zero cost with neither tokens nor model", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s14", "hi")
    tracer.recordUsageSnapshot("s14", { source: "computed", costUsd: 0 })
    await tracer.flush()

    expect(byType("generation-update").find((i) => i.id === "s14:turn:1#gen-usage")).toBeUndefined()
  })

  it("seeds the generation's model from the session metadata when the usage snapshot has none", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s7", { model: "deepseek-v4-1-flash-1017" })
    tracer.recordPrompt("s7", "hi")
    tracer.recordUsageSnapshot("s7", { source: "computed", tokensIn: 3, tokensOut: 4 })
    await tracer.flush()

    const gen = byType("generation-create").find((i) => i.id === "s7:turn:1#gen-create")
    expect(gen?.body).toMatchObject({ id: "s7:turn:1", model: "deepseek-v4-1-flash-1017" })
    // The seeded model rides on creation; the usage update stays model-free.
    const usageUpd = byType("generation-update").find((i) => i.id === "s7:turn:1#gen-usage")
    expect(usageUpd?.body).not.toHaveProperty("model")
    expect(usageUpd?.body).toMatchObject({ usageDetails: { input: 3, output: 4 } })
  })

  it("lets the usage snapshot's model override the seeded one", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s8", { model: "descriptor-model" })
    tracer.recordPrompt("s8", "hi")
    tracer.recordUsageSnapshot("s8", { source: "computed", costUsd: 0.02, model: "reported-model" })
    await tracer.flush()

    const gen = byType("generation-create").find((i) => i.id === "s8:turn:1#gen-create")
    expect(gen?.body).toMatchObject({ model: "descriptor-model" })
    const usageUpd = byType("generation-update").find((i) => i.id === "s8:turn:1#gen-usage")
    expect(usageUpd?.body).toMatchObject({ model: "reported-model" })
  })

  it("sends no model on the generation when the session metadata carries none", async () => {
    const { tracer, byType } = makeTracer()
    tracer.setSessionMetadata("s9", { origin: "local", model: "" })
    tracer.recordPrompt("s9", "hi")
    await tracer.flush()

    const gen = byType("generation-create").find((i) => i.id === "s9:turn:1#gen-create")
    expect(gen?.body).not.toHaveProperty("model")
  })

  it("marks a generation ERROR on an error event", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s4", "hi")
    tracer.recordEvent("s4", ev({ kind: "error", error: { message: "boom" } }))
    await tracer.flush()
    const err = byType("generation-update").find((i) => i.id === "s4:turn:1#gen-error")
    expect(err?.body).toMatchObject({ id: "s4:turn:1", level: "ERROR", statusMessage: "boom" })
  })

  it("finalizes the trace output on close and opens the trace only once", async () => {
    const { tracer, byType } = makeTracer()
    tracer.recordPrompt("s5", "one")
    tracer.recordEvent("s5", ev({ kind: "turn-end", reason: "completed" }))
    tracer.recordPrompt("s5", "two")
    tracer.recordEvent("s5", ev({ kind: "turn-end", reason: "completed" }))
    await tracer.close("s5")

    expect(byType("trace-create").filter((i) => i.id === "s5#trace-create")).toHaveLength(1)
    const out = byType("trace-create").find((i) => i.id === "s5#trace-output")
    expect(out?.body).toMatchObject({ id: "s5", output: { turns: 2 } })
    expect(byType("generation-create")).toHaveLength(2)
  })

  it("never throws a turn when the sink is unavailable", async () => {
    const tracer = langfuseSessionTracer({
      publicKey: "pk",
      secretKey: "sk",
      baseUrl: "https://lf.example",
      fetchImpl: async () => {
        throw new Error("network down")
      },
      now: () => "2026-01-01T00:00:00.000Z",
    })
    tracer.recordPrompt("s6", "hi")
    expect(() => tracer.recordEvent("s6", ev({ kind: "turn-end", reason: "completed" }))).not.toThrow()
    await expect(tracer.close("s6")).rejects.toThrow() // close awaits, surfaces the error to the caller
  })
})

describe("sessionOriginType", () => {
  // Delegation pin, not a second copy of the rules: the canonical cases live in
  // `session-type.test.ts`. These are the labels the tracer now produces BECAUSE
  // it routes through the shared classifier — a sandbox descriptor without a
  // sandboxId, and an origin that needs trimming/casing to match.
  it("reads any non-null sandbox* field, not just sandboxId", () => {
    expect(sessionOriginType({ sandboxConfig: { image: "base" } })).toBe("sandbox")
    expect(sessionOriginType({ sandboxRepoRoot: "/work/repo" })).toBe("sandbox")
  })

  it("trims and lowercases the origin", () => {
    expect(sessionOriginType({ origin: " CI:review " })).toBe("ci")
    expect(sessionOriginType({ origin: "Sandbox:E2B" })).toBe("sandbox")
  })

  it("keeps a cleared sandbox field local", () => {
    expect(sessionOriginType({ sandboxDeliveryTarget: null })).toBe("local")
    expect(sessionOriginType({ sandboxId: "" })).toBe("local")
  })

  it("still derives ci, sandbox and local from the descriptor's existing fields", () => {
    expect(sessionOriginType({ origin: "ci:review" })).toBe("ci")
    expect(sessionOriginType({ origin: "sandbox:e2b" })).toBe("sandbox")
    expect(sessionOriginType({ sandboxId: "sbx-1" })).toBe("sandbox")
    expect(sessionOriginType({ origin: "codex" })).toBe("local")
    expect(sessionOriginType({})).toBe("local")
  })
})
