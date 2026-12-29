/**
 * Tests for `@agentproto/app-client` (`../index.ts`): envelope unwrapping,
 * host passthrough, bridge→standalone downgrade on the first `callTool`
 * (network failure and 404/non-JSON), a confirmed bridge staying a bridge,
 * and standalone handler dispatch. Every case is hermetic — `fetch` and
 * `window.McpApp` are stubbed/removed per test, no network or daemon
 * involved.
 */

import { afterEach, describe, expect, it, vi } from "vitest"

import { connectMcpApp, McpResultTruncatedError, McpToolError, isRetryableStatus, parseToolResult, ToolError, type McpAppBridge } from "../index.js"

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.McpApp
})

describe("host mode", () => {
  function stubHost(bridge: Partial<McpAppBridge>): void {
    window.McpApp = {
      connect: () => Promise.resolve(bridge as McpAppBridge),
    }
  }

  it("uses window.McpApp directly and reports mode 'host'", async () => {
    stubHost({ callTool: () => Promise.resolve({ structuredContent: { ok: true } }) })
    const conn = await connectMcpApp()
    expect(conn.mode).toBe("host")
  })

  it("unwraps structuredContent", async () => {
    stubHost({ callTool: () => Promise.resolve({ structuredContent: { count: 3 } }) })
    const conn = await connectMcpApp()
    const result = await conn.callTool<{ count: number }>("get-count")
    expect(result).toEqual({ count: 3 })
  })

  it("JSON-parses a single text content block when parseable", async () => {
    stubHost({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: '{"a":1}' }] }),
    })
    const conn = await connectMcpApp()
    const result = await conn.callTool<{ a: number }>("get-a")
    expect(result).toEqual({ a: 1 })
  })

  it("opens the envelope the daemon's app tool route puts around a tool's own result", async () => {
    const inner = { content: [{ type: "text", text: '{"appRunId":"run_1"}' }] }
    stubHost({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: JSON.stringify(inner) }] }),
    })
    const conn = await connectMcpApp()
    expect(await conn.callTool<{ appRunId: string }>("app_run")).toEqual({ appRunId: "run_1" })
  })

  it("rejects when the inner envelope is the error", async () => {
    const inner = { isError: true, content: [{ type: "text", text: "no such app" }] }
    stubHost({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: JSON.stringify(inner) }] }),
    })
    const conn = await connectMcpApp()
    await expect(conn.callTool("app_run")).rejects.toMatchObject({ name: "McpToolError" })
  })

  it("leaves data that merely has a content field alone", async () => {
    const data = { content: [{ kind: "note" }], count: 1 }
    stubHost({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: JSON.stringify(data) }] }),
    })
    const conn = await connectMcpApp()
    expect(await conn.callTool("get-note")).toEqual(data)
  })

  // Existing apps open the envelopes themselves. Two forms are in use: a loop
  // that opens while the value is a text envelope, and a one-shot "open it only
  // if it still is one". Both must give the same data whether `callTool` hands
  // them the data (now) or one more envelope (before), on a host that adds one
  // wrap (panel, `app serve`) or two (the daemon-served page).
  it("keeps apps that open envelopes themselves working", async () => {
    const data = { appRunId: "run_1" }
    const wrap = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
    const loop = (value: unknown): unknown => {
      let cur = value
      while (isRecordWithText(cur)) cur = JSON.parse(cur.content[0]!.text)
      return cur
    }
    const once = (value: unknown): unknown => (isRecordWithText(value) ? JSON.parse(value.content[0]!.text) : value)
    for (const host of [wrap(data), wrap(wrap(data))]) {
      stubHost({ callTool: () => Promise.resolve(host) })
      const conn = await connectMcpApp()
      const got = await conn.callTool("app_run")
      expect(loop(got)).toEqual(data)
      expect(once(got)).toEqual(data)
    }
  })

  it("falls back to the raw text when the text content isn't JSON", async () => {
    stubHost({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: "plain text" }] }),
    })
    const conn = await connectMcpApp()
    const result = await conn.callTool<string>("get-text")
    expect(result).toBe("plain text")
  })

  it("resolves {} when there's no content at all", async () => {
    stubHost({ callTool: () => Promise.resolve({}) })
    const conn = await connectMcpApp()
    const result = await conn.callTool<Record<string, unknown>>("noop")
    expect(result).toEqual({})
  })

  it("rejects with McpToolError carrying the concatenated text detail on isError", async () => {
    stubHost({
      callTool: () =>
        Promise.resolve({
          isError: true,
          content: [
            { type: "text", text: "line one" },
            { type: "text", text: "line two" },
          ],
        }),
    })
    const conn = await connectMcpApp()
    await expect(conn.callTool("boom")).rejects.toMatchObject({
      name: "McpToolError",
      toolName: "boom",
      mode: "host",
      detail: "line one\nline two",
    })
  })

  it("rejects with a ToolError (and McpToolError) carrying the tool's code", async () => {
    const detail = JSON.stringify({ error: { code: "clip_not_played", message: "Play it first" } })
    stubHost({ callTool: () => Promise.resolve({ isError: true, content: [{ type: "text", text: detail }] }) })
    const conn = await connectMcpApp()
    const err = await conn.callTool("clip").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ToolError)
    expect(err).toBeInstanceOf(McpToolError)
    expect(err).toMatchObject({ name: "McpToolError", code: "clip_not_played", retryable: false, detail })
    expect((err as ToolError).status).toBeUndefined()
  })

  it("gives a McpToolError the code tool_error when the detail has none", async () => {
    stubHost({ callTool: () => Promise.resolve({ isError: true, content: [{ type: "text", text: "plain" }] }) })
    const conn = await connectMcpApp()
    await expect(conn.callTool("x")).rejects.toMatchObject({ code: "tool_error" })
  })

  it("rejects with McpResultTruncatedError when the daemon sends its over-cap marker as an error", async () => {
    const marker = { truncated: true, totalBytes: 104_812, hint: "use limit/cursor/fields" }
    stubHost({
      callTool: () => Promise.resolve({ isError: true, content: [{ type: "text", text: JSON.stringify(marker) }] }),
    })
    const conn = await connectMcpApp()
    const err = await conn.callTool("app_list").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(McpResultTruncatedError)
    expect(err).toBeInstanceOf(McpToolError)
    expect(err).toMatchObject({ toolName: "app_list", totalBytes: 104_812, hint: "use limit/cursor/fields" })
  })

  it("rejects with McpResultTruncatedError on an older daemon's SUCCESSFUL marker, never resolving it as data", async () => {
    const marker = { truncated: true, totalBytes: 104_812, hint: "use limit/cursor/fields" }
    stubHost({ callTool: () => Promise.resolve({ content: [{ type: "text", text: JSON.stringify(marker) }] }) })
    const conn = await connectMcpApp()
    await expect(conn.callTool("app_list")).rejects.toBeInstanceOf(McpResultTruncatedError)
  })

  it("still resolves a first-page envelope that only carries a partial flag", async () => {
    const page = { items: [{ id: 1 }], total: 80, truncated: true, nextCursor: "abc" }
    stubHost({ callTool: () => Promise.resolve({ content: [{ type: "text", text: JSON.stringify(page) }] }) })
    const conn = await connectMcpApp()
    await expect(conn.callTool("task_list")).resolves.toEqual(page)
  })

  it("delegates updateModelContext/openLink/onTeardown to the host bridge", async () => {
    const updateModelContext = vi.fn().mockResolvedValue(undefined)
    const openLink = vi.fn().mockResolvedValue(undefined)
    const onTeardown = vi.fn()
    stubHost({ callTool: () => Promise.resolve({}), updateModelContext, openLink, onTeardown })
    const conn = await connectMcpApp()

    await conn.updateModelContext({ foo: "bar" })
    await conn.openLink("https://example.com")
    const cb = () => {}
    conn.onTeardown(cb)

    expect(updateModelContext).toHaveBeenCalledWith({ foo: "bar" })
    expect(openLink).toHaveBeenCalledWith("https://example.com")
    expect(onTeardown).toHaveBeenCalledWith(cb)
  })
})

describe("bridge → standalone downgrade", () => {
  it("starts in bridge mode when window.McpApp is absent", async () => {
    const conn = await connectMcpApp()
    expect(conn.mode).toBe("bridge")
  })

  it("downgrades to standalone on a network failure and replays the call", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection refused")))
    const handler = vi.fn().mockResolvedValue({ ok: true })
    const modeChanges: string[] = []

    const conn = await connectMcpApp({ standaloneTools: { "do-thing": handler } })
    conn.onModeChange((mode) => modeChanges.push(mode))

    const result = await conn.callTool("do-thing", { x: 1 })

    expect(result).toEqual({ ok: true })
    expect(handler).toHaveBeenCalledWith({ x: 1 })
    expect(conn.mode).toBe("standalone")
    expect(modeChanges).toEqual(["standalone"])
  })

  it("downgrades to standalone on a 404 from the bridge route", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not found", { status: 404 })))
    const handler = vi.fn().mockResolvedValue("fallback")
    const conn = await connectMcpApp({ standaloneTools: { "do-thing": handler } })

    const result = await conn.callTool("do-thing")

    expect(result).toBe("fallback")
    expect(conn.mode).toBe("standalone")
  })

  it("downgrades to standalone on a non-JSON response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("<html>not the bridge</html>", { status: 200 })),
    )
    const handler = vi.fn().mockResolvedValue("fallback")
    const conn = await connectMcpApp({ standaloneTools: { "do-thing": handler } })

    const result = await conn.callTool("do-thing")

    expect(result).toBe("fallback")
    expect(conn.mode).toBe("standalone")
  })

  it("rejects with McpToolError when no standalone handler is registered", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("refused")))
    const conn = await connectMcpApp()

    await expect(conn.callTool("missing-tool")).rejects.toMatchObject({
      name: "McpToolError",
      toolName: "missing-tool",
      mode: "standalone",
    })
  })

  it("stays in bridge mode after a successful first call, and unwraps the envelope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ structuredContent: { count: 5 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const conn = await connectMcpApp()

    const result = await conn.callTool<{ count: number }>("get-count")

    expect(result).toEqual({ count: 5 })
    expect(conn.mode).toBe("bridge")
    expect(fetchMock).toHaveBeenCalledWith(
      "/__agentproto/tool-call",
      expect.objectContaining({
        method: "POST",
        body: expect.stringMatching(/^\{"name":"get-count","args":\{\},"requestId":"[0-9a-f]{32}"\}$/),
      }),
    )
  })

  it("mints one requestId per call, outside the arguments: two calls carry two ids", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ structuredContent: {} }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const conn = await connectMcpApp()
    await conn.callTool("get-count", { a: 1 })
    await conn.callTool("get-count", { a: 1 })
    const bodies = fetchMock.mock.calls.map(c => JSON.parse((c[1] as { body: string }).body) as { args: unknown; requestId: string })
    expect(bodies[0]!.args).toEqual({ a: 1 })
    expect(bodies[0]!.requestId).toMatch(/^[0-9a-f]{32}$/)
    expect(bodies[0]!.requestId).not.toBe(bodies[1]!.requestId)
  })

  it("uses a custom bridgeRoute when given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const conn = await connectMcpApp({ bridgeRoute: "/custom/route" })

    await conn.callTool("noop")

    expect(fetchMock).toHaveBeenCalledWith("/custom/route", expect.anything())
  })

  it("throws (does not re-downgrade) when a confirmed bridge later 404s", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
    vi.stubGlobal("fetch", fetchMock)
    const conn = await connectMcpApp()

    await conn.callTool("first")
    expect(conn.mode).toBe("bridge")

    await expect(conn.callTool("second")).rejects.toMatchObject({ name: "McpToolError", mode: "bridge" })
    expect(conn.mode).toBe("bridge")
  })

  it("throws McpToolError for a real bridge failure (non-404 error status) without downgrading", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "daemon_unreachable", message: "could not reach daemon" }), {
        status: 502,
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const conn = await connectMcpApp()

    await expect(conn.callTool("some-tool")).rejects.toMatchObject({
      name: "McpToolError",
      mode: "bridge",
      detail: "could not reach daemon",
    })
    expect(conn.mode).toBe("bridge")
  })

  it("sets status and retryable on a 5xx bridge failure, not on a 4xx", async () => {
    const fail = (status: number) =>
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "x", message: "down" }), { status }))
    vi.stubGlobal("fetch", fail(502))
    const err502 = await (await connectMcpApp()).callTool("t").catch((e: unknown) => e)
    expect(err502).toBeInstanceOf(ToolError)
    expect(err502).toMatchObject({ status: 502, retryable: true, detail: "down" })
    vi.stubGlobal("fetch", fail(400))
    const err400 = await (await connectMcpApp()).callTool("t").catch((e: unknown) => e)
    expect(err400).toMatchObject({ status: 400, retryable: false })
  })

  it("keeps the code and payload retryable of a bridge failure body", async () => {
    const body = { error: "rate_limited", message: "slow down", retryable: true }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 400 })))
    const err = await (await connectMcpApp()).callTool("t").catch((e: unknown) => e)
    expect(err).toMatchObject({ code: "rate_limited", retryable: true, status: 400, detail: "slow down" })
  })

  it("openLink/onTeardown work without a host (no-op-safe), updateModelContext resolves with no host", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("refused")))
    const conn = await connectMcpApp()

    await expect(conn.updateModelContext({ a: 1 })).resolves.toBeUndefined()
    await expect(conn.openLink("https://example.com")).resolves.toBeUndefined()
    expect(() => conn.onTeardown(() => {})).not.toThrow()
  })
})

describe("McpToolError", () => {
  it("carries toolName, mode, and an optional detail", () => {
    const err = new McpToolError("my-tool", "standalone", "no handler")
    expect(err).toBeInstanceOf(Error)
    expect(err.toolName).toBe("my-tool")
    expect(err.mode).toBe("standalone")
    expect(err.detail).toBe("no handler")
    expect(err.message).toContain("my-tool")
  })
})

describe("callAppTool (cross-app)", () => {
  function stubHost(bridge: Partial<McpAppBridge>): void {
    window.McpApp = { connect: () => Promise.resolve(bridge as McpAppBridge) }
  }

  it("host mode forwards the app id, tool and args to the bridge and unwraps the envelope", async () => {
    const callAppTool = vi.fn(() => Promise.resolve({ structuredContent: { n: 2 } }))
    stubHost({ callAppTool })
    const conn = await connectMcpApp()
    expect(await conn.callAppTool<{ n: number }>("@acme/ledger", "list", { a: 1 })).toEqual({ n: 2 })
    expect(callAppTool).toHaveBeenCalledWith("@acme/ledger", "list", { a: 1 })
  })

  it("host mode with a bridge that has no cross-app call rejects, and never falls back to callTool", async () => {
    const callTool = vi.fn(() => Promise.resolve({}))
    stubHost({ callTool })
    const conn = await connectMcpApp()
    await expect(conn.callAppTool("@acme/ledger", "list")).rejects.toThrow(/no cross-app call/)
    expect(callTool).not.toHaveBeenCalled()
  })

  it("a plain Error from the bridge (an HTTP refusal) is wrapped in McpToolError with its message", async () => {
    stubHost({ callAppTool: () => Promise.reject(new Error("cross-app call refused: not declared")) })
    const conn = await connectMcpApp()
    const err = await conn.callAppTool("@acme/ledger", "list").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(McpToolError)
    expect((err as McpToolError).detail).toBe("cross-app call refused: not declared")
  })

  it("a refusal envelope from the daemon rejects with McpToolError", async () => {
    stubHost({ callAppTool: () => Promise.resolve({ isError: true, content: [{ type: "text", text: "refused" }] }) })
    const conn = await connectMcpApp()
    await expect(conn.callAppTool("@acme/ledger", "list")).rejects.toBeInstanceOf(McpToolError)
  })

  it("standalone mode rejects without sending anything", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)
    const conn = await connectMcpApp()
    await expect(conn.callAppTool("@acme/ledger", "list")).rejects.toThrow(/cross-app calls need/)
    expect(fetchStub).not.toHaveBeenCalled()
  })
})

describe("parseToolResult", () => {
  const text = (t: string) => ({ type: "text", text: t })

  it("returns a non-object value unchanged", () => {
    expect(parseToolResult(null)).toBeNull()
    expect(parseToolResult(undefined)).toBeUndefined()
    expect(parseToolResult("raw")).toBe("raw")
    expect(parseToolResult([1, 2])).toEqual([1, 2])
  })

  it("returns an object without content as is (a bare payload)", () => {
    expect(parseToolResult({ ok: true })).toEqual({ ok: true })
  })

  it("prefers structuredContent over content", () => {
    expect(parseToolResult({ structuredContent: { n: 1 }, content: [text('{"n":2}')] })).toEqual({ n: 1 })
  })

  it("ignores a structuredContent that is not an object", () => {
    expect(parseToolResult({ structuredContent: 3, content: [text('{"n":2}')] })).toEqual({ n: 2 })
  })

  it("parses the first text block as JSON", () => {
    expect(parseToolResult({ content: [text('{"a":1}'), text('{"a":2}')] })).toEqual({ a: 1 })
    expect(parseToolResult({ content: [text("[1,2]")] })).toEqual([1, 2])
  })

  it("accepts a text block with no type", () => {
    expect(parseToolResult({ content: [{ text: '{"a":1}' }] })).toEqual({ a: 1 })
  })

  it("skips non-text blocks to find the text", () => {
    expect(parseToolResult({ content: [{ type: "image", data: "x" }, text('{"a":1}')] })).toEqual({ a: 1 })
  })

  it("returns plain text as a string when it is not JSON", () => {
    expect(parseToolResult({ content: [text("hello")] })).toBe("hello")
  })

  it("unwraps an envelope wrapped inside the text", () => {
    const inner = { structuredContent: { deep: true } }
    expect(parseToolResult({ content: [text(JSON.stringify(inner))] })).toEqual({ deep: true })
    expect(parseToolResult({ content: [text(JSON.stringify({ content: [text('{"x":1}')] }))] })).toEqual({ x: 1 })
  })

  it("throws with the text of an isError result", () => {
    expect(() => parseToolResult({ isError: true, content: [text("boom")] })).toThrow("boom")
  })

  it("throws before reading structuredContent", () => {
    expect(() => parseToolResult({ isError: true, structuredContent: { ok: 1 }, content: [text("nope")] })).toThrow(
      "nope",
    )
  })

  it("reads a nested JSON error message", () => {
    const body = (v: unknown) => ({ isError: true, content: [text(JSON.stringify(v))] })
    expect(() => parseToolResult(body({ error: { code: "x", message: "bad input" } }))).toThrow("bad input")
    expect(() => parseToolResult(body({ error: "plain" }))).toThrow("plain")
    expect(() => parseToolResult(body({ message: "top" }))).toThrow("top")
  })

  it("keeps the whole text when the JSON error has no message", () => {
    expect(() => parseToolResult({ isError: true, content: [text('{"code":1}')] })).toThrow('{"code":1}')
  })

  it("throws a generic message for an isError result without text", () => {
    expect(() => parseToolResult({ isError: true })).toThrow("Tool call failed")
    expect(() => parseToolResult({ isError: true, content: [text("")] })).toThrow("Tool call failed")
  })

  describe("ToolError", () => {
    const fail = (t: string) => {
      try {
        parseToolResult({ isError: true, content: [text(t)] })
      } catch (e) {
        return e as ToolError
      }
      throw new Error("did not throw")
    }

    it("reads code and message from {error:{code,message}}", () => {
      const err = fail(JSON.stringify({ error: { code: "clip_not_played", message: "Play it first" } }))
      expect(err.code).toBe("clip_not_played")
      expect(err.message).toBe("Play it first")
    })

    it("defaults the code to tool_error and the message to the code", () => {
      expect(fail(JSON.stringify({ error: { message: "boom" } })).code).toBe("tool_error")
      const err = fail(JSON.stringify({ error: { code: "only_code" } }))
      expect(err.code).toBe("only_code")
      expect(err.message).toBe("only_code")
    })

    it("uses tool_error for a text that is not a tool error object", () => {
      const err = fail("plain failure")
      expect(err.code).toBe("tool_error")
      expect(err.message).toBe("plain failure")
      expect(fail("").message).toBe("Tool call failed")
    })

    it("is a ToolError and an Error, not retryable, without status", () => {
      const err = fail(JSON.stringify({ error: { code: "x", message: "y" } }))
      expect(err).toBeInstanceOf(ToolError)
      expect(err).toBeInstanceOf(Error)
      expect(err.name).toBe("ToolError")
      expect(err.retryable).toBe(false)
      expect(err.status).toBeUndefined()
    })

    it("forwards error.retryable from the payload", () => {
      expect(fail(JSON.stringify({ error: { code: "rate_limited", message: "slow", retryable: true } })).retryable).toBe(true)
      expect(fail(JSON.stringify({ error: { code: "x", message: "y", retryable: "yes" } })).retryable).toBe(false)
    })

    it("reads the flat daemon error shapes", () => {
      const a = fail(JSON.stringify({ error: "approval_required", message: "Needs approval" }))
      expect([a.code, a.message]).toEqual(["approval_required", "Needs approval"])
      const b = fail(JSON.stringify({ error: "spawn failed", code: "exec_failed" }))
      expect([b.code, b.message]).toEqual(["exec_failed", "spawn failed"])
      const c = fail(JSON.stringify({ error: "not_found", errorCode: "not_found" }))
      expect([c.code, c.message]).toEqual(["not_found", "not_found"])
      expect(fail(JSON.stringify({ error: "plain" })).code).toBe("tool_error")
    })

    it("returns a successful result carrying {error} as data", () => {
      const data = { error: { code: "x", message: "y" } }
      expect(parseToolResult({ content: [text(JSON.stringify(data))] })).toEqual(data)
    })
  })

  it("flags the statuses worth retrying", () => {
    for (const s of [500, 502, 503, 401, 408, 429]) expect(isRetryableStatus(s)).toBe(true)
    for (const s of [200, 400, 403, 404, 409, 422]) expect(isRetryableStatus(s)).toBe(false)
  })

  it("throws for an isError envelope wrapped inside a success", () => {
    const inner = { isError: true, content: [text("inner failure")] }
    expect(() => parseToolResult({ content: [text(JSON.stringify(inner))] })).toThrow("inner failure")
  })

  it("returns an empty result unchanged, never undefined", () => {
    expect(parseToolResult({ content: [] })).toEqual({ content: [] })
    expect(parseToolResult({ content: [{ type: "image", data: "x" }] })).toEqual({
      content: [{ type: "image", data: "x" }],
    })
    expect(parseToolResult({})).toEqual({})
  })

  it("throws McpResultTruncatedError for the over-cap marker, as an error or as a success", () => {
    const marker = JSON.stringify({ truncated: true, totalBytes: 9, hint: "page smaller" })
    expect(() => parseToolResult({ isError: true, content: [text(marker)] })).toThrow(McpResultTruncatedError)
    expect(() => parseToolResult({ content: [text(marker)] })).toThrow(McpResultTruncatedError)
    expect(() => parseToolResult({ content: [text(marker)] }, { toolName: "app_list", mode: "host" })).toThrow(
      /app_list/,
    )
  })
})

function isRecordWithText(value: unknown): value is { content: { text: string }[] } {
  const content = (value as { content?: unknown } | null)?.content
  return Array.isArray(content) && typeof (content[0] as { text?: unknown } | undefined)?.text === "string"
}
