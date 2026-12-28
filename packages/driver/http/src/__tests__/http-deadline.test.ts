/**
 * One call, one deadline — and this driver owns it. A server that accepts the
 * connection and never answers is stopped at the call's ceiling, and its caller gets
 * an error naming the tool, the delay, and what the request was doing when it was
 * stopped. A tool that declares its own ceiling is not cut, a cancel stays a cancel,
 * and a call nobody bounded takes the documented long default rather than a short one.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { runTool, type ExecuteArgs } from "@agentproto/driver"
import { defineHttpDriver, DEFAULT_HTTP_CALL_TIMEOUT_MS } from "../index.js"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function tool(id: string, timeoutMs?: number) {
  return defineTool({
    id,
    description: "calls an endpoint",
    inputSchema: z.object({}),
    outputSchema: z.string(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
}

function driver(opts?: { timeoutOverrideMs?: number }) {
  return defineHttpDriver({
    id: "test-http",
    name: "test http",
    description: "calls an endpoint",
    kind: "http",
    baseUrl: "https://api.test",
    ...(opts?.timeoutOverrideMs !== undefined ? { timeoutOverrideMs: opts.timeoutOverrideMs } : {}),
    implements: [
      {
        tool: "./tools/web-like/TOOL.md",
        version: "^1",
        metadata: { http: { endpoint: "/answer", method: "POST" } },
      },
    ],
  })
}

function executeArgs(provider: ReturnType<typeof driver>, extra?: Partial<ExecuteArgs>): ExecuteArgs {
  return {
    input: {},
    context: {},
    driverCtx: {
      secrets: {},
      authState: "authed",
      providerId: provider.id,
      driverKind: "http",
      implementsEntry: provider.implements[0]!,
    },
    signal: new AbortController().signal,
    ...extra,
  }
}

/** A server that accepts the connection and never answers, but honours the abort. */
function hangingFetch(state: { aborted: boolean }): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      const onAbort = () => {
        state.aborted = true
        reject(new DOMException("The operation was aborted.", "AbortError"))
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
    })) as unknown as typeof fetch
}

/** A server that answers with headers and then stalls the body, honouring the abort. */
function stallingBodyFetch(state: { aborted: boolean }): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal
    const text = () =>
      new Promise<string>((_resolve, reject) => {
        const onAbort = () => {
          state.aborted = true
          reject(new DOMException("The operation was aborted.", "AbortError"))
        }
        if (signal?.aborted) onAbort()
        else signal?.addEventListener("abort", onAbort, { once: true })
      })
    return Promise.resolve({
      status: 200,
      headers: new Headers({ "content-type": "text/plain" }),
      text,
    } as unknown as Response)
  }) as unknown as typeof fetch
}

/** A server that answers at once. */
function answeringFetch(body: string): typeof fetch {
  return (() =>
    Promise.resolve({
      status: 200,
      headers: new Headers({ "content-type": "text/plain" }),
      text: async () => body,
    } as unknown as Response)) as unknown as typeof fetch
}

describe("defineHttpDriver — the call's ceiling", () => {
  it("stops a call that never answers, naming the tool, the delay and the fact that the server said nothing", async () => {
    const state = { aborted: false }
    globalThis.fetch = hangingFetch(state)
    const provider = driver()
    const execute = provider.execute["web-like"] as (a: ExecuteArgs) => Promise<unknown>
    const started = Date.now()
    const failure = await execute(executeArgs(provider, { deadlineMs: 300 })).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("tool 'web-like' timed out after 300 ms")
    expect((failure as Error).message).toContain("the server, which had not answered")
    expect((failure as Error).message).toContain("declare 'timeout_ms' on the tool to let it run longer")
    expect(Date.now() - started).toBeLessThan(3_000)
    // The driver stops the request itself: the fetch saw its signal abort.
    expect(state.aborted).toBe(true)
  }, 20_000)

  it("says which answer it was reading when the body stalled", async () => {
    const state = { aborted: false }
    globalThis.fetch = stallingBodyFetch(state)
    const provider = driver()
    const execute = provider.execute["web-like"] as (a: ExecuteArgs) => Promise<unknown>
    const failure = await execute(executeArgs(provider, { deadlineMs: 300 })).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("reading the body of its HTTP 200 answer")
    expect(state.aborted).toBe(true)
  }, 20_000)

  it("applies its own timeoutOverrideMs when the call carries no deadline", async () => {
    const state = { aborted: false }
    globalThis.fetch = hangingFetch(state)
    const provider = driver({ timeoutOverrideMs: 300 })
    const execute = provider.execute["web-like"] as (a: ExecuteArgs) => Promise<unknown>
    const started = Date.now()
    const failure = await execute(executeArgs(provider)).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("timed out after 300 ms")
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 20_000)

  it("documents a default at the long order, so an undeclared call is never cut mid-work", () => {
    // AIP-53 asks for a documented host default of at least a minute. It sits at the
    // long end because this driver cannot see the work behind a call nobody bounded,
    // and matches the CLI driver's default so both read the same.
    expect(DEFAULT_HTTP_CALL_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000)
    expect(DEFAULT_HTTP_CALL_TIMEOUT_MS).toBe(30 * 60_000)
  })
})

describe("defineHttpDriver — called through runTool", () => {
  it("does not cut a call that declares no ceiling", async () => {
    globalThis.fetch = answeringFetch("ok")
    const output = await runTool({
      tool: tool("web-like"),
      candidates: [driver()],
      input: {},
    })
    expect(output).toBe("ok")
  }, 20_000)

  it("stops a call at the ceiling its tool declares", async () => {
    globalThis.fetch = hangingFetch({ aborted: false })
    const failure = await runTool({
      tool: tool("web-like", 300),
      candidates: [driver()],
      input: {},
    }).catch((err: Error) => err)
    expect((failure as Error).message).toContain("timed out after 300 ms")
  }, 20_000)

  it("reports a cancel as a cancel, not as a timeout", async () => {
    globalThis.fetch = hangingFetch({ aborted: false })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const failure = await runTool({
      tool: tool("web-like", 10_000),
      candidates: [driver()],
      input: {},
      signal: controller.signal,
    }).catch((err: Error) => err)
    expect((failure as Error).message).not.toContain("timed out")
    expect((failure as Error & { code?: string }).code).not.toBe("timeout")
  }, 20_000)
})
