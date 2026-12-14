/**
 * agent_start with a LEGACY permission id passed as `mode`.
 *
 * Permission profiles left the adapter `modes[]` (SPEC §3.4a) and became the
 * `posture` axis. A caller that still passes `mode: "bypass-permissions"` (a
 * persisted config, an older request shape) or the harness's own spelling
 * `mode: "bypassPermissions"` asked for a posture: the spawn must carry that
 * posture instead of dropping the request on the floor.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

async function setup() {
  const startSession = vi.fn(
    async (): Promise<AgentSessionLike> => ({
      sessionId: "adapter_legacy_mode_test",
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    }),
  )
  const registry = createSessionsRegistry({ persist: false })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
  })
  const server = new McpServer({ name: "legacy-mode-posture-server", version: "0.0.0" })
  registerAgentTools(server, { registry, resolveAgentAdapter })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "legacy-mode-posture-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const start = async (args: Record<string, unknown>) =>
    parseToolJson(
      await client.callTool({
        name: "agent_start",
        arguments: { adapter: "claude-code", cwd: "/tmp", ...args },
      }),
    )
  return { start, startSession }
}

let previousHome: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-legacy-mode-posture-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe("agent_start — legacy permission id passed as `mode`", () => {
  it.each([
    ["bypass-permissions", "bypass"],
    ["bypassPermissions", "bypass"],
    ["acceptEdits", "accept-edits"],
    ["plan", "plan"],
  ])("mode %s spawns with posture %s", async (mode, posture) => {
    const { start, startSession } = await setup()
    const body = await start({ mode })
    expect(body.id).toMatch(/^sess_/)
    expect(body.posture).toBe(posture)
    expect(startSession).toHaveBeenCalledTimes(1)
  })

  it("an explicit posture wins over the one a legacy mode implies", async () => {
    const { start } = await setup()
    const body = await start({ mode: "bypass-permissions", posture: "plan" })
    expect(body.posture).toBe("plan")
  })

  it("a context mode such as lean sets no posture", async () => {
    const { start } = await setup()
    const body = await start({ mode: "lean" })
    expect(body.posture).toBeUndefined()
  })
})
