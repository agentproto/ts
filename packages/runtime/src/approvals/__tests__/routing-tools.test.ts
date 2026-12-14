/**
 * `approval_routing_explain` over the MCP transport: the read-only
 * introspection twin. Every test injects a temp-dir config path; nothing
 * here ever touches the real `~/.agentproto`.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerApprovalRoutingTools } from "../routing-tools.js"
import { loadConfig, saveConfig, CONFIG_FILE_PATH } from "../../config/config.js"
import { APPROVAL_ROUTING_CONFIG_KEY } from "../../reach/approval-routing.js"

let dir: string
let configPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agp-routing-tools-"))
  configPath = join(dir, "config.json")
  await saveConfig({}, configPath)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function parse(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const t = content?.find(c => c.type === "text")?.text
  if (!t) throw new Error("tool returned no text content")
  return JSON.parse(t) as Record<string, unknown>
}

async function setupClient(): Promise<Client> {
  const server = new McpServer({ name: "approval-routing-tools-test", version: "0.0.0" })
  registerApprovalRoutingTools(server, { loadCfg: () => loadConfig(configPath) })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "approval-routing-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

describe("approval_routing_explain", () => {
  it("resolves one target over the priority ladder and reports the level", async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        [APPROVAL_ROUTING_CONFIG_KEY]: {
          owner: {
            "app:example-books/post-entry": { channels: ["owner-tg"], urgency: "high" },
            "app:example-books/*": { urgency: "low" },
          },
        },
      }),
    )
    const client = await setupClient()
    const exact = parse(await client.callTool({ name: "approval_routing_explain", arguments: { target: "app:example-books/post-entry" } }))
    expect(exact).toMatchObject({
      principal: "owner",
      matchedKey: "app:example-books/post-entry",
      source: "user-tool",
      resolved: { channels: ["owner-tg"], urgency: "high", onUndelivered: "wait" },
    })
    const prefix = parse(await client.callTool({ name: "approval_routing_explain", arguments: { target: "app:example-books/other" } }))
    expect(prefix).toMatchObject({ source: "user-prefix", matchedKey: "app:example-books/*" })
    await client.close()
  })

  it("reads from the config file the config path names, and reports it", async () => {
    const client = await setupClient()
    const result = parse(await client.callTool({ name: "approval_routing_explain", arguments: { target: "app:example-books/any" } }))
    expect(result.source).toBe("none")
    expect(result.path).toBe(CONFIG_FILE_PATH())
    await client.close()
  })
})
