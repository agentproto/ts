/** `app_install` and a workflow tool step marked `optional`: a missing tool only optional steps cite is a warning, not a refusal. */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { registerAppTools } from "../apps/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-install-optional-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

type Step = { id: string; tool: string; optional?: boolean }
async function install(steps: Step[]): Promise<{ isError: boolean; text: string }> {
  const dir = join(root, "app")
  await defineApp({
    id: "@test/optional-app",
    name: "Optional App",
    version: "1.0.0",
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "A worker agent.",
          model: "claude-sonnet-5",
          workflows: [{ ref: "demo-flow" }],
        }),
        body: "You do the thing.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "demo-flow",
        name: "Demo flow",
        description: "Calls a tool another app may provide.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: steps.map(s => ({ kind: "tool", ...s })),
      } as never),
    ],
  }).emit(dir)
  const server = new McpServer({ name: "t", version: "0" })
  registerAppTools(server, {
    registry: createSessionsRegistry({ persist: false }),
    resolveAgentAdapter: async slug =>
      slug === "mastra-agent" ? ({ startSession: async () => ({}), commandPreview: "x" } as never) : null,
    listRegisteredToolIds: async () => ["present_tool"],
    appRegistry: createAppRegistry({ persistPath: join(root, "apps.json") }),
  })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(ct)
  const res = (await client.callTool({ name: "app_install", arguments: { dir } })) as {
    isError?: boolean
    content: { text: string }[]
  }
  return { isError: res.isError === true, text: res.content.map(c => c.text).join("\n") }
}

describe("app_install with optional tool steps", () => {
  it("installs when the missing tool is cited only by an optional step, and warns with the tool and workflow", async () => {
    const r = await install([{ id: "a", tool: "other_app_read", optional: true }])
    expect(r.isError).toBe(false)
    expect(r.text).toContain("other_app_read")
    expect(r.text).toContain("demo-flow")
    expect(r.text).toContain("warnings")
  })

  it("refuses when a required step cites the missing tool", async () => {
    const r = await install([{ id: "a", tool: "other_app_read" }])
    expect(r.isError).toBe(true)
    expect(r.text).toContain("other_app_read")
  })

  it("refuses when an optional and a required step cite the same missing tool", async () => {
    const r = await install([
      { id: "a", tool: "other_app_read", optional: true },
      { id: "b", tool: "other_app_read" },
    ])
    expect(r.isError).toBe(true)
    expect(r.text).toContain("other_app_read")
  })

  it("does not warn when the optional step's tool is registered", async () => {
    const r = await install([{ id: "a", tool: "present_tool", optional: true }])
    expect(r.isError).toBe(false)
    expect(r.text).not.toContain("not registered")
  })
})
