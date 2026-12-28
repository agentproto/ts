/**
 * `workflow_definition_list` / `workflow_definition_get` over the MCP in-memory
 * transport, with real WORKFLOW.md files in a temp dir.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { registerWorkflowDefinitionTools } from "../definition-tools.js"
import { workflowScopeRoots } from "../sources.js"

const doc = (id: string, extra = "") =>
  [
    "---",
    `name: ${id} name`,
    `id: ${id}`,
    `description: ${id} description.`,
    "version: 0.1.0",
    "inputs: {}",
    "outputs: {}",
    "steps:",
    "  - id: first",
    "    kind: tool",
    "    tool: noop",
    extra,
    "---",
    "",
    "## Overview",
    "",
    "Body.",
  ].join("\n")

let tmp: string
const write = (rel: string, content: string) => {
  const file = join(tmp, rel)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, content)
  return file
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wf-def-tools-"))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

async function connect() {
  const appFile = write("appdir/review/WORKFLOW.md", doc("review"))
  write("ws/.workflows/review/WORKFLOW.md", doc("review"))
  write("ws/.agentproto/workflows/nightly/WORKFLOW.md", doc("nightly", "routines: []"))
  write("ws/.workflows/broken/WORKFLOW.md", "not a manifest")
  write("home/mine/WORKFLOW.md", doc("mine"))
  const sources = {
    apps: () => [{ appId: "my-app", workflows: [{ id: "review", path: appFile }] }],
    workspaces: () => [
      { slug: "main", path: join(tmp, "ws") },
      { slug: "app-my-app", path: join(tmp, "appdir"), ownerApp: "my-app" },
    ],
    homeDir: () => join(tmp, "home"),
  }
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerWorkflowDefinitionTools(server, { sources })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test", version: "0.0.1" })
  await client.connect(clientTransport)
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> }
    const text = r.content[0]!.text
    return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as any) }
  }
}

describe("workflowScopeRoots", () => {
  it("skips a workspace an app registered for itself and lists app files one by one", () => {
    const roots = workflowScopeRoots({
      apps: () => [{ appId: "a", workflows: [{ id: "x", path: "/p/x/WORKFLOW.md" }] }, { appId: "empty", workflows: [] }],
      workspaces: () => [
        { slug: "w", path: "/w" },
        { slug: "app-a", path: "/a", ownerApp: "a" },
      ],
      homeDir: () => "/home/wf",
    })
    expect(roots).toEqual([
      { scope: "workspace", owner: "w", dir: "/w/.workflows" },
      { scope: "workspace", owner: "w", dir: "/w/.agentproto/workflows" },
      { scope: "app", owner: "a", files: ["/p/x/WORKFLOW.md"] },
      { scope: "created", dir: "/home/wf" },
    ])
  })
})

describe("workflow_definition_list", () => {
  it("lists every source with its scope and without absolute paths, shadowed refs on the winner", async () => {
    const call = await connect()
    const { json } = await call("workflow_definition_list", { limit: 50 })
    const byRef = Object.fromEntries(json.items.map((i: any) => [i.ref, i]))
    expect(Object.keys(byRef).sort()).toEqual([
      "app:my-app/review",
      "created:mine",
      "ws:main/broken",
      "ws:main/nightly",
      "ws:main/review",
    ])
    expect(byRef["ws:main/review"].shadowed).toEqual(["app:my-app/review"])
    expect(byRef["ws:main/broken"]).toMatchObject({ status: "error" })
    expect(JSON.stringify(json)).not.toContain(tmp)
  })

  it("lists a non-addressable folder-derived entry without a ref", async () => {
    const call = await connect()
    write("ws/.workflows/bad#name/WORKFLOW.md", "not a manifest")
    const { json } = await call("workflow_definition_list", { limit: 50 })
    const bad = json.items.find((i: any) => i.id === "bad#name")
    expect(bad).toMatchObject({ status: "error", addressable: false })
    expect(bad.ref).toBeUndefined()
  })

  it("filters by scope and returns paths with full", async () => {
    const call = await connect()
    const { json } = await call("workflow_definition_list", { scope: "created", limit: 10, full: true })
    expect(json.items.map((i: any) => i.ref)).toEqual(["created:mine"])
    expect(json.items[0].path).toBe(join(tmp, "home", "mine", "WORKFLOW.md"))
  })
})

describe("workflow_definition_get", () => {
  it("reads a definition by bare id (workspace wins) with its steps", async () => {
    const call = await connect()
    const { json } = await call("workflow_definition_get", { ref: "review" })
    expect(json.definition).toMatchObject({ ref: "ws:main/review", status: "ok" })
    expect(json.steps).toEqual([{ id: "first", kind: "tool" }])
    expect(json.definition.path).toBeUndefined()
  })

  it("reads a qualified app ref and includes the path with full", async () => {
    const call = await connect()
    const { json } = await call("workflow_definition_get", { ref: "app:my-app/review", full: true, validate: true })
    expect(json.definition.scope).toBe("app")
    expect(json.definition.path).toBe(join(tmp, "appdir", "review", "WORKFLOW.md"))
    expect(json.loadError).toBeUndefined()
  })

  it("returns a broken definition as data, not as a tool error", async () => {
    const call = await connect()
    const r = await call("workflow_definition_get", { ref: "ws:main/broken", validate: true })
    expect(r.isError).toBe(false)
    expect(r.json.definition.status).toBe("error")
  })

  it("fails an unknown ref with not_found", async () => {
    const call = await connect()
    const r = await call("workflow_definition_get", { ref: "nope" })
    expect(r.isError).toBe(true)
    expect(JSON.parse(r.text)).toMatchObject({ error: "not_found", ref: "nope" })
  })
})
