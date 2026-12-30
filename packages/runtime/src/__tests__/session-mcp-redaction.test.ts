/**
 * Secrets must not cross the tool boundary: discovered/imported MCP entries
 * returned by tools are redacted, but mcp_import still stores the real values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { loadImportedMcps, saveImportedMcps } from "../mcp/imports.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"

const SECRET = "sk-live-FAKESECRET-1234567890abcdef"
const SECRET2 = "ghp_FAKESECRETABCDEFGH1234567890"

const discovered: DiscoveredMcp[] = [
  {
    id: "claude-code:global:secret-stdio",
    source: "claude-code",
    scope: "global",
    name: "secret-stdio",
    type: "stdio",
    command: "npx",
    args: ["-y", "@example/mcp", "--token", SECRET, `--header=Authorization: Bearer ${SECRET2}`, `https://api.example.test/v1?api_key=${SECRET}&q=ok`],
    env: { API_TOKEN: SECRET, PLAIN: "ok" },
  },
  {
    id: "claude-code:global:secret-http",
    source: "claude-code",
    scope: "global",
    name: "secret-http",
    type: "http",
    url: `https://mcp.example.test/hooks/${SECRET}?token=${SECRET2}&keep=yes`,
    headers: { Authorization: `Bearer ${SECRET}`, "X-Trace": "ok" },
  },
]

vi.mock("../mcp/discovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp/discovery.js")>()
  return {
    ...actual,
    discoverMcps: async () => discovered,
  }
})

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

async function connect(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "mcp-redaction-test-server", version: "0.0.0" })
  register(server)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "mcp-redaction-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, close: async () => client.close() }
}

let prevHome: string | undefined
let prevAgentprotoHome: string | undefined
let home: string

beforeEach(async () => {
  prevHome = process.env.HOME
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = await mkdtemp(join(tmpdir(), "agp-mcp-redaction-"))
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevAgentprotoHome
  await rm(home, { recursive: true, force: true })
})

function assertNoSecrets(value: unknown) {
  const text = JSON.stringify(value)
  expect(text).not.toContain(SECRET)
  expect(text).not.toContain(SECRET2)
}

describe("MCP discovery/import redaction at tool boundary", () => {
  it("mcp_discovered_list hides secrets in default and full answers", async () => {
    const { client, close } = await connect(server => registerSessionTools(server, { registry: createSessionsRegistry({ persist: false }), workspace: process.cwd() }))
    const compact = parse(await client.callTool({ name: "mcp_discovered_list", arguments: {} }))
    assertNoSecrets(compact)
    const full = parse(await client.callTool({ name: "mcp_discovered_list", arguments: { full: true } }))
    assertNoSecrets(full)
    expect(full.mcps).toHaveLength(2)
    expect(full.mcps[0].env.API_TOKEN).toBe("[redacted]")
    expect(full.mcps[0].env.PLAIN).toBe("[redacted]")
    expect(full.mcps[1].headers.Authorization).toBe("[redacted]")
    await close()
  })

  it("mcp_imported_list hides secrets in default and full answers", async () => {
    await saveImportedMcps({
      version: 1,
      imports: discovered.map(d => ({
        id: d.id,
        alias: d.name,
        addedAt: "2026-01-01T00:00:00.000Z",
        snapshot: d,
      })),
    })
    const { client, close } = await connect(server => registerSessionTools(server, { registry: createSessionsRegistry({ persist: false }), workspace: process.cwd() }))
    const compact = parse(await client.callTool({ name: "mcp_imported_list", arguments: {} }))
    assertNoSecrets(compact)
    const full = parse(await client.callTool({ name: "mcp_imported_list", arguments: { full: true } }))
    assertNoSecrets(full)
    expect(full.imports[0].snapshot.env.API_TOKEN).toBe("[redacted]")
    expect(full.imports[1].snapshot.headers.Authorization).toBe("[redacted]")
    await close()
  })

  it("mcp_import redacts the answer but stores the real snapshot", async () => {
    const { client, close } = await connect(server => registerSessionTools(server, { registry: createSessionsRegistry({ persist: false }), workspace: process.cwd() }))
    const result = parse(await client.callTool({ name: "mcp_import", arguments: { sourceMcpId: discovered[0]!.id } }))
    assertNoSecrets(result)
    expect(result.snapshot.env.API_TOKEN).toBe("[redacted]")
    // Stored entry must keep the real values for later connection.
    const stored = await loadImportedMcps()
    const entry = stored.imports.find(e => e.id === discovered[0]!.id)
    expect(entry?.snapshot.env?.API_TOKEN).toBe(SECRET)
    expect(entry?.snapshot.args).toContain(SECRET)
    await close()
  })
})
