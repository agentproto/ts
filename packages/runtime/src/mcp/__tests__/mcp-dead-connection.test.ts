/**
 * Dead imported-MCP connections (`Not connected`).
 *
 * Symptom: a stdio transport disappears (process/socket killed) while the
 * proxy keeps its `Client` and cached tool list. Every later `tools/call`
 * is forwarded to the dead client and fails with the MCP SDK's exact
 * `Not connected` message, forever, until the daemon restarts — and status
 * still reports `connected` with the old tool count.
 *
 * Root cause: `DEAD_CONNECTION_RE` only matched close/disconnect/socket/401
 * shapes, so `Not connected` (thrown by `Protocol.request` when `_transport`
 * is gone) never dropped the handle. The pool now recognises it, drops the
 * client + cache, coalesces concurrent reconnects into one open, and marks
 * the handle dead on the transport's own `onclose`. Business `isError`
 * results are still returned untouched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"

const openMock = vi.hoisted(() => vi.fn())
vi.mock("../client-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../client-pool.js")>()
  return { ...actual, openMcpClient: openMock }
})

import { McpClientPool } from "../client-pool.js"
import { McpProxyRegistry } from "../proxy.js"
import {
  IMPORTED_MCPS_PATH,
  saveImportedMcps,
  type ImportedMcpEntry,
} from "../imports.js"

function entry(): ImportedMcpEntry {
  return {
    id: "fixture:dead",
    alias: "dead",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      id: "fixture:dead",
      source: "workspace",
      scope: "workspace",
      name: "dead",
      type: "stdio",
      command: "fake-mcp",
    },
  }
}

interface FakeClientOptions {
  listTools?: () => Promise<{ tools: Array<{ name: string; description?: string }> }>
  callTool?: (params: { name: string; arguments?: unknown }) => Promise<unknown>
  readResource?: (params: { uri: string }) => Promise<unknown>
  close?: () => Promise<void>
}

function makeClient(opts: FakeClientOptions = {}) {
  let onToolsChanged: (() => void | Promise<void>) | undefined
  const client = {
    listTools:
      opts.listTools ??
      (async () => ({ tools: [{ name: "t", description: "t" }] })),
    callTool:
      opts.callTool ??
      (async () => ({ content: [{ type: "text", text: "ok" }] })),
    readResource:
      opts.readResource ??
      (async () => ({ contents: [{ uri: "ui://x", text: "x" }] })),
    // `resources/read` goes through `request`, so a question there can be seen and refused.
    request: (req: { params: { uri: string } }) =>
      (opts.readResource ?? (async () => ({ contents: [{ uri: "ui://x", text: "x" }] })))(req.params),
    close: opts.close ?? (async () => {}),
    setNotificationHandler: (
      schema: unknown,
      handler: () => void | Promise<void>
    ) => {
      if (schema === ToolListChangedNotificationSchema) onToolsChanged = handler
    },
    onclose: undefined as (() => void) | undefined,
  }
  return {
    client: client as unknown as Client,
    fireClose: () => client.onclose?.(),
    fireToolsChanged: async () => {
      await onToolsChanged?.()
    },
  }
}

let home: string

beforeEach(async () => {
  openMock.mockReset()
  home = mkdtempSync(join(tmpdir(), "mcp-dead-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  await saveImportedMcps({ version: 1, imports: [entry()] }, IMPORTED_MCPS_PATH())
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("McpProxyRegistry: dead connection recovery", () => {
  it("drops a client that throws Not connected and reconnects on the next call", async () => {
    const close = vi.fn(async () => {})
    const first = makeClient({
      close,
      callTool: async () => {
        throw new Error("Not connected")
      },
    })
    const second = makeClient({
      callTool: async () => ({
        content: [{ type: "text", text: "recovered" }],
      }),
    })
    openMock.mockResolvedValueOnce(first.client).mockResolvedValueOnce(second.client)
    const reg = new McpProxyRegistry()

    const failed = await reg.callTool("dead", "t", {})
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toContain("Not connected")
    expect(close).toHaveBeenCalledTimes(1)

    const afterFailure = await reg.listAliases()
    expect(afterFailure[0]?.status).toBe("error")
    expect(afterFailure[0]?.lastError).toContain("Not connected")
    expect(afterFailure[0]?.toolCount).toBe(0)

    const ok = await reg.callTool("dead", "t", {})
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.result).toEqual({
        content: [{ type: "text", text: "recovered" }],
      })
    }
    expect(openMock).toHaveBeenCalledTimes(2)

    const afterRecovery = await reg.listAliases()
    expect(afterRecovery[0]?.status).toBe("connected")
    expect(afterRecovery[0]?.toolCount).toBe(1)
  })

  it("does not drop the connection on a business isError result", async () => {
    const close = vi.fn(async () => {})
    const c = makeClient({
      close,
      callTool: async () => ({
        content: [{ type: "text", text: "validation failed" }],
        isError: true,
      }),
    })
    openMock.mockResolvedValue(c.client)
    const reg = new McpProxyRegistry()

    const first = await reg.callTool("dead", "t", {})
    const second = await reg.callTool("dead", "t", {})
    expect(first.ok && second.ok).toBe(true)
    if (first.ok) {
      expect((first.result as { isError?: boolean }).isError).toBe(true)
    }
    expect(openMock).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()

    const [status] = await reg.listAliases()
    expect(status?.status).toBe("connected")
    expect(status?.toolCount).toBe(1)
  })

  it("drops the handle when the transport closes on its own so status stops saying connected", async () => {
    const first = makeClient({ close: vi.fn(async () => {}) })
    const second = makeClient()
    openMock.mockResolvedValueOnce(first.client).mockResolvedValueOnce(second.client)
    const reg = new McpProxyRegistry()

    expect((await reg.callTool("dead", "t", {})).ok).toBe(true)
    let [status] = await reg.listAliases()
    expect(status?.status).toBe("connected")
    expect(status?.toolCount).toBe(1)

    first.fireClose()

    ;[status] = await reg.listAliases()
    expect(status?.status).toBe("error")
    expect(status?.lastError).toBe("connection closed")
    expect(status?.toolCount).toBe(0)

    expect((await reg.callTool("dead", "t", {})).ok).toBe(true)
    expect(openMock).toHaveBeenCalledTimes(2)
    ;[status] = await reg.listAliases()
    expect(status?.status).toBe("connected")
  })

  it("coalesces concurrent calls on a dead handle into one reconnect", async () => {
    const first = makeClient()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const live = makeClient({
      listTools: async () => {
        await gate
        return { tools: [{ name: "t", description: "t" }] }
      },
    })
    openMock.mockResolvedValueOnce(first.client).mockResolvedValueOnce(live.client)
    const reg = new McpProxyRegistry()

    expect((await reg.listTools("dead")).ok).toBe(true)
    first.fireClose()

    const calls = Array.from({ length: 5 }, () =>
      reg.callTool("dead", "t", {})
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    release()
    const results = await Promise.all(calls)
    expect(results.every(r => r.ok)).toBe(true)
    expect(openMock).toHaveBeenCalledTimes(2)
  })

  it("drops a dead connection discovered while refreshing tools/list and reconnects", async () => {
    let failList = false
    const first = makeClient({
      listTools: async () => {
        if (failList) throw new Error("Not connected")
        return { tools: [{ name: "t", description: "t" }] }
      },
    })
    const second = makeClient()
    openMock.mockResolvedValueOnce(first.client).mockResolvedValueOnce(second.client)
    const reg = new McpProxyRegistry()

    expect((await reg.listTools("dead")).ok).toBe(true)

    failList = true
    await first.fireToolsChanged()
    const failed = await reg.listTools("dead")
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toContain("Not connected")
    expect((await reg.listAliases())[0]?.status).toBe("error")

    const recovered = await reg.listTools("dead")
    expect(recovered.ok).toBe(true)
    expect(openMock).toHaveBeenCalledTimes(2)
  })

  it("drops a dead connection on resources/read and reconnects", async () => {
    const first = makeClient({
      readResource: async () => {
        throw new Error("Not connected")
      },
    })
    const second = makeClient({
      readResource: async () => ({
        contents: [{ uri: "ui://x", text: "html" }],
      }),
    })
    openMock.mockResolvedValueOnce(first.client).mockResolvedValueOnce(second.client)
    const reg = new McpProxyRegistry()

    const failed = await reg.readResource("dead", "ui://x")
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toBe("Not connected")

    const ok = await reg.readResource("dead", "ui://x")
    expect(ok.ok).toBe(true)
    expect(openMock).toHaveBeenCalledTimes(2)
  })
})

describe("McpClientPool: dead connection recovery", () => {
  it("drops a Not connected client and reconnects on the next call", async () => {
    const first = makeClient({
      callTool: async () => {
        throw new Error("Not connected")
      },
    })
    const second = makeClient({
      callTool: async () => ({
        content: [{ type: "text", text: "ok" }],
      }),
    })
    const opener = vi
      .fn()
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client)
    const pool = new McpClientPool(opener as never)
    const pooled = pool.get({ type: "stdio", command: "fake" }, "fake")

    await expect(pooled.callTool("t", {})).rejects.toThrow("Not connected")
    const result = await pooled.callTool("t", {})
    expect(result.content).toEqual([{ type: "text", text: "ok" }])
    expect(opener).toHaveBeenCalledTimes(2)
  })

  it("does not drop the connection on a business isError result", async () => {
    const close = vi.fn(async () => {})
    const c = makeClient({
      close,
      callTool: async () => ({
        content: [{ type: "text", text: "bad input" }],
        isError: true,
      }),
    })
    const opener = vi.fn(async () => c.client)
    const pool = new McpClientPool(opener as never)
    const pooled = pool.get({ type: "stdio", command: "fake" }, "fake")

    const first = await pooled.callTool("t", {})
    expect(first.isError).toBe(true)
    const second = await pooled.callTool("t", {})
    expect(second.isError).toBe(true)
    expect(opener).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })

  it("drops the cached client and tools when its transport closes on its own", async () => {
    const first = makeClient()
    const second = makeClient()
    const opener = vi
      .fn()
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client)
    const pool = new McpClientPool(opener as never)
    const pooled = pool.get({ type: "stdio", command: "fake" }, "fake")

    expect((await pooled.listTools()).map(t => t.name)).toEqual(["t"])
    first.fireClose()
    expect((await pooled.listTools()).map(t => t.name)).toEqual(["t"])
    expect(opener).toHaveBeenCalledTimes(2)
  })
})
