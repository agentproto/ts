/**
 * `GET /workflow-definitions[/:ref]` — read-only HTTP twins of the MCP
 * `workflow_definition_list` / `workflow_definition_get` tools, over real
 * WORKFLOW.md files in a temp dir. Asserts JSON parity with the MCP tools and
 * the status codes / query validation of the route.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { registerWorkflowDefinitionTools } from "../workflows/definition-tools.js"
import { workflowScopeRoots } from "../workflows/sources.js"
import type { WorkflowSourcesDeps } from "../workflows/sources.js"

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
let sources: WorkflowSourcesDeps

const write = (rel: string, content: string) => {
  const file = join(tmp, rel)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, content)
  return file
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wf-def-http-"))
  const appFile = write("appdir/review/WORKFLOW.md", doc("review"))
  write("ws/.workflows/review/WORKFLOW.md", doc("review"))
  write("ws/.agentproto/workflows/nightly/WORKFLOW.md", doc("nightly", "routines: []"))
  write("ws/.workflows/broken/WORKFLOW.md", "not a manifest")
  write("ws/.workflows/gate/WORKFLOW.md", doc("gate", "  - id: approve\n    kind: gate"))
  write("home/mine/WORKFLOW.md", doc("mine"))
  sources = {
    apps: () => [{ appId: "my-app", workflows: [{ id: "review", path: appFile }] }],
    workspaces: () => [
      { slug: "main", path: join(tmp, "ws") },
      { slug: "app-my-app", path: join(tmp, "appdir"), ownerApp: "my-app" },
    ],
    homeDir: () => join(tmp, "home"),
  }
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
    workflowDefinitionSources: sources,
  })
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await http.stop()
  }
}

async function mcpClient() {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerWorkflowDefinitionTools(server, { sources })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test", version: "0.0.1" })
  await client.connect(clientTransport)
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> }
    return { isError: r.isError === true, text: r.content[0]!.text, json: r.isError ? undefined : JSON.parse(r.content[0]!.text) }
  }
}

describe("GET /workflow-definitions", () => {
  it("returns the same JSON as workflow_definition_list and leaves out paths unless full", async () => {
    const call = await mcpClient()
    await withServer(async base => {
      for (const query of [
        "?limit=50",
        "?scope=created&limit=10&full=true",
        "?limit=2&cursor=abc",
      ]) {
        const res = await fetch(`${base}/workflow-definitions${query}`)
        expect(res.status).toBe(200)
        const body = await res.json()
        const mcpParams = Object.fromEntries(new URL(`${base}/workflow-definitions${query}`).searchParams)
        const expected = await call("workflow_definition_list", {
          ...mcpParams,
          ...(mcpParams.limit !== undefined ? { limit: Number(mcpParams.limit) } : {}),
          ...(mcpParams.full !== undefined ? { full: mcpParams.full === "true" } : {}),
        })
        expect(body).toEqual(expected.json)
        expect(expected.isError).toBe(false)
      }
      const compact = await (await fetch(`${base}/workflow-definitions`)).json()
      expect(JSON.stringify(compact)).not.toContain(tmp)
      const full = (await (await fetch(`${base}/workflow-definitions?scope=created&full=true`)).json()) as {
        items: Array<{ path?: string }>
      }
      expect(full.items[0]!.path).toBe(join(tmp, "home", "mine", "WORKFLOW.md"))
    })
  })

  it("paginates with nextCursor and rejects an invalid query with 400", async () => {
    await withServer(async base => {
      const first = await fetch(`${base}/workflow-definitions?limit=2`)
      expect(first.status).toBe(200)
      const page = (await first.json()) as { items: Array<{ ref?: string }>; nextCursor?: string; total: number }
      expect(page.items).toHaveLength(2)
      expect(page.total).toBe(6)
      expect(page.nextCursor).toBeTruthy()
      const second = await fetch(`${base}/workflow-definitions?limit=2&cursor=${page.nextCursor!}`)
      const next = (await second.json()) as { items: Array<{ ref?: string }> }
      expect(next.items.length).toBeGreaterThan(0)
      expect(next.items.map(i => i.ref)).not.toEqual(page.items.map(i => i.ref))

      for (const q of ["scope=nope", "limit=0", "limit=abc", "full=yes", "compact=1"]) {
        const bad = await fetch(`${base}/workflow-definitions?${q}`)
        expect(bad.status, q).toBe(400)
        expect(await bad.json()).toMatchObject({ error: "invalid_query" })
      }
    })
  })
})

describe("GET /workflow-definitions/:ref", () => {
  it("reads a definition by bare id and by encoded qualified ref, matching workflow_definition_get", async () => {
    const call = await mcpClient()
    await withServer(async base => {
      for (const [urlRef, mcpArgs] of [
        ["review", { ref: "review" }],
        [encodeURIComponent("app:my-app/review"), { ref: "app:my-app/review", full: true, validate: true }],
      ] as const) {
        const res = await fetch(`${base}/workflow-definitions/${urlRef}${urlRef !== "review" ? "?full=true&validate=true" : ""}`)
        expect(res.status).toBe(200)
        const body = await res.json()
        const expected = await call("workflow_definition_get", mcpArgs)
        expect(body).toEqual(expected.json)
        expect(expected.isError).toBe(false)
      }
      const app = (await (
        await fetch(`${base}/workflow-definitions/${encodeURIComponent("app:my-app/review")}?full=true`)
      ).json()) as { definition: Record<string, unknown> }
      expect(app.definition).toMatchObject({ ref: "app:my-app/review", scope: "app", path: join(tmp, "appdir", "review", "WORKFLOW.md") })
    })
  })

  it("returns a broken definition as data and reports a manifest that does not build as loadError", async () => {
    await withServer(async base => {
      const broken = await fetch(`${base}/workflow-definitions/${encodeURIComponent("ws:main/broken")}?validate=true`)
      expect(broken.status).toBe(200)
      expect(await broken.json()).toMatchObject({ definition: { status: "error" } })

      const gate = await fetch(`${base}/workflow-definitions/gate?validate=true`)
      expect(gate.status).toBe(200)
      const body = (await gate.json()) as { definition: { status: string }; loadError?: string }
      expect(body.definition.status).toBe("ok")
      expect(body.loadError).toContain("gate")
    })
  })

  it("maps an unknown ref to 404 and a malformed ref to 400", async () => {
    await withServer(async base => {
      const missing = await fetch(`${base}/workflow-definitions/nope`)
      expect(missing.status).toBe(404)
      expect(await missing.json()).toMatchObject({ error: "not_found", ref: "nope", candidates: [] })

      const invalid = await fetch(`${base}/workflow-definitions/bad%2Fref`)
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ error: "invalid_ref", ref: "bad/ref" })

      const badQuery = await fetch(`${base}/workflow-definitions/review?validate=maybe`)
      expect(badQuery.status).toBe(400)
      expect(await badQuery.json()).toMatchObject({ error: "invalid_query" })
    })
  })
})

describe("workflowScopeRoots over the HTTP sources", () => {
  it("keeps the workspace/app/created roots seen by the route's sources", () => {
    expect(workflowScopeRoots(sources)).toEqual([
      { scope: "workspace", owner: "main", dir: join(tmp, "ws", ".workflows") },
      { scope: "workspace", owner: "main", dir: join(tmp, "ws", ".agentproto", "workflows") },
      { scope: "app", owner: "my-app", files: [join(tmp, "appdir", "review", "WORKFLOW.md")] },
      { scope: "created", dir: join(tmp, "home") },
    ])
  })
})

// ── tiny stubs (mirror routines-http-routes.test.ts) ──

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv: Server = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}
