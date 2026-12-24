/**
 * What a session's recorded restrictions do on the app tool-call route and on
 * the `app_tool_call` verb: a denied name holds on every tool (`ui.tools`
 * included), the declared allowlist holds on `exposes.tools` only, and the
 * profile is never applied there. Callers that work today keep working.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IncomingMessage } from "node:http"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"

import { performAppToolCall, performBuiltinPanelToolCall, registerAppTools } from "../apps/tools.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { initDataRoot } from "../apps/data-markers.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { resolveAppUiCaller } from "../http/routes/app-operator.js"
import { toolListsAdmit } from "../tools/tool-subset.js"
import type { SessionToolRestrictions } from "../tools/session-restrictions/types.js"
import { homedir } from "node:os"

const UI_TOOLS = ["own_tool", "app_data_read", "agent_start"]
const executor: SessionToolRestrictions = { denyTools: ["agent_start", "agent_prompt"] }

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "app-route-restrictions-"))
  initDataRoot(join(homedir(), ".agentproto", "app-data"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const lists = (record: SessionToolRestrictions | undefined, url = "/apps/crm/tool-call") =>
  resolveAppUiCaller(
    { url, headers: {} } as unknown as IncomingMessage,
    "crm",
    true,
    () => true,
    false,
    () => "sess_a",
    (u, key) => {
      const raw = new URLSearchParams(u.split("?")[1] ?? "").get(key)
      return raw ? new Set(raw.split(",")) : undefined
    },
    () => record,
  ).toolLists

async function install(): Promise<{ appRegistry: AppRegistry; client: Client; dispatched: string[] }> {
  await defineApp({
    id: "@test/crm",
    name: "CRM",
    agents: [],
    ui: { html: "<html><body>x</body></html>", title: "CRM", tools: UI_TOOLS },
  }).emit(dir)
  const appRegistry = createAppRegistry()
  const dispatched: string[] = []
  const server = new McpServer({ name: "app-route-restrictions", version: "0.0.0" })
  const mcp = (denyTools?: ReadonlySet<string>) => {
    registerAppTools(server, {
      registry: createSessionsRegistry({ persist: false }),
      appRegistry,
      listRegisteredToolIds: async () => UI_TOOLS,
      dispatchTool: async name => {
        dispatched.push(name)
        return { ok: true }
      },
      callerSessionId: "sess_a",
      ...(denyTools ? { denyTools } : {}),
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    })
  }
  mcp(new Set(["agent_start"]))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-route-restrictions-client", version: "0.0.0" })
  await client.connect(clientTransport)
  expect((await client.callTool({ name: "app_install", arguments: { dir } })).isError).toBeFalsy()
  return { appRegistry, client, dispatched }
}

const failed = (r: unknown) => (r as { isError?: boolean }).isError === true
const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map(c => c.text).join("")

describe("the app tool-call route", () => {
  it("a recorded denial refuses a ui.tools id, on an installed app and on a builtin panel", async () => {
    const { appRegistry, dispatched } = await install()
    const deps = { toolLists: lists(executor), caller: { sessionId: "sess_a" }, dispatchTool: vi.fn(async () => ({})) }
    const installed = await performAppToolCall(appRegistry, { appId: "@test/crm", tool: "agent_start" }, deps)
    expect(failed(installed)).toBe(true)
    expect(text(installed)).toContain("agent_start")
    const builtin = await performBuiltinPanelToolCall(UI_TOOLS, { appId: "session-chat", tool: "agent_start" }, deps)
    expect(failed(builtin)).toBe(true)
    expect(deps.dispatchTool).not.toHaveBeenCalled()
    expect(dispatched).toEqual([])
  })

  it.each([
    ["a declared allowlist", { allowTools: ["file_read"] }],
    ["a surface profile", { profile: "antigravity" }],
  ])("a session with %s still calls the app's own ui.tools ids, as the stdio server does", async (_label, record) => {
    const { appRegistry } = await install()
    const dispatchTool = vi.fn(async () => ({ ok: true }))
    const deps = { toolLists: lists(record), caller: { sessionId: "sess_a" }, dispatchTool }
    for (const tool of ["own_tool", "app_data_read"]) {
      expect(failed(await performAppToolCall(appRegistry, { appId: "@test/crm", tool }, deps)), tool).toBe(false)
    }
    expect(dispatchTool).toHaveBeenCalledTimes(2)
  })

  it("?denyTools= refuses a ui.tools id, ?allowTools= alone does not", async () => {
    const { appRegistry } = await install()
    const dispatchTool = vi.fn(async () => ({ ok: true }))
    const call = (url: string) =>
      performAppToolCall(appRegistry, { appId: "@test/crm", tool: "own_tool" }, { toolLists: lists(undefined, url), dispatchTool })
    expect(failed(await call("/apps/crm/tool-call?denyTools=own_tool"))).toBe(true)
    expect(failed(await call("/apps/crm/tool-call?allowTools=file_read"))).toBe(false)
  })

  it("an exposed tool outside the declared allowlist is still refused, and the profile never filters one", () => {
    const withAllow = lists({ allowTools: ["file_read"] })
    expect(toolListsAdmit("crm_leads_upsert", withAllow)).toBe(false)
    expect(toolListsAdmit("file_read", withAllow)).toBe(true)
    expect(lists({ profile: "antigravity" }).allowTools).toBeUndefined()
  })
})

describe("the app_tool_call verb on /mcp", () => {
  it("refuses a denied ui.tools id before dispatching it, and still dispatches the others", async () => {
    const { client, dispatched } = await install()
    const call = (tool: string) => client.callTool({ name: "app_tool_call", arguments: { appId: "@test/crm", tool } })
    expect(failed(await call("agent_start"))).toBe(true)
    expect(dispatched).toEqual([])
    expect(failed(await call("own_tool"))).toBe(false)
    expect(failed(await call("app_data_read"))).toBe(false)
    expect(dispatched).toEqual(["own_tool", "app_data_read"])
  })
})
