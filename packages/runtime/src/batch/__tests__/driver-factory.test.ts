import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BatchStore,
  BatchValidationError,
  newBatchId,
  type AnthropicMessage,
  type BatchDriver,
  type BatchHandle,
  type BatchRequest,
  type BatchResult,
} from "@agentproto/batch"
import type { AuthProfile } from "@agentproto/auth"
import {
  bodyToMessages,
  createBatchDriver,
  nativeDriverForEndpoint,
  validateEmulationRequest,
  type ResumableBatchDriver,
} from "../driver-factory.js"

function profile(over: Partial<AuthProfile> = {}): AuthProfile {
  return {
    id: "p1",
    endpoint: "xai",
    method: "api-key",
    credentialRef: "cred",
    ...over,
  } as AuthProfile
}

function request(customId: string, over: Record<string, unknown> = {}): BatchRequest {
  return {
    customId,
    body: {
      model: "m",
      max_tokens: 32,
      messages: [{ role: "user", content: `hello ${customId}` }],
      ...over,
    },
  }
}

function message(text: string, model = "m"): AnthropicMessage {
  return { content: [{ type: "text", text }], model, usage: { input_tokens: 2, output_tokens: 1 } }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error("timed out waiting for condition")
}

describe("driver factory", () => {
  it("maps native endpoints and refuses endpoints with no native driver", () => {
    expect(nativeDriverForEndpoint("anthropic")?.kind).toBe("anthropic")
    expect(nativeDriverForEndpoint("openrouter")?.kind).toBe("openrouter")
    expect(nativeDriverForEndpoint("openai")?.kind).toBe("openai")
    expect(nativeDriverForEndpoint("google")?.kind).toBe("gemini")
    expect(nativeDriverForEndpoint("gemini")?.kind).toBe("gemini")
    expect(nativeDriverForEndpoint("mistral")?.kind).toBe("mistral")
    expect(nativeDriverForEndpoint("xai")).toBeUndefined()
    for (const [endpoint, id] of [
      ["anthropic", "anthropic"],
      ["openrouter", "openrouter"],
      ["openai", "openai"],
      ["google", "gemini"],
      ["mistral", "mistral"],
    ] as const) {
      const res = createBatchDriver({ profile: profile({ endpoint }), apiKey: "sk-test" })
      expect(res.ok, endpoint).toBe(true)
      if (res.ok) expect(res.driver.id).toBe(id)
    }
    const unsupported = createBatchDriver({ profile: profile({ endpoint: "xai" }), apiKey: "sk-test" })
    expect(unsupported).toMatchObject({ ok: false, error: "unsupported_for_batch" })
  })

  it("refuses a missing credential for native and emulated routes", () => {
    expect(createBatchDriver({ profile: profile({ endpoint: "anthropic" }) })).toMatchObject({
      ok: false,
      error: "credential_missing",
    })
    expect(createBatchDriver({ profile: profile({ endpoint: "xai" }), allowEmulation: true })).toMatchObject({
      ok: false,
      error: "credential_missing",
    })
  })

  it("validates the text subset the emulation can carry and converts text messages", () => {
    expect(() => validateEmulationRequest(request("ok"))).not.toThrow()
    expect(() =>
      validateEmulationRequest(
        request("blocks", {
          system: [{ type: "text", text: "be terse" }],
          messages: [
            { role: "assistant", content: [{ type: "text", text: "prior" }] },
            { role: "user", content: [{ type: "text", text: "now" }] },
          ],
        }),
      ),
    ).not.toThrow()
    expect(() => validateEmulationRequest(request("tools", { tools: [{ name: "search" }] }))).toThrow(BatchValidationError)
    expect(() => validateEmulationRequest(request("choice", { tool_choice: { type: "auto" } }))).toThrow(BatchValidationError)
    expect(() => validateEmulationRequest(request("stop", { stop_sequences: ["x"] }))).toThrow(BatchValidationError)
    expect(() =>
      validateEmulationRequest(
        request("image", {
          messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "x" } }] }],
        }),
      ),
    ).toThrow(BatchValidationError)
    expect(() =>
      validateEmulationRequest(request("role", { messages: [{ role: "system", content: "nope" }] })),
    ).toThrow(BatchValidationError)
    expect(bodyToMessages(request("x", { system: "sys" }).body)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hello x" },
    ])
  })

  describe("emulation driver", () => {
    let stateDir: string
    let store: BatchStore
    beforeEach(async () => {
      stateDir = await mkdtemp(join(tmpdir(), "batch-emulation-"))
      store = new BatchStore({ stateDir })
    })
    afterEach(async () => {
      await rm(stateDir, { recursive: true, force: true })
    })

    it("submits asynchronously and finishes in the background", async () => {
      let release!: (value: AnthropicMessage) => void
      const gate = new Promise<AnthropicMessage>(resolve => (release = resolve))
      let finished = 0
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async () => {
          const value = await gate
          finished += 1
          return value
        },
      })
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error(res.message)
      const handle = await res.driver.submit([request("a"), request("b")])
      // submit returned while no item has completed yet.
      expect(finished).toBe(0)
      const statusBefore = await res.driver.status(handle)
      expect(statusBefore.counts.processing).toBe(2)
      release(message("done"))
      await waitFor(async () => finished === 2 && (await store.load(handle.id))?.results.length === 2)
      const status = await res.driver.status(handle)
      expect(status.state).toBe("ended")
      expect(status.counts.succeeded).toBe(2)
      const results: BatchResult[] = []
      for await (const item of res.driver.results(handle)) results.push(item)
      expect(results.map(r => [r.customId, r.outcome]).sort()).toEqual([
        ["a", "succeeded"],
        ["b", "succeeded"],
      ])
    })

    it("rejects tools and non-text content before running any item", async () => {
      let calls = 0
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async () => {
          calls += 1
          return message("x")
        },
      })
      if (!res.ok) throw new Error(res.message)
      await expect(res.driver.submit([request("t", { tools: [{ name: "search" }] })])).rejects.toThrow(BatchValidationError)
      await expect(
        res.driver.submit([
          request("i", {
            messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "x" } }] }],
          }),
        ]),
      ).rejects.toThrow(BatchValidationError)
      expect(calls).toBe(0)
    })


    it("cancel stops in-flight workers from appending late results", async () => {
      let started = 0
      let release!: (value: AnthropicMessage) => void
      const gate = new Promise<AnthropicMessage>(resolve => (release = resolve))
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async () => {
          started += 1
          return gate
        },
      })
      if (!res.ok) throw new Error(res.message)
      const requests = Array.from({ length: 6 }, (_, i) => request(`r${i}`))
      const handle = await res.driver.submit(requests)
      await waitFor(() => started === 4)
      await res.driver.cancel(handle)
      release(message("late"))
      await new Promise(resolve => setTimeout(resolve, 50))
      const record = await store.load(handle.id)
      expect(record?.results).toHaveLength(6)
      expect(record?.results.every(result => result.outcome === "canceled")).toBe(true)
      expect(started).toBe(4)
    })

    it("serializes cancel with a worker that already passed its cancellation check", async () => {
      let releaseComplete!: (value: AnthropicMessage) => void
      const completeGate = new Promise<AnthropicMessage>(resolve => (releaseComplete = resolve))
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: () => completeGate,
      })
      if (!res.ok) throw new Error(res.message)
      // Hold the worker inside its append, past the cancellation check, and run
      // cancel concurrently: the append wins and the item never flips canceled.
      const originalAppend = store.appendResults.bind(store)
      let appendStarted!: () => void
      const startedAppend = new Promise<void>(resolve => (appendStarted = resolve))
      let releaseAppend!: () => void
      const appendGate = new Promise<void>(resolve => (releaseAppend = resolve))
      let appends = 0
      vi.spyOn(store, "appendResults").mockImplementation(async (id, results) => {
        if (results.length > 0) appends += 1
        appendStarted()
        await appendGate
        return originalAppend(id, results)
      })
      const handle = await res.driver.submit([request("only")])
      releaseComplete(message("done"))
      await startedAppend
      const canceling = res.driver.cancel(handle)
      releaseAppend()
      await canceling
      const record = await store.load(handle.id)
      expect(record?.results.map(result => [result.customId, result.outcome])).toEqual([
        ["only", "succeeded"],
      ])
      // One append only: cancel saw the landed result and recorded no canceled one.
      expect(appends).toBe(1)
    })

    it("aborts a run without recording results, leaving the batch resumable", async () => {
      let started = 0
      let release!: (value: AnthropicMessage) => void
      const gate = new Promise<AnthropicMessage>(resolve => (release = resolve))
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async () => {
          started += 1
          return gate
        },
      })
      if (!res.ok) throw new Error(res.message)
      const handle = await res.driver.submit([request("a"), request("b")])
      await waitFor(() => started === 2)
      let aborted = false
      const aborting = (res.driver as ResumableBatchDriver).abort!(handle).then(() => {
        aborted = true
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      // Still waiting for the in-flight completions.
      expect(aborted).toBe(false)
      release(message("late"))
      await aborting
      expect(aborted).toBe(true)
      const record = await store.load(handle.id)
      expect(record?.results ?? []).toHaveLength(0)
      // Nothing recorded, so the batch is unfinished and a resume continues it.
      expect((await res.driver.status(handle)).state).toBe("in_progress")
    })

    it("abortAll stops every run of the driver and waits for in-flight work", async () => {
      let started = 0
      let release!: (value: AnthropicMessage) => void
      const gate = new Promise<AnthropicMessage>(resolve => (release = resolve))
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async () => {
          started += 1
          return gate
        },
      })
      if (!res.ok) throw new Error(res.message)
      const driver = res.driver as ResumableBatchDriver
      const first = await driver.submit([request("a")])
      const second = await driver.submit([request("b")])
      await waitFor(() => started === 2)
      let aborted = false
      const aborting = driver.abortAll!().then(() => {
        aborted = true
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(aborted).toBe(false)
      release(message("late"))
      await aborting
      expect(aborted).toBe(true)
      expect((await store.load(first.id))?.results ?? []).toHaveLength(0)
      expect((await store.load(second.id))?.results ?? []).toHaveLength(0)
    })

    it("resumes an interrupted emulated batch after a restart", async () => {
      const first = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: () => new Promise<never>(() => undefined),
      })
      if (!first.ok) throw new Error(first.message)
      const crashed = first.driver as ResumableBatchDriver
      // Persist the handle and requests as submit() does, without running them.
      const handle: BatchHandle = {
        version: 1,
        id: newBatchId(),
        driver: "local-queue",
        provider: { batchIds: [] },
        createdAt: new Date().toISOString(),
        requestCount: 2,
        customIds: ["a", "b"],
        models: ["m"],
      }
      await store.create(handle, [request("a"), request("b")])
      expect(await crashed.status(handle)).toMatchObject({ state: "in_progress", counts: { processing: 2 } })

      const second = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        emulationComplete: async body => message(`ok ${body.messages[0]?.content}`),
      })
      if (!second.ok) throw new Error(second.message)
      const resumed = second.driver as ResumableBatchDriver
      expect(typeof resumed.resume).toBe("function")
      await resumed.resume!(handle)
      const status = await resumed.status(handle)
      expect(status.state).toBe("ended")
      expect(status.counts.succeeded).toBe(2)
      const results: BatchResult[] = []
      for await (const item of resumed.results(handle)) results.push(item)
      expect(results).toHaveLength(2)
    })

    it("runs through completeModel with the plain-text messages by default", async () => {
      const calls: Array<{ url: string; body: Record<string, unknown> }> = []
      const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return Response.json({
          model: "m",
          choices: [{ message: { content: "hi" } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        })
      }) as typeof fetch
      const res = createBatchDriver({
        profile: profile(),
        apiKey: "sk-test",
        allowEmulation: true,
        store,
        fetch: fakeFetch,
      })
      if (!res.ok) throw new Error(res.message)
      const handle = await res.driver.submit([request("a", { system: "be terse" })])
      await waitFor(async () => (await store.load(handle.id))?.results.length === 1)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe("https://api.x.ai/v1/chat/completions")
      expect(calls[0]!.body).toMatchObject({
        model: "m",
        max_tokens: 32,
        messages: [
          { role: "system", content: "be terse" },
          { role: "user", content: "hello a" },
        ],
      })
    })
  })
})
