import { describe, expect, it } from "vitest"
import {
  batchHandleSchema,
  collectResults,
  geminiBatchDriver,
  mistralBatchDriver,
  openaiBatchDriver,
  type BatchRequest,
} from "../../index.js"
import { fakeFetch } from "./fake-fetch.js"

const API_KEY = "fixture"
function item(customId: string, model = "example", overrides?: Partial<BatchRequest["body"]>): BatchRequest {
  return { customId, body: {
    model,
    max_tokens: 32,
    messages: [{ role: "user", content: "Return OK." }],
    ...overrides,
  } }
}

const completion = {
  status_code: 200,
  body: {
    model: "example",
    choices: [{ finish_reason: "stop", message: { content: "OK" } }],
    usage: { prompt_tokens: 11, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } },
  },
}

describe("OpenAI batch driver", () => {
  it("uploads JSONL, attaches output retention, and retrieves successes and expiry errors after restart", async () => {
    const { fetch, calls } = fakeFetch((url, init) => {
      if (url.endsWith("/v1/files")) return { body: { id: "input" } }
      if (url.endsWith("/v1/batches")) return { body: { id: "job", status: "validating", created_at: 1700000000 } }
      if (url.endsWith("/v1/batches/job/cancel")) return { body: { id: "job", status: "cancelling" } }
      if (url.endsWith("/job")) return { body: {
        id: "job", status: "expired", output_file_id: "ok", error_file_id: "fail",
        request_counts: { total: 3, completed: 1, failed: 1 },
      } }
      if (url.endsWith("/ok/content")) return { text: JSON.stringify({ custom_id: "b", response: completion }) }
      if (url.endsWith("/fail/content")) return { text: JSON.stringify({ custom_id: "a", error: { code: "batch_expired", message: "window elapsed" } }) }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`)
    })
    const driver = openaiBatchDriver({ apiKey: API_KEY, fetch, outputExpiresAfterSeconds: 3600 })
    const handle = await driver.submit([item("a"), item("b"), item("missing")])
    const form = calls[0]?.init?.body as FormData
    expect(form.get("purpose")).toBe("batch")
    const file = form.get("file") as Blob
    const lines: unknown[] = (await file.text()).trim().split("\n").map(line => JSON.parse(line))
    expect(lines[0]).toMatchObject({
      custom_id: "a", method: "POST", url: "/v1/chat/completions",
      body: { model: "example", max_completion_tokens: 32 },
    })
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({
      input_file_id: "input", completion_window: "24h", output_expires_after: { anchor: "created_at", seconds: 3600 },
    })
    const restored = batchHandleSchema.parse(JSON.parse(JSON.stringify(handle)))
    const restarted = openaiBatchDriver({ apiKey: API_KEY, fetch })
    expect(await restarted.status(restored)).toMatchObject({ status: "completed", counts: { succeeded: 1, expired: 1 } })
    const results = await collectResults(restarted, restored)
    expect(results.get("b")).toMatchObject({ outcome: "succeeded", message: {
      usage: { input_tokens: 8, cache_read_input_tokens: 3, output_tokens: 2 },
    } })
    expect(results.get("a")?.outcome).toBe("expired")
    expect(results.get("missing")?.outcome).toBe("expired")
    await restarted.cancel(restored)
    expect(calls.at(-1)?.init?.method).toBe("POST")
  })

  it("validates the full input before uploading", async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 500 }))
    const driver = openaiBatchDriver({ apiKey: API_KEY, fetch })
    await expect(driver.submit([item("a"), item("b", "example", { tools: [{ name: "tool" }] })]))
      .rejects.toThrow("uses tools")
    await expect(driver.submit([item("a")], { webhookUrl: "https://example.com/hook" })).rejects.toThrow("webhook")
    expect(calls).toHaveLength(0)
  })
})

describe("Gemini batch driver", () => {
  const response = {
    modelVersion: "example",
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hidden", thought: true }, { text: "OK" }] } }],
    usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, thoughtsTokenCount: 5, cachedContentTokenCount: 1 },
  }

  it("translates text and JSON schema and reads nested inline results by key", async () => {
    const { fetch, calls } = fakeFetch(url => {
      if (url.endsWith(":batchGenerateContent")) return { body: { name: "batches/job" } }
      if (url.endsWith(":cancel")) return { body: {} }
      return { body: {
        name: "batches/job",
        done: true,
        metadata: { state: "BATCH_STATE_SUCCEEDED", batchStats: { requestCount: "2", successfulRequestCount: "1", failedRequestCount: "1" } },
        response: { inlinedResponses: { inlinedResponses: [
          { metadata: { key: "b" }, response },
          { metadata: { key: "a" }, error: { code: 3, message: "invalid" } },
        ] } },
      } }
    })
    const driver = geminiBatchDriver({ apiKey: API_KEY, fetch, inputMode: "inline" })
    const handle = await driver.submit([
      item("a", "example", { output_config: { format: { type: "json_schema", schema: { type: "object" } } } }),
      item("b"),
    ])
    const create = JSON.parse(String(calls[0]?.init?.body))
    expect(create.batch.input_config.requests.requests[0]).toMatchObject({
      metadata: { key: "a" },
      request: { generationConfig: { maxOutputTokens: 32, responseMimeType: "application/json", responseJsonSchema: { type: "object" } } },
    })
    expect(new Headers(calls[0]?.init?.headers).get("x-goog-api-key")).toBe(API_KEY)
    expect(await driver.status(handle)).toMatchObject({ status: "completed", counts: { processing: 0, succeeded: 1, errored: 1 } })
    const results = await collectResults(driver, handle)
    expect(results.get("b")?.message).toMatchObject({
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 1 },
    })
    expect(results.get("a")?.error?.type).toBe("gemini_3")
    await driver.cancel(handle)
    expect(calls.at(-1)?.init?.method).toBe("POST")
  })

  it("uploads a keyed file without forwarding the API key to the resumable upload URL", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith("/upload/v1beta/files")) {
        return new Response(null, { headers: { "x-goog-upload-url": "https://example.test/upload/session" } })
      }
      if (url.endsWith("/upload/session")) return Response.json({ file: { name: "files/input" } })
      if (url.endsWith(":batchGenerateContent")) return Response.json({ name: "batches/job" })
      if (url.includes("output:download")) return new Response(JSON.stringify({ key: "a", response }))
      return Response.json({
        name: "batches/job", metadata: { state: "JOB_STATE_SUCCEEDED" },
        response: { responsesFile: "files/output" },
      })
    }
    const driver = geminiBatchDriver({ apiKey: API_KEY, fetch: fetcher, inputMode: "file", baseUrl: "https://example.test" })
    const handle = await driver.submit([item("a")])
    expect(new Headers(calls[1]?.init?.headers).has("x-goog-api-key")).toBe(false)
    expect(JSON.parse(await (calls[1]?.init?.body as Blob).text())).toMatchObject({ key: "a" })
    expect(JSON.parse(String(calls[2]?.init?.body)).batch.input_config).toEqual({ file_name: "files/input" })
    expect((await collectResults(driver, handle)).get("a")?.outcome).toBe("succeeded")
  })
})

describe("Mistral batch driver", () => {
  it("uses inline input and returns inline results with the configured completion window", async () => {
    const { fetch, calls } = fakeFetch(url => {
      if (url.endsWith("/v1/batch/jobs")) return { body: { id: "job", status: "QUEUED", created_at: 1700000000 } }
      if (url.endsWith("?inline=true")) return { body: {
        id: "job", status: "SUCCESS", outputs: [{ custom_id: "a", response: completion }],
      } }
      return { body: { id: "job", status: "SUCCESS", total_requests: 1, succeeded_requests: 1 } }
    })
    const driver = mistralBatchDriver({ apiKey: API_KEY, fetch, timeoutHours: 3 })
    const handle = await driver.submit([item("a")])
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      model: "example", endpoint: "/v1/chat/completions", timeout_hours: 3,
      requests: [{ custom_id: "a", body: { max_tokens: 32 } }],
    })
    expect(Date.parse(handle.expiresAt ?? "") - Date.parse(handle.createdAt)).toBe(10_800_000)
    expect(await driver.status(handle)).toMatchObject({ status: "completed", counts: { succeeded: 1 } })
    expect((await collectResults(driver, handle)).get("a")?.outcome).toBe("succeeded")
  })

  it("supports file input and marks missing items as expired on a timeout", async () => {
    const { fetch, calls } = fakeFetch(url => {
      if (url.endsWith("/v1/files")) return { body: { id: "input" } }
      if (url.endsWith("/v1/batch/jobs")) return { body: { id: "job", status: "QUEUED" } }
      if (url.endsWith("/success/content")) return { text: JSON.stringify({ custom_id: "a", response: completion }) }
      return { body: { id: "job", status: "TIMEOUT_EXCEEDED", output_file: "success", total_requests: 2, succeeded_requests: 1 } }
    })
    const driver = mistralBatchDriver({ apiKey: API_KEY, fetch, inputMode: "file" })
    const handle = await driver.submit([item("a"), item("b")])
    expect(JSON.parse(String(calls[1]?.init?.body)).input_files).toEqual(["input"])
    expect(await driver.status(handle)).toMatchObject({ status: "completed", counts: { succeeded: 1, expired: 1 } })
    expect((await collectResults(driver, handle)).get("b")?.outcome).toBe("expired")
  })

  it("retrieves inline item errors from a terminal failed job", async () => {
    const { fetch } = fakeFetch(url => {
      if (url.endsWith("/v1/batch/jobs")) return { body: { id: "job", status: "QUEUED" } }
      if (url.endsWith("?inline=true")) return { body: {
        id: "job", status: "FAILED", outputs: [{
          custom_id: "a", response: { status_code: 422 }, error: { code: "invalid_request", message: "Invalid input" },
        }],
      } }
      return { body: { id: "job", status: "FAILED", total_requests: 1, failed_requests: 1, outputs: [] } }
    })
    const driver = mistralBatchDriver({ apiKey: API_KEY, fetch })
    const results = await collectResults(driver, await driver.submit([item("a")]))
    expect(results.get("a")).toMatchObject({ outcome: "errored", error: { type: "invalid_request" } })
  })

  it("rejects mixed models before any provider I/O", async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 500 }))
    await expect(mistralBatchDriver({ apiKey: API_KEY, fetch }).submit([item("a", "m1"), item("b", "m2")]))
      .rejects.toThrow("same model")
    expect(calls).toHaveLength(0)
  })
})
