/**
 * `GET /store` and the retired builtin store path.
 *
 * One storefront only: the INSTALLED `@agentproto/app-store`. When it is
 * installed, `/store` and `/apps/@agentproto/store/ui` (either appId
 * spelling) redirect to its standalone UI, query string preserved. When it is
 * absent, both serve a minimal install-required page; nothing is auto
 * installed and the old builtin store is never resurrected.
 */

import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import {
  startHttpServer,
  normalizeStoreRedirectUrl,
  APP_STORE_UI_PATH,
  type RuntimeHttpServerOptions,
} from "../http-server.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { builtinPanelCatalogEntries, resolveBuiltinPanelUi } from "../builtin-apps.js"
import { createRuntimeEvents } from "../events.js"
import { createAppRegistry, type AppRegistry } from "../app-registry.js"
import type { ConversationStore } from "../conversations.js"
import type { HeartbeatRunner } from "../heartbeat.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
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
  } as unknown as ConversationStore
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

async function installAppStore(registry: AppRegistry): Promise<{ root: string }> {
  const root = await mkdtemp(join(tmpdir(), "app-store-route-"))
  const uiPath = join(root, "index.html")
  await writeFile(uiPath, "<!doctype html><title>App Store</title><p>installed store</p>", "utf8")
  registry.upsertApp({
    appId: "@agentproto/app-store",
    dir: root,
    name: "App Store",
    ui: { path: uiPath, title: "App Store", tools: ["app_catalog"] },
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
  })
  return { root }
}

async function start(registry: AppRegistry) {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
    appRegistry: registry,
  } as unknown as RuntimeHttpServerOptions)
  return { base: `http://127.0.0.1:${port}`, stop: () => http.stop() }
}

describe("installed App Store routing", () => {
  it("normalizeStoreRedirectUrl targets the installed app-store UI and preserves the query", () => {
    expect(APP_STORE_UI_PATH).toBe("/apps/@agentproto/app-store/ui")
    expect(normalizeStoreRedirectUrl("/store")).toBe("/apps/@agentproto/app-store/ui")
    expect(normalizeStoreRedirectUrl("/store?a=1&b=2")).toBe("/apps/@agentproto/app-store/ui?a=1&b=2")
    expect(normalizeStoreRedirectUrl("/store?install=%40acme%2Fgreeter")).toBe(
      "/apps/@agentproto/app-store/ui?install=%40acme%2Fgreeter",
    )
  })

  it("serves a minimal install-required page when the App Store is absent (no redirect, no install)", async () => {
    const srv = await start(createAppRegistry())
    try {
      for (const url of [
        `${srv.base}/store`,
        `${srv.base}/store?install=%40acme%2Fgreeter`,
        `${srv.base}/apps/@agentproto/store/ui`,
        `${srv.base}/apps/%40agentproto%2Fstore/ui`,
      ]) {
        const res = await fetch(url, { redirect: "manual" })
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toContain("text/html")
        const html = await res.text()
        expect(html).toContain("App Store not installed")
        expect(html).toContain("@agentproto/app-store")
        expect(html).toContain("never installs automatically")
      }
    } finally {
      await srv.stop()
    }
  })

  it("redirects /store and the retired builtin path to the installed App Store", async () => {
    const registry = createAppRegistry()
    const { root } = await installAppStore(registry)
    const srv = await start(registry)
    try {
      const res = await fetch(`${srv.base}/store`, { redirect: "manual" })
      expect(res.status).toBe(302)
      expect(res.headers.get("location")).toBe("/apps/@agentproto/app-store/ui")

      const res2 = await fetch(`${srv.base}/store?install=%40acme%2Fgreeter`, { redirect: "manual" })
      expect(res2.status).toBe(302)
      expect(res2.headers.get("location")).toBe("/apps/@agentproto/app-store/ui?install=%40acme%2Fgreeter")

      for (const legacy of [
        `${srv.base}/apps/@agentproto/store/ui`,
        `${srv.base}/apps/%40agentproto%2Fstore/ui`,
      ]) {
        const old = await fetch(`${legacy}?install=%40acme%2Fgreeter`, { redirect: "manual" })
        expect(old.status).toBe(302)
        expect(old.headers.get("location")).toBe("/apps/@agentproto/app-store/ui?install=%40acme%2Fgreeter")
      }
    } finally {
      await srv.stop()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("the retired builtin store is gone from the builtin panel surface", () => {
    expect(resolveBuiltinPanelUi("@agentproto/store", "http://127.0.0.1:0")).toBeUndefined()
    expect(builtinPanelCatalogEntries().map(e => e.appId)).not.toContain("@agentproto/store")
  })
})
