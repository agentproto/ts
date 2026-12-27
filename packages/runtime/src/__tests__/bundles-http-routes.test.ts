/**
 * Capability-bundle authoring over HTTP (PLAN D phase 1) — the REST twin of
 * `bundle_list`/`bundle_create`/`bundle_update`/`bundle_delete`. Exercises
 * the real REST layer via `startHttpServer`, same pattern as
 * user-presets-http-routes.test.ts.
 *
 * `loadBundles`/`createBundle`/etc always resolve against
 * `~/.agentproto/bundles.json` — no path override — so every test runs with
 * `HOME` pointed at a throwaway tmp dir and restores it afterward.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

interface BundleShape {
  id: string
  label: string
  mcpImports: string[]
  includeDaemon?: boolean
  skills: string[]
  dangling?: string[]
}

describe("capability bundles — REST routes", () => {
  let realHome: string | undefined
  let fakeHome: string

  beforeEach(() => {
    realHome = process.env.HOME
    fakeHome = mkdtempSync(join(tmpdir(), "agentproto-fakehome-bundles-"))
    process.env.HOME = fakeHome
  })

  afterEach(() => {
    process.env.HOME = realHome
    rmSync(fakeHome, { recursive: true, force: true })
  })

  async function withServer(
    fn: (base: string) => Promise<void>,
    token?: string,
    sessions?: SessionsRegistry,
  ): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      ...(token ? { token } : {}),
      ...(sessions ? { sessions } : {}),
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  it("POST /bundles creates a bundle, GET reflects it (with dangling: [])", async () => {
    await withServer(async base => {
      const createRes = await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Research", skills: ["dataviz"] }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { bundle: BundleShape }
      expect(created.bundle).toMatchObject({ id: "research", label: "Research", skills: ["dataviz"] })

      const listRes = await fetch(`${base}/bundles`)
      const listed = (await listRes.json()) as { bundles: BundleShape[] }
      // No proxyImport configured: the built-in `browser` bundle is not listed.
      expect(listed.bundles.map(b => b.id)).toEqual(["research"])
      expect(listed.bundles[0]).toMatchObject({ id: "research", dangling: [] })
    })
  })

  it("POST /bundles rejects an unknown mcpImports id with 400 invalid_input", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Research", mcpImports: ["ghost"] }),
      })
      expect(res.status).toBe(400)
      expect((await res.json()) as { error: string }).toMatchObject({ error: "invalid_input" })

      const listed = (await (await fetch(`${base}/bundles`)).json()) as { bundles: BundleShape[] }
      expect(listed.bundles.map(b => b.id)).toEqual([])
    })
  })

  it("POST /bundles rejects a duplicate id — use PUT to update", async () => {
    await withServer(async base => {
      await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Research" }),
      })
      const dup = await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Again" }),
      })
      expect(dup.status).toBe(400)
    })
  })

  it("PUT /bundles/:id merges onto the existing bundle; 404s an unknown id", async () => {
    await withServer(async base => {
      await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Research", skills: ["dataviz"] }),
      })
      const updateRes = await fetch(`${base}/bundles/research`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeDaemon: true }),
      })
      expect(updateRes.status).toBe(200)
      const updated = (await updateRes.json()) as { bundle: BundleShape }
      expect(updated.bundle).toMatchObject({ id: "research", label: "Research", includeDaemon: true, skills: ["dataviz"] })

      const missing = await fetch(`${base}/bundles/ghost`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "x" }),
      })
      expect(missing.status).toBe(404)
    })
  })

  it("POST /bundles stores provides, and GET ?capability= keeps both bundles that declare it", async () => {
    await withServer(async base => {
      for (const body of [
        { id: "mail-read", label: "Mail (read-only)", provides: [{ capability: "mail", access: "read" }] },
        { id: "mail-draft", label: "Mail (drafts)", provides: [{ capability: "mail", access: "write" }] },
        { id: "legacy", label: "Legacy" },
      ]) {
        const res = await fetch(`${base}/bundles`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        expect(res.status, body.id).toBe(201)
      }

      const created = (await (
        await fetch(`${base}/bundles`)
      ).json()) as { bundles: Array<BundleShape & { provides?: Array<{ capability: string; access: string }> }> }
      expect(created.bundles.find(b => b.id === "mail-draft")?.provides).toEqual([{ capability: "mail", access: "write" }])
      expect(created.bundles.find(b => b.id === "legacy")?.provides).toBeUndefined()

      const filtered = (await (await fetch(`${base}/bundles?capability=mail`)).json()) as {
        bundles: Array<BundleShape & { provides?: Array<{ capability: string; access: string }> }>
      }
      expect(filtered.bundles.map(b => b.id)).toEqual(["mail-read", "mail-draft"])

      const none = (await (await fetch(`${base}/bundles?capability=files`)).json()) as { bundles: BundleShape[] }
      expect(none.bundles).toEqual([])
    })
  })

  it("PUT /bundles/:id replaces provides wholesale, and a duplicate capability is refused with 400", async () => {
    await withServer(async base => {
      await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "mail-read", label: "Mail", provides: [{ capability: "mail", access: "read" }] }),
      })
      const putRes = await fetch(`${base}/bundles/mail-read`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provides: [
            { capability: "mail", access: "read" },
            { capability: "mail", access: "write" },
          ],
        }),
      })
      expect(putRes.status).toBe(400)
      expect((await putRes.json()) as { error: string }).toMatchObject({ error: "invalid_input" })

      // The refused update left the stored bundle alone.
      const listed = (await (await fetch(`${base}/bundles`)).json()) as {
        bundles: Array<BundleShape & { provides?: Array<{ capability: string; access: string }> }>
      }
      expect(listed.bundles[0]?.provides).toEqual([{ capability: "mail", access: "read" }])
    })
  })

  it("DELETE /bundles/:id removes a bundle; 404s on an unknown id", async () => {
    await withServer(async base => {
      await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "throwaway", label: "Throwaway" }),
      })

      const delRes = await fetch(`${base}/bundles/throwaway`, { method: "DELETE" })
      expect(delRes.status).toBe(200)
      expect((await delRes.json()) as { deleted: boolean }).toMatchObject({ deleted: true })

      const listed = (await (await fetch(`${base}/bundles`)).json()) as { bundles: BundleShape[] }
      expect(listed.bundles.map(b => b.id)).toEqual([])

      const missing = await fetch(`${base}/bundles/ghost`, { method: "DELETE" })
      expect(missing.status).toBe(404)
    })
  })

  it("flags a dangling mcpImports id once the underlying import is removed", async () => {
    await withServer(async base => {
      // Import via the daemon-internal store directly (no HTTP route needed
      // for this fixture — /mcps/imports is exercised elsewhere).
      const { saveImportedMcps, addImport } = await import("../mcp/imports.js")
      await saveImportedMcps(
        addImport(
          { version: 1, imports: [] },
          {
            snapshot: {
              id: "imp1",
              source: "workspace",
              scope: "global",
              name: "chrome-devtools",
              type: "stdio",
              command: "npx",
            },
          },
        ),
      )
      await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "research", label: "Research", mcpImports: ["imp1"] }),
      })

      // Remove the import out from under the bundle.
      const { removeImport, loadImportedMcps } = await import("../mcp/imports.js")
      await saveImportedMcps(removeImport(await loadImportedMcps(), "imp1"))

      const listed = (await (await fetch(`${base}/bundles`)).json()) as { bundles: BundleShape[] }
      expect(listed.bundles[0]).toMatchObject({ id: "research", dangling: ["imp1"] })
    })
  })

  it("requires confirmation to delete an import mounted in an active session", async () => {
    const { saveImportedMcps, loadImportedMcps } = await import("../mcp/imports.js")
    const id = "workspace:global:example"
    await saveImportedMcps({ version: 1, imports: [{
      id, alias: "example", addedAt: "2026-01-01T00:00:00Z",
      snapshot: { id, source: "workspace", scope: "global", name: "example", type: "stdio" },
    }] })
    const registry = createSessionsRegistry({ persist: false })
    const mount = `/mcp/imported/${encodeURIComponent(id)}`
    const token = "test-import-removal-token"
    await withServer(async base => {
      const session = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: fakeHome,
        adapterSlug: "fake",
        agentSession: { sessionId: "active-mount", async *send() {}, async cancel() {}, async close() {} },
        mcpServers: [{ name: "renamed", transport: "http", ref: `${base}${mount}` }],
      })
      const url = `${base}/mcps/imports/${encodeURIComponent(id)}`
      const request = { method: "DELETE", headers: { authorization: `Bearer ${token}` } }
      const refused = await fetch(url, request)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toEqual({ error: "import_in_use", sessionIds: [session.id] })
      expect((await loadImportedMcps()).imports.map(entry => entry.id)).toEqual([id])

      const removed = await fetch(`${url}?confirmInUse=true`, request)
      expect(removed.status).toBe(200)
      expect((await loadImportedMcps()).imports).toEqual([])
    }, token, registry)
  })

  it("gates the mutating routes behind the per-boot token, same as /user-presets", async () => {
    const TOKEN = "test-secret-token"
    await withServer(async base => {
      const noAuthPost = await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "gated", label: "Gated" }),
      })
      expect(noAuthPost.status).toBe(401)

      const withAuthPost = await fetch(`${base}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ id: "gated", label: "Gated" }),
      })
      expect(withAuthPost.status).toBe(201)

      const noAuthPut = await fetch(`${base}/bundles/gated`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "x" }),
      })
      expect(noAuthPut.status).toBe(401)

      const noAuthDelete = await fetch(`${base}/bundles/gated`, { method: "DELETE" })
      expect(noAuthDelete.status).toBe(401)

      // GET stays ungated (loopback read), same as /user-presets.
      const getRes = await fetch(`${base}/bundles`)
      expect(getRes.status).toBe(200)
    }, TOKEN)
  })
})

// ── tiny stubs (mirror user-presets-http-routes.test.ts) ──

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
