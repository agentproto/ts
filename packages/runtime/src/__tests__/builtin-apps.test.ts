/**
 * Regression guard for the boot-time mount (builtin-apps.ts): the
 * daemon-builtin panels that moved to @agentproto/apps must register their
 * exact same tool ids + ui:// resourceUris on a fresh McpServer with zero
 * installed apps — no `app_install` step required. This is the contract
 * the move promised: clients see a byte-identical public surface.
 */

import { describe, it, expect } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { registerMcpApps } from "../mcp/apps-adapter.js"
import { makeBuiltinPanelApps, builtinPanelCatalogEntries, isValidDeepLinkSessionId, resolveBuiltinPanelUi } from "../apps/builtin-apps.js"

const EXPECTED = [
  { toolId: "agentproto_sessions", resourceUri: "ui://agentproto_sessions/view" },
  { toolId: "agentproto_agents_overview", resourceUri: "ui://agentproto_agents_overview/view" },
  { toolId: "agentproto_bureau_sessions", resourceUri: "ui://agentproto_bureau_sessions/view" },
  { toolId: "agentproto_session_story", resourceUri: "ui://agentproto_session_story/view" },
  { toolId: "live_session", resourceUri: "ui://live_session/view" },
  { toolId: "agentproto_session_chat", resourceUri: "ui://agentproto_session_chat/view" },
  { toolId: "agentproto_work_board", resourceUri: "ui://agentproto_work_board/view" },
]

// Same list, minus the session-chat loopback launcher — the shape once the
// native `@agentik/session-chat` app (MCP Apps `app_ui_session_chat` tool)
// is installed and `makeBuiltinPanelApps` stops mounting the fallback.
const EXPECTED_NATIVE_SESSION_CHAT = EXPECTED.filter(e => e.toolId !== "agentproto_session_chat")

async function setup(sessionChatInstalled = false) {
  const server = new McpServer({ name: "builtin-apps-test", version: "0.0.1" })
  registerMcpApps(
    server,
    makeBuiltinPanelApps({
      listSessions: () => [],
      httpBaseUrl: "http://127.0.0.1:18790",
      isSessionChatInstalled: () => sessionChatInstalled,
      listTasks: (boardId) => ({ boardId: boardId ?? "ws:default", tasks: [] }),
    }),
  )

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "builtin-apps-client", version: "0.0.1" })
  await client.connect(clientTransport)
  return client
}

describe("builtin-apps.ts — boot-time mount, no app_install required", () => {
  it("registers all builtin tool ids with their ui.resourceUri on a fresh server", async () => {
    const client = await setup()
    const { tools } = await client.listTools()

    for (const { toolId, resourceUri } of EXPECTED) {
      const tool = tools.find(t => t.name === toolId)
      expect(tool, `expected tool "${toolId}" to be registered`).toBeDefined()
      // @ts-expect-error — _meta is non-standard but present in protocol
      expect(tool?._meta?.ui?.resourceUri).toBe(resourceUri)
    }

    await client.close()
  })

  it("serves each panel's ui:// resource", async () => {
    const client = await setup()
    const { resources } = await client.listResources()

    for (const { resourceUri } of EXPECTED) {
      const resource = resources.find(r => r.uri === resourceUri)
      expect(resource, `expected resource "${resourceUri}" to be listed`).toBeDefined()
      expect(resource?.mimeType).toBe("text/html;profile=mcp-app")
    }

    await client.close()
  })

  it("serves the session-chat widget as a self-bootstrapping bridge page (agent_start's launch card)", async () => {
    // agent_start binds to ui://agentproto_session_chat/view (agent-tools.ts);
    // the resource is rendered once with empty initData, so the page must
    // resolve the deep link at runtime from the host's tool-result push.
    const client = await setup()
    const result = await client.readResource({ uri: "ui://agentproto_session_chat/view" })
    const content = result.contents[0]
    if (!content || !("text" in content)) throw new Error("expected text resource")

    expect(content.mimeType).toBe("text/html;profile=mcp-app")
    expect(content.text).toContain("appInfo")
    expect(content.text).toContain("ui/notifications/tool-result")
    expect(content.text).toContain("extractToolResultSessionId")
    expect(content.text).toContain("callTool('agentproto_session_chat'")
    expect(content.text).not.toContain("<iframe")

    await client.close()
  })

  it("mounts the loopback launcher when the native app isn't installed", async () => {
    const client = await setup(false)
    const { tools } = await client.listTools()

    expect(tools.some(t => t.name === "agentproto_session_chat")).toBe(true)

    await client.close()
  })

  it("omits the loopback launcher once the native @agentik/session-chat app is installed", async () => {
    // Once the native app's own MCP Apps tool (app_ui_session_chat,
    // mounted separately by app-ui-apps.ts from AppRegistry) exists, the
    // loopback-HTTP launcher this file mounts is a redundant, CSP-broken
    // fallback (Codex can't fetch it) — makeBuiltinPanelApps drops it
    // entirely rather than leaving both paths registered. agent_start's
    // launch-card binding makes the matching choice (agent-tools.test.ts).
    const client = await setup(true)
    const { tools } = await client.listTools()

    expect(tools.some(t => t.name === "agentproto_session_chat")).toBe(false)
    for (const { toolId } of EXPECTED_NATIVE_SESSION_CHAT) {
      expect(tools.some(t => t.name === toolId), `expected tool "${toolId}" to still be registered`).toBe(true)
    }

    await client.close()
  })

  it("mounts the reviews panel only when a listReviews read path is wired", async () => {
    const withoutReviews = await setup()
    const { tools: toolsWithout } = await withoutReviews.listTools()
    expect(toolsWithout.some(t => t.name === "agentproto_reviews")).toBe(false)
    await withoutReviews.close()

    const server = new McpServer({ name: "builtin-apps-test", version: "0.0.1" })
    registerMcpApps(
      server,
      makeBuiltinPanelApps({
        listSessions: () => [],
        httpBaseUrl: "http://127.0.0.1:18790",
        isSessionChatInstalled: () => false,
        listTasks: boardId => ({ boardId: boardId ?? "ws:default", tasks: [] }),
        listReviews: async () => ({ total: 0, attestations: [] }),
      }),
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "builtin-apps-client", version: "0.0.1" })
    await client.connect(clientTransport)

    const { tools } = await client.listTools()
    const tool = tools.find(t => t.name === "agentproto_reviews")
    expect(tool).toBeDefined()
    // @ts-expect-error — _meta is non-standard but present in protocol
    expect(tool?._meta?.ui?.resourceUri).toBe("ui://agentproto_reviews/view")

    const { resources } = await client.listResources()
    const resource = resources.find(r => r.uri === "ui://agentproto_reviews/view")
    expect(resource?.mimeType).toBe("text/html;profile=mcp-app")

    const result = await client.readResource({ uri: "ui://agentproto_reviews/view" })
    const content = result.contents[0]
    if (!content || !("text" in content)) throw new Error("expected text resource")
    expect(content.text).toContain("<!DOCTYPE html>")
    expect((content.text.match(/\.\/assets/g) ?? []).length).toBe(0)

    await client.close()
  })
})

describe("builtinPanelCatalogEntries — builtin marker + live fallback state", () => {
  it("marks every builtin entry with builtin: true and keeps the chat widget when native is absent", () => {
    const entries = builtinPanelCatalogEntries()
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      expect(entry.builtin).toBe(true)
      expect(entry.category).toBe("builtin")
    }
    expect(entries.some(e => e.appId === "@agentproto/session-chat-widget")).toBe(true)
    expect(entries.some(e => e.appId === "@agentproto/store")).toBe(true)
    expect(entries.find(e => e.appId === "@agentproto/store")?.fallback).toBeUndefined()
  })

  it("omits the chat widget once @agentproto/session-chat is installed", () => {
    const appRegistry = {
      getApp: (id: string) => (id === "@agentproto/session-chat" ? { ui: {} } : undefined),
    }
    const entries = builtinPanelCatalogEntries({ appRegistry })
    expect(entries.some(e => e.appId === "@agentproto/session-chat-widget")).toBe(false)
    // Ordering of the remaining panels stays intact (no index mis-pairing).
    expect(entries.find(e => e.appId === "@agentproto/work-board")?.toolId).toBe("agentproto_work_board")
    expect(entries.find(e => e.appId === "@agentproto/store")?.toolId).toBe("agentproto_store")
  })

  it("flags the builtin store as fallback once @agentproto/app-store is installed with a UI", () => {
    const appRegistry = {
      getApp: (id: string) => (id === "@agentproto/app-store" ? { ui: {} } : undefined),
    }
    const entries = builtinPanelCatalogEntries({ appRegistry })
    expect(entries.find(e => e.appId === "@agentproto/store")?.fallback).toBe(true)
  })

  it("keeps the builtin store live when @agentproto/app-store has no UI block", () => {
    const appRegistry = {
      getApp: (id: string) => (id === "@agentproto/app-store" ? {} : undefined),
    }
    const entries = builtinPanelCatalogEntries({ appRegistry })
    expect(entries.find(e => e.appId === "@agentproto/store")?.fallback).toBeUndefined()
  })
})

describe("isValidDeepLinkSessionId", () => {
  it("accepts a mintSessionId()-shaped id", () => {
    expect(isValidDeepLinkSessionId("sess_a3f8c1b2")).toBe(true)
  })
  it("rejects anything that isn't sess_<word chars>", () => {
    for (const bad of ["", "claude-main", "sess_", "sess_../../etc/passwd", "sess_<script>", "sess_a b"]) {
      expect(isValidDeepLinkSessionId(bad)).toBe(false)
    }
  })
})

describe("resolveBuiltinPanelUi — live-session's sessionId deep link", () => {
  it("bakes a valid sessionId into the served page's window.__APP_INIT__, pinning it", () => {
    const ui = resolveBuiltinPanelUi("@agentproto/live-session", "http://127.0.0.1:18790", "sess_a3f8c1b2")
    expect(ui).toBeDefined()
    expect(ui!.html).toContain('"sessionId":"sess_a3f8c1b2"')
  })

  it("ignores an invalid sessionId — same html as omitting it entirely", () => {
    const withBadId = resolveBuiltinPanelUi("@agentproto/live-session", "http://127.0.0.1:18790", "../etc/passwd")
    const withNone = resolveBuiltinPanelUi("@agentproto/live-session", "http://127.0.0.1:18790")
    expect(withBadId).toBeDefined()
    expect(withBadId!.html).not.toContain("etc/passwd")
    expect(withBadId!.html).toBe(withNone!.html)
  })

  it("leaves every other builtin's html untouched by a sessionId param", () => {
    const withoutSessionId = resolveBuiltinPanelUi("@agentproto/review-panel", "http://127.0.0.1:18790")
    const withSessionId = resolveBuiltinPanelUi("@agentproto/review-panel", "http://127.0.0.1:18790", "sess_a3f8c1b2")
    expect(withSessionId).toBeDefined()
    expect(withSessionId!.html).toBe(withoutSessionId!.html)
    expect(withSessionId!.html).not.toContain("sess_a3f8c1b2")
  })
})
