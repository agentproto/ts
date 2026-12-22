/**
 * Standalone app UI host — GET /apps/:appId/ui serves an installed app's
 * html with the REST `window.McpApp` bridge injected, and
 * POST /apps/:appId/tool-call runs the exact `app_tool_call` chain
 * (`performAppToolCall`: ui.tools allowlist → dispatchTool/callImportedTool)
 * over REST. Exercises the real REST layer via `startHttpServer`, same
 * pattern as workspaces-http-routes.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import { workBoardApp, liveSessionApp, sessionChatApp } from "@agentproto/apps"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { mintAppEmbedToken } from "../embed-tokens.js"
import { PUBLIC_BASE_HEADER, signPublicBase } from "../public-origins.js"
import { createRuntimeEvents } from "../events.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { DeviceAccessStore, setDeviceAccessStoreForTests } from "../devices/access.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const APP_ID = "@agentproto/media-viewer"

const APP_HTML = `<!doctype html>
<html>
<head><title>Media Viewer</title></head>
<body>
<div id="grid">media-viewer-marker</div>
<script>
window.McpApp.connect().then(function (bridge) { window.__bridge = bridge; });
</script>
</body>
</html>
`

describe("standalone app UI host — REST routes", () => {
  let dir: string
  let uiPath: string
  let appRegistry: AppRegistry
  let dispatched: Array<{ name: string; args: Record<string, unknown> }>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-app-ui-"))
    uiPath = join(dir, "ui.html")
    await writeFile(uiPath, APP_HTML, "utf8")
    dispatched = []
    appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "Media Viewer", tools: ["directory_list", "file_info"] },
    })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  async function withServer(
    fn: (base: string) => Promise<void>,
    extra?: Partial<RuntimeHttpServerOptions>,
  ): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry,
      appToolCallDeps: {
        dispatchTool: async (name, args) => {
          dispatched.push({ name, args })
          return `dispatched:${name}`
        },
      },
      ...extra,
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  it("GET /apps/:appId/ui serves the html with the REST bridge injected", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
      expect(res.headers.get("x-frame-options")).toBeNull()
      const html = await res.text()
      expect(html).toContain("media-viewer-marker")
      // Bridge injected before the app's own script, pointing at ./tool-call.
      expect(html.indexOf('var toolTarget = "./tool-call"')).toBeGreaterThan(-1)
      expect(html.indexOf('var toolTarget = "./tool-call"')).toBeLessThan(html.indexOf("media-viewer-marker"))
    })
  })

  it("injects an https base URL when a reverse proxy forwards https", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui`, {
        headers: { "x-forwarded-proto": "https, http" },
      })
      const expected = base.replace(/^http:/, "https:")
      expect(await res.text()).toContain(
        `window.__AGENTPROTO_BASEURL__=${JSON.stringify(expected)}`,
      )
    })
  })

  it("prefers AGENTPROTO_PUBLIC_HTTP_ORIGIN over request headers", async () => {
    vi.stubEnv("AGENTPROTO_PUBLIC_HTTP_ORIGIN", " https://apps.example.test/// ")
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui`, {
        headers: { "x-forwarded-proto": "http" },
      })
      expect(await res.text()).toContain(
        'window.__AGENTPROTO_BASEURL__="https://apps.example.test"',
      )
    })
  })

  it("injects an https base URL for an X-Forwarded-Host that carries no X-Forwarded-Proto", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui`, {
        headers: { "x-forwarded-host": "abc.trycloudflare.com" },
      })
      expect(await res.text()).toContain(
        'window.__AGENTPROTO_BASEURL__="https://abc.trycloudflare.com"',
      )
    })
  })

  it("injects the daemon-signed public base, /d/<id> prefix included, and ignores a spoofed one", async () => {
    await withServer(async base => {
      const prefixed = "https://fp.agentproto.cloud/d/fp"
      const trusted = await fetch(`${base}/apps/${APP_ID}/ui`, {
        headers: { [PUBLIC_BASE_HEADER]: signPublicBase(prefixed) },
      })
      expect(await trusted.text()).toContain(`window.__AGENTPROTO_BASEURL__=${JSON.stringify(prefixed)}`)

      for (const spoof of ["https://evil.example/d/x", `${Buffer.from("https://evil.example").toString("base64url")}.AAAA`]) {
        const res = await fetch(`${base}/apps/${APP_ID}/ui`, { headers: { [PUBLIC_BASE_HEADER]: spoof } })
        const html = await res.text()
        expect(html).not.toContain("evil.example")
        expect(html).toContain(`window.__AGENTPROTO_BASEURL__=${JSON.stringify(base)}`)
      }
    })
  })

  it("GET /apps/:appId/ui does not permit an arbitrary public origin to frame it", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui`)
      const csp = res.headers.get("content-security-policy")
      expect(csp).not.toContain("*")
      expect(csp).not.toContain("https://evil.example")
    })
  })

  it("GET /apps/:appId/ui includes a configured extra frame-ancestor source", async () => {
    await withServer(
      async base => {
        const res = await fetch(`${base}/apps/${APP_ID}/ui`)
        const csp = res.headers.get("content-security-policy")
        expect(csp).toContain("https://panel.example")
        expect(csp).toContain("vscode-webview:")
      },
      { frameAncestors: ["https://panel.example"] },
    )
  })

  it("GET /apps/:appId/ui/ (trailing slash, e.g. a reload after the SPA router's rewrite) serves the same app", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui/?session=sess_x`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain("media-viewer-marker")
    })
  })

  it("GET with a %2F-encoded appId serves the same app", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(APP_ID)}/ui`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain("media-viewer-marker")
    })
  })

  it("GET with ?embed=1 drops the anti-framing headers for the daemon's own origin (iframe navigation)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?session=sess_1&embed=1`, {
        headers: { "sec-fetch-dest": "iframe", origin: base },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("x-frame-options")).toBeNull()
      expect(res.headers.get("content-security-policy")).toBeNull()
      expect(await res.text()).toContain("media-viewer-marker")
    })
  })

  it("GET with ?embed=1 drops the headers for a vscode-webview:// origin", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1`, {
        headers: { "sec-fetch-dest": "iframe", origin: "vscode-webview://webview-abc123" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("x-frame-options")).toBeNull()
      expect(res.headers.get("content-security-policy")).toBeNull()
    })
  })

  it("GET with ?embed=1 drops the headers for an app-declared csp.frameDomains origin", async () => {
    appRegistry.upsertApp({
      appId: APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        title: "Media Viewer",
        tools: ["directory_list", "file_info"],
        csp: { frameDomains: ["https://panel.example"] },
      },
    })
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1`, {
        headers: { "sec-fetch-dest": "iframe", origin: "https://panel.example" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("x-frame-options")).toBeNull()
      expect(res.headers.get("content-security-policy")).toBeNull()
    })
  })

  it("GET with ?embed=1 and NO Origin/Referer keeps the anti-framing headers (no-referrer refusal)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?session=sess_1&embed=1`, {
        headers: { "sec-fetch-dest": "iframe" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("x-frame-options")).toBeNull()
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
    })
  })

  it("GET with ?embed=1 and a non-iframe sec-fetch-dest keeps the default headers (top-level navigation)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1`, {
        headers: { "sec-fetch-dest": "document", origin: base },
      })
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
    })
  })

  it("GET with ?embed=1 from a non-embedder origin keeps the default headers (Referer-only fallback refused)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1`, {
        headers: { "sec-fetch-dest": "iframe", referer: "http://evil.example/page" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
    })
  })

  it("GET with a cross-origin hostile embed is refused outright by guardBrowserOrigin", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?session=sess_1&embed=1`, {
        headers: { "sec-fetch-dest": "iframe", origin: "https://evil.com" },
      })
      expect(res.status).toBe(403)
    })
  })

  it("GET with a non-1 embed value keeps the default anti-framing headers", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=0`)
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
    })
  })

  it("GET with ?embed=1 and a valid per-boot embed token drops the headers with no Origin/Referer at all (Claude Desktop widget case)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?session=sess_1&embed=1&et=${mintAppEmbedToken(APP_ID)}`, {
        headers: { "sec-fetch-dest": "iframe" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("x-frame-options")).toBeNull()
      expect(res.headers.get("content-security-policy")).toBeNull()
      expect(await res.text()).toContain("media-viewer-marker")
    })
  })

  it("GET with ?embed=1 and an INVALID embed token keeps the headers and names the refusal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await withServer(async base => {
        const res = await fetch(`${base}/apps/${APP_ID}/ui?session=sess_1&embed=1&et=stale-or-forged`, {
          headers: { "sec-fetch-dest": "iframe" },
        })
        expect(res.status).toBe(200)
        expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
        const warned = warn.mock.calls.find(call => String(call[0]).includes("[app-ui] embed refused"))
        expect(warned).toBeDefined()
        expect(String(warned![0])).toContain('"embedToken":true')
      })
    } finally {
      warn.mockRestore()
    }
  })

  it("a valid embed token with a non-iframe sec-fetch-dest still keeps the headers", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1&et=${mintAppEmbedToken(APP_ID)}`, {
        headers: { "sec-fetch-dest": "document", origin: base },
      })
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
    })
  })

  it("OPTIONS preflight for a token-bearing widget embed grants the PNA acknowledgement", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1&et=${mintAppEmbedToken(APP_ID)}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-private-network": "true",
        },
      })
      expect(res.status).toBe(204)
      expect(res.headers.get("access-control-allow-private-network")).toBe("true")
      expect(res.headers.get("access-control-allow-origin")).toBe("https://claude.ai")
    })
  })

  it("OPTIONS preflight WITHOUT a valid token keeps the untrusted-origin posture", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1&et=forged`, {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-private-network": "true",
        },
      })
      expect(res.status).toBe(204)
      expect(res.headers.get("access-control-allow-private-network")).toBeNull()
      expect(res.headers.get("access-control-allow-origin")).toBe("*")
    })
  })

  it("GET for an unknown app 404s", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/@nope/nothing/ui`)
      expect(res.status).toBe(404)
      const body = (await res.json()) as { error: string }
      expect(body.error).toContain("not installed")
    })
  })

  it("POST /apps/:appId/tool-call dispatches an allowlisted tool and returns the MCP envelope", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "directory_list", args: { path: "." } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ type: string; text: string }>; isError?: boolean }
      expect(body.isError).toBeUndefined()
      expect(JSON.parse(body.content[0]!.text)).toBe("dispatched:directory_list")
      expect(dispatched).toEqual([{ name: "directory_list", args: { path: "." } }])
    })
  })

  it("POST refuses a tool outside the ui.tools allowlist (isError envelope, nothing dispatched)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "command_execute", args: { command: "rm" } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
      expect(body.isError).toBe(true)
      expect(body.content[0]!.text).toContain("allowlist")
      expect(dispatched).toEqual([])
    })
  })

  it("POST unwraps the bundled UIs' app_tool_call meta-call", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool: "app_tool_call",
          args: { appId: APP_ID, tool: "file_info", args: { path: "a.png" } },
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
      expect(body.isError).toBeUndefined()
      expect(dispatched).toEqual([{ name: "file_info", args: { path: "a.png" } }])
    })
  })

  it("POST refuses a meta-call nested inside a meta-call", async () => {
    appRegistry.upsertApp({
      appId: APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        title: "Media Viewer",
        tools: ["directory_list", "file_info", "app_tool_call"],
      },
    })
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool: "app_tool_call",
          args: {
            tool: "app_tool_call",
            args: { appId: "@other/app", tool: "file_info", args: {} },
          },
        }),
      })
      expect(res.status).toBe(400)
      expect(dispatched).toEqual([])
    })
  })

  it("POST refuses a nested app_tool_call from a device token scoped to this app, before dispatch, and keeps simple and non-meta calls working", async () => {
    const OTHER_APP_ID = "@other/app"
    appRegistry.upsertApp({
      appId: OTHER_APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "Other", tools: ["file_info", "directory_list"] },
    })
    appRegistry.upsertApp({
      appId: APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "Media Viewer", tools: ["directory_list", "file_info", "app_tool_call"] },
    })
    const store = new DeviceAccessStore({ persist: false })
    setDeviceAccessStoreForTests(store)
    try {
      const offer = store.offer({ grant: { apps: [APP_ID] } })
      const request = store.request({ offer: offer.code, deviceName: "Test phone", platform: "test" })
      expect(request.ok).toBe(true)
      if (!request.ok) return
      expect(store.decide(request.requestId, "approve")).toBe(true)
      const polled = store.poll(request.requestId, request.pollSecret)
      expect(polled).toMatchObject({ ok: true, status: "approved" })
      if (!polled.ok || polled.status !== "approved") return
      const token = polled.token
      await withServer(async base => {
        const call = (body: unknown) =>
          fetch(`${base}/apps/${APP_ID}/tool-call`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          })
        const nested = await call({
          tool: "app_tool_call",
          args: {
            tool: "app_tool_call",
            args: { appId: OTHER_APP_ID, tool: "file_info", args: {} },
          },
        })
        expect(nested.status).toBe(400)
        expect(await nested.json()).toMatchObject({
          error: "bad_request",
          message: expect.stringContaining('cannot wrap another "app_tool_call"'),
        })
        expect(dispatched).toEqual([])

        const simple = await call({
          tool: "app_tool_call",
          args: { appId: APP_ID, tool: "file_info", args: { path: "a.png" } },
        })
        expect(simple.status).toBe(200)
        expect(dispatched).toEqual([{ name: "file_info", args: { path: "a.png" } }])
        dispatched.length = 0

        const plain = await call({ tool: "directory_list", args: { path: "." } })
        expect(plain.status).toBe(200)
        expect(dispatched).toEqual([{ name: "directory_list", args: { path: "." } }])
      })
    } finally {
      setDeviceAccessStoreForTests(undefined)
    }
  })

  it("POST refuses a meta-call naming a different app", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool: "app_tool_call",
          args: { appId: "@other/app", tool: "file_info" },
        }),
      })
      expect(res.status).toBe(400)
      expect(dispatched).toEqual([])
    })
  })

  it("POST with a malformed body 400s", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: {} }),
      })
      expect(res.status).toBe(400)
    })
  })

  it("GET /ui with a valid token and a non-iframe sec-fetch-dest (the blob pass-through FETCH) logs no embed refusal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await withServer(async base => {
        const res = await fetch(`${base}/apps/${APP_ID}/ui?embed=1&et=${mintAppEmbedToken(APP_ID)}`, {
          headers: { "sec-fetch-dest": "empty", origin: "null" },
        })
        expect(res.status).toBe(200)
        expect(await res.text()).toContain("media-viewer-marker")
        expect(warn.mock.calls.find(call => String(call[0]).includes("[app-ui] embed refused"))).toBeUndefined()
      })
    } finally {
      warn.mockRestore()
    }
  })

  // ── Blob-frame widget path: an opaque (`Origin: null`) blob: document
  // reaching the daemon with the per-boot embed token on every request.
  it("POST /apps/:appId/tool-call from a null Origin with a valid embed token dispatches", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call?et=${mintAppEmbedToken(APP_ID)}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "null" },
        body: JSON.stringify({ tool: "directory_list", args: { path: "/tmp" } }),
      })
      expect(res.status).toBe(200)
      expect(dispatched).toEqual([{ name: "directory_list", args: { path: "/tmp" } }])
    })
  })

  it("POST /apps/:appId/tool-call from a null Origin with a FORGED token still 403s", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${APP_ID}/tool-call?et=forged`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "null" },
        body: JSON.stringify({ tool: "directory_list" }),
      })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe("forbidden_origin")
      expect(dispatched).toEqual([])
    })
  })

  it("POST /mcp from a null Origin passes the origin gate with a valid token and 403s with a forged one", async () => {
    await withServer(async base => {
      const call = (et: string) =>
        fetch(`${base}/mcp?et=${et}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            origin: "null",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        })
      const ok = await call(mintAppEmbedToken(APP_ID))
      expect(ok.status).toBe(200)
      const forged = await call("forged")
      expect(forged.status).toBe(403)
      expect(((await forged.json()) as { error: string }).error).toBe("mcp_forbidden_origin")
    })
  })

  it("mutating /sessions-class routes (checkSessionsToken) accept a valid embed token from a null Origin", async () => {
    await withServer(
      async base => {
        // /files/upload shares the mutating-/sessions gate; with the gate
        // passed it 400s on the missing cwd/name, never 401.
        const ok = await fetch(`${base}/files/upload?et=${mintAppEmbedToken(APP_ID)}`, {
          method: "POST",
          headers: { origin: "null" },
          body: "x",
        })
        expect(ok.status).toBe(400)
        const forged = await fetch(`${base}/files/upload?et=forged`, {
          method: "POST",
          headers: { origin: "null" },
          body: "x",
        })
        expect(forged.status).toBe(401)
      },
      { token: "per-boot-sessions-secret" },
    )
  })

  it("blocks a non-allowlisted browser origin's drive-by on both routes", async () => {
    await withServer(async base => {
      const ui = await fetch(`${base}/apps/${APP_ID}/ui`, {
        headers: { origin: "http://evil.example" },
      })
      expect(ui.status).toBe(403)
      const call = await fetch(`${base}/apps/${APP_ID}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://evil.example" },
        body: JSON.stringify({ tool: "directory_list" }),
      })
      expect(call.status).toBe(403)
      expect(dispatched).toEqual([])
    })
  })

  it("routes 404 when no appRegistry is wired", async () => {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const res = await fetch(`http://127.0.0.1:${port}/apps/${APP_ID}/ui`)
      expect(res.status).toBe(404)
    } finally {
      await http.stop()
    }
  })
})

/**
 * `ui.build` — the daemon builds a declared-but-missing/stale `ui.path`
 * bundle before serving it (app-ui-build.ts's `ensureAppUiBuilt`), rather
 * than 404ing. A separate appId/dir per test so each gets its own
 * `AppRegistry` record without touching the REST-routes describe's shared
 * `uiPath`.
 */
describe("standalone app UI host — ui.build", () => {
  const BUILD_APP_ID = "@test/ui-build-app"
  let dir: string
  let uiPath: string
  let appRegistry: AppRegistry

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-app-ui-build-http-"))
    uiPath = join(dir, ".agentproto", "ui", "index.html")
    appRegistry = createAppRegistry()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry,
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  it("builds a missing bundle on the first request, then serves it", async () => {
    appRegistry.upsertApp({
      appId: BUILD_APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        build: {
          command: `mkdir -p "${join(dir, ".agentproto", "ui")}" && printf '<html>built-marker</html>' > "${uiPath}"`,
        },
      },
    })
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      // A trivial build finishes well inside the non-blocking fast-path
      // window, so this lands directly on the real content — no polling
      // needed in this test.
      expect(await res.text()).toContain("built-marker")
    })
  })

  it("a slow build in flight serves a self-refreshing 'building' page instead of blocking the request", async () => {
    appRegistry.upsertApp({
      appId: BUILD_APP_ID,
      dir,
      name: "Slow Build App",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        build: {
          command:
            `sleep 0.6 && mkdir -p "${join(dir, ".agentproto", "ui")}" && printf '<html>slow-built</html>' > "${uiPath}"`,
        },
      },
    })
    await withServer(async base => {
      const started = Date.now()
      const res = await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)
      expect(Date.now() - started).toBeLessThan(500)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      const body = await res.text()
      expect(body).toContain('data-agentproto-ui-status="building"')
      expect(body).toContain("Slow Build App")
      expect(body).toMatch(/<meta http-equiv="refresh"/)

      // Poll like the meta-refresh would, until the background build lands.
      let final = body
      for (let i = 0; i < 20 && final.includes("building"); i++) {
        await new Promise(r => setTimeout(r, 100))
        final = await (await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)).text()
      }
      expect(final).toContain("slow-built")
    })
  })

  it("a failing build surfaces a readable HTML error page, not raw JSON", async () => {
    appRegistry.upsertApp({
      appId: BUILD_APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, build: { command: `echo boom 1>&2 && exit 3` } },
    })
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)
      expect(res.status).toBe(500)
      expect(res.headers.get("content-type")).toContain("text/html")
      const body = await res.text()
      expect(body).not.toMatch(/^\s*\{"error"/)
      expect(body).toContain("exit 3")
      expect(body).toContain("boom")
    })
  })

  it("no ui.build and a missing bundle is a readable HTML error page naming the path, not raw JSON", async () => {
    appRegistry.upsertApp({
      appId: BUILD_APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath },
    })
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)
      expect(res.status).toBe(500)
      expect(res.headers.get("content-type")).toContain("text/html")
      const body = await res.text()
      expect(body).not.toMatch(/^\s*\{"error"/)
      expect(body).toContain(uiPath)
      expect(body).toContain("ui.build")
    })
  })

  it("a removed app dir is a readable HTML error page naming the dir", async () => {
    const goneDir = join(dir, "gone-app")
    await mkdir(goneDir, { recursive: true })
    const goneUiPath = join(goneDir, "index.html")
    appRegistry.upsertApp({
      appId: BUILD_APP_ID,
      dir: goneDir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: goneUiPath },
    })
    await rm(goneDir, { recursive: true, force: true })

    await withServer(async base => {
      const res = await fetch(`${base}/apps/${BUILD_APP_ID}/ui`)
      expect(res.status).toBe(500)
      expect(res.headers.get("content-type")).toContain("text/html")
      const body = await res.text()
      expect(body).not.toMatch(/^\s*\{"error"/)
      expect(body).toContain(goneDir)
      expect(body).toContain("no longer exists")
    })
  })
})

/**
 * Builtin-panel fallback — `resolveBuiltinPanelUi` (builtin-apps.ts) lets
 * `GET /apps/:appId/ui` / `POST /apps/:appId/tool-call` serve a builtin
 * panel (never persisted to `AppRegistry`, so `appRegistry.getApp` always
 * misses for one) the same way they already serve an installed app's.
 * `appRegistry` here is deliberately empty — the point is that the FALLBACK
 * carries the whole route without any installed-app record at all.
 */
describe("standalone app UI host — builtin panel fallback", () => {
  let appRegistry: AppRegistry
  let dispatched: Array<{ name: string; args: Record<string, unknown> }>

  beforeEach(() => {
    appRegistry = createAppRegistry()
    dispatched = []
  })

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry,
      appToolCallDeps: {
        dispatchTool: async (name, args) => {
          dispatched.push({ name, args })
          return `dispatched:${name}`
        },
      },
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  it("GET serves the work-board builtin's html with the REST bridge injected", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/ui`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      const html = await res.text()
      expect(html).toContain("agentproto work board")
      expect(html.indexOf('var toolTarget = "./tool-call"')).toBeGreaterThan(-1)
    })
  })

  it("GET re-bakes live-session's httpBaseUrl to the REQUESTING daemon's real origin, not its static default", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(liveSessionApp.id!)}/ui`)
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain(`"httpBaseUrl":"${base}"`)
      expect(html).not.toContain("127.0.0.1:18790")
    })
  })

  it("GET bakes a valid ?sessionId= into live-session's initData, pinning its focus", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(liveSessionApp.id!)}/ui?sessionId=sess_a3f8c1b2`)
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('"sessionId":"sess_a3f8c1b2"')
    })
  })

  it("GET ignores an invalid ?sessionId= — same page as omitting it, never reflected raw", async () => {
    await withServer(async base => {
      const [withBadId, withNone] = await Promise.all([
        fetch(`${base}/apps/${encodeURIComponent(liveSessionApp.id!)}/ui?sessionId=../../../etc/passwd`).then(r => r.text()),
        fetch(`${base}/apps/${encodeURIComponent(liveSessionApp.id!)}/ui`).then(r => r.text()),
      ])
      expect(withBadId).not.toContain("etc/passwd")
      expect(withBadId).toBe(withNone)
    })
  })

  it("GET ignores ?sessionId= for every other builtin — the html is byte-identical either way", async () => {
    await withServer(async base => {
      const [withSessionId, withoutSessionId] = await Promise.all([
        fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/ui?sessionId=sess_a3f8c1b2`).then(r => r.text()),
        fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/ui`).then(r => r.text()),
      ])
      expect(withSessionId).toBe(withoutSessionId)
      expect(withSessionId).not.toContain("sess_a3f8c1b2")
    })
  })

  it("GET 404s for an appId that is neither installed nor a builtin", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/@nope/nothing/ui`)
      expect(res.status).toBe(404)
      const body = (await res.json()) as { error: string }
      expect(body.error).toContain("not installed")
    })
  })

  it("GET 404s for the session-chat widget — it has no standalone content of its own", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(sessionChatApp.id!)}/ui`)
      expect(res.status).toBe(404)
    })
  })

  it("POST dispatches a tool the builtin's OWN ui.tools declares (task_list, work-board)", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "task_list", args: { full: true } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
      expect(body.isError).toBeUndefined()
      expect(JSON.parse(body.content[0]!.text)).toBe("dispatched:task_list")
      expect(dispatched).toEqual([{ name: "task_list", args: { full: true } }])
    })
  })

  it("POST refuses a tool NOT in the builtin's declared ui.tools allowlist — the security-critical case", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "command_execute", args: { command: "rm -rf /" } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
      expect(body.isError).toBe(true)
      expect(body.content[0]!.text).toContain("allowlist")
      // Never reached dispatchTool — refused before dispatch, not after.
      expect(dispatched).toEqual([])
    })
  })

  it("POST 404-shaped-refuses for an appId that is neither installed nor a builtin", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/@nope/nothing/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "task_list" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
      expect(body.isError).toBe(true)
      expect(body.content[0]!.text).toContain("not installed")
      expect(dispatched).toEqual([])
    })
  })

  it("blocks a non-allowlisted browser origin's drive-by on the builtin fallback too", async () => {
    await withServer(async base => {
      const ui = await fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/ui`, {
        headers: { origin: "http://evil.example" },
      })
      expect(ui.status).toBe(403)
      const call = await fetch(`${base}/apps/${encodeURIComponent(workBoardApp.id!)}/tool-call`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://evil.example" },
        body: JSON.stringify({ tool: "task_list" }),
      })
      expect(call.status).toBe(403)
      expect(dispatched).toEqual([])
    })
  })
})

// ── tiny stubs (mirror workspaces-http-routes.test.ts) ──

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

/**
 * Shell delivery — `GET /apps/:appId/ui` and `GET /apps/:appId/ui/assets/:file`
 * negotiate `accept-encoding` (br, then gzip), validate with a strong etag
 * (304 on `if-none-match`), and the assets route serves a flat, validated
 * file name from the ui dir's `assets/` behind the page's exact gate. Raw
 * `node:http` requests here, not `fetch`: fetch transparently decodes bodies
 * and normalizes `..` out of URLs, both of which would hide what's tested.
 */
describe("standalone app UI host — shell delivery", () => {
  const SHELL_APP_ID = "@agentproto/shell-app"
  const BEARER = "shell-bearer-secret"
  const BIG_SCRIPT = `<script type="module">${"console.log('shell-delivery-padding');\n".repeat(400)}</script>`
  let dir: string
  let uiPath: string
  let appRegistry: AppRegistry

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-app-ui-shell-"))
    uiPath = join(dir, "index.html")
    await writeFile(uiPath, `<!doctype html><html><head></head><body>shell-marker${BIG_SCRIPT}</body></html>`, "utf8")
    await mkdir(join(dir, "assets"))
    await writeFile(join(dir, "assets", "index-abc123.js"), `export const x = "asset-marker";\n`.repeat(200), "utf8")
    await writeFile(join(dir, "assets", "font-abc123.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]))
    await writeFile(join(dir, "secret.txt"), "outside-assets", "utf8")
    appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: SHELL_APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "Shell App" },
    })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function withServer(
    fn: (port: number) => Promise<void>,
    extra?: Partial<RuntimeHttpServerOptions>,
  ): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry,
      appToolCallDeps: { dispatchTool: async () => "ok" },
      ...extra,
    })
    try {
      await fn(port)
    } finally {
      await http.stop()
    }
  }

  const page = `/apps/${SHELL_APP_ID}/ui`
  const asset = (file: string) => `/apps/${SHELL_APP_ID}/ui/assets/${file}`

  it("page: br preferred, gzip next, identity otherwise — with vary: accept-encoding", async () => {
    await withServer(async port => {
      const br = await rawGet(port, page, { "accept-encoding": "gzip, deflate, br" })
      expect(br.status).toBe(200)
      expect(br.headers["content-encoding"]).toBe("br")
      expect(br.headers.vary).toBe("Origin, accept-encoding")
      expect(Number(br.headers["content-length"])).toBe(br.body.length)
      const html = brotliDecompressSync(br.body).toString("utf8")
      expect(html).toContain("shell-marker")
      expect(html).toContain('var toolTarget = "./tool-call"')
      expect(br.body.length).toBeLessThan(html.length / 4)

      const gz = await rawGet(port, page, { "accept-encoding": "gzip, br;q=0" })
      expect(gz.headers["content-encoding"]).toBe("gzip")
      expect(gunzipSync(gz.body).toString("utf8")).toBe(html)

      const plain = await rawGet(port, page, {})
      expect(plain.headers["content-encoding"]).toBeUndefined()
      expect(plain.headers.vary).toBe("Origin, accept-encoding")
      expect(plain.body.toString("utf8")).toBe(html)
    })
  })

  it("page: no-cache + strong etag, 304 on if-none-match with the frame headers intact, new etag after a change", async () => {
    await withServer(async port => {
      const first = await rawGet(port, page, { "accept-encoding": "br" })
      expect(first.headers["cache-control"]).toBe("no-cache")
      const etag = first.headers.etag as string
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/)
      expect(first.headers["content-security-policy"]).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")

      const again = await rawGet(port, page, { "accept-encoding": "br", "if-none-match": etag })
      expect(again.status).toBe(304)
      expect(again.body.length).toBe(0)
      expect(again.headers.etag).toBe(etag)
      expect(again.headers["cache-control"]).toBe("no-cache")
      expect(again.headers["content-security-policy"]).toBe("frame-ancestors 'self' vscode-webview: vscode-file: https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")

      // Encoding never changes the entity tag: identity revalidates too.
      expect((await rawGet(port, page, { "if-none-match": etag })).status).toBe(304)
      expect((await rawGet(port, page, { "if-none-match": '"stale"' })).status).toBe(200)

      await writeFile(uiPath, "<!doctype html><html><head></head><body>shell-marker-v2</body></html>", "utf8")
      const changed = await rawGet(port, page, { "if-none-match": etag })
      expect(changed.status).toBe(200)
      expect(changed.headers.etag).not.toBe(etag)
      expect(changed.body.toString("utf8")).toContain("shell-marker-v2")
    })
  })

  it("page: a granted ?embed=1 carries a different etag, so it never revalidates a framed-headers copy", async () => {
    await withServer(async port => {
      const plain = await rawGet(port, page, {})
      const embed = await rawGet(port, `${page}?embed=1`, {
        "sec-fetch-dest": "iframe",
        origin: "vscode-webview://abc123",
      })
      expect(embed.status).toBe(200)
      expect(embed.headers["content-security-policy"]).toBeUndefined()
      expect(embed.headers.etag).not.toBe(plain.headers.etag)
      const replay = await rawGet(port, `${page}?embed=1`, {
        "sec-fetch-dest": "iframe",
        origin: "vscode-webview://abc123",
        "if-none-match": plain.headers.etag as string,
      })
      expect(replay.status).toBe(200)
    })
  })

  it("assets: serves a hashed chunk with its content type, immutable caching, compression and 304", async () => {
    await withServer(async port => {
      const js = await rawGet(port, asset("index-abc123.js"), { "accept-encoding": "br" })
      expect(js.status).toBe(200)
      expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8")
      expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable")
      expect(js.headers["content-encoding"]).toBe("br")
      expect(js.headers.vary).toBe("Origin, accept-encoding")
      expect(brotliDecompressSync(js.body).toString("utf8")).toContain("asset-marker")
      const revalidated = await rawGet(port, asset("index-abc123.js"), {
        "if-none-match": js.headers.etag as string,
      })
      expect(revalidated.status).toBe(304)

      // Already-compressed formats go out as-is.
      const font = await rawGet(port, asset("font-abc123.woff2"), { "accept-encoding": "br, gzip" })
      expect(font.status).toBe(200)
      expect(font.headers["content-type"]).toBe("font/woff2")
      expect(font.headers["content-encoding"]).toBeUndefined()
      expect([...font.body]).toEqual([0x77, 0x4f, 0x46, 0x32, 1, 2, 3])

      expect((await rawGet(port, asset("missing-abc.js"), {})).status).toBe(404)
      // Encoded appId spelling routes the same.
      expect((await rawGet(port, `/apps/${encodeURIComponent(SHELL_APP_ID)}/ui/assets/index-abc123.js`, {})).status).toBe(200)
    })
  })

  it("assets: sw.js gets no-cache + service-worker-allowed for the parent page scope", async () => {
    await writeFile(join(dir, "assets", "sw.js"), 'self.addEventListener("fetch", () => {})', "utf8")
    await withServer(async port => {
      const res = await rawGet(port, asset("sw.js"), {})
      expect(res.status).toBe(200)
      expect(res.headers["cache-control"]).toBe("no-cache")
      expect(res.headers["service-worker-allowed"]).toBe(`/apps/${SHELL_APP_ID}/ui`)
    })
  })

  it("assets: .webmanifest gets the manifest MIME type and no-cache", async () => {
    await writeFile(join(dir, "assets", "manifest.webmanifest"), '{"name":"x"}', "utf8")
    await withServer(async port => {
      const res = await rawGet(port, asset("manifest.webmanifest"), {})
      expect(res.status).toBe(200)
      expect(res.headers["content-type"]).toBe("application/manifest+json; charset=utf-8")
      expect(res.headers["cache-control"]).toBe("no-cache")
    })
  })

  it("assets: traversal, separators, dotfiles and symlink escapes are all 404s", async () => {
    await symlink(join(dir, "secret.txt"), join(dir, "assets", "escape.js"))
    await withServer(async port => {
      for (const bad of [
        "..",
        ".",
        ".hidden",
        "..%2Fsecret.txt",
        "..%2F..%2Findex.html",
        "a%2Fb.js",
        "%2e%2e",
        "",
        "escape.js",
      ]) {
        const res = await rawGet(port, asset(bad), {})
        expect(res.status, bad).toBe(404)
        expect(res.body.toString("utf8"), bad).not.toContain("outside-assets")
      }
      const nested = await rawGet(port, `/apps/${SHELL_APP_ID}/ui/assets/../../secret.txt`, {})
      expect(nested.status).toBe(404)
      expect(nested.body.toString("utf8")).not.toContain("outside-assets")
    })
  })

  it("assets: gated exactly like the page — hostile origin 403s both, a trusted embedder passes both", async () => {
    await withServer(async port => {
      for (const path of [page, asset("index-abc123.js")]) {
        expect((await rawGet(port, path, { origin: "http://evil.example" })).status, path).toBe(403)
        expect((await rawGet(port, path, { origin: "vscode-webview://abc123" })).status, path).toBe(200)
        const token = mintAppEmbedToken(SHELL_APP_ID)
        expect((await rawGet(port, `${path}?et=${token}`, { origin: "null" })).status, path).toBe(200)
      }
    })
  })

  it("assets: a module script from the pair page's own origin passes, a forged or foreign one does not", async () => {
    await withServer(async port => {
      const pair = "https://fp.agentproto.cloud"
      const signed = signPublicBase(`${pair}/d/fp`)
      for (const path of [page, asset("index-abc123.js")]) {
        // The daemon signs its public base on the pairing path: that origin is the pair page's.
        expect((await rawGet(port, path, { origin: pair, [PUBLIC_BASE_HEADER]: signed })).status, path).toBe(200)
        // Same header, but the browser's Origin is some other page.
        expect((await rawGet(port, path, { origin: "http://evil.example", [PUBLIC_BASE_HEADER]: signed })).status, path).toBe(403)
        // The origin alone, or an unsigned header, proves nothing.
        expect((await rawGet(port, path, { origin: pair })).status, path).toBe(403)
        expect((await rawGet(port, path, { origin: pair, [PUBLIC_BASE_HEADER]: "e30.AAAA" })).status, path).toBe(403)
      }
      // Only the app UI shell: the drive-by guard stays on the session-state routes.
      expect((await rawGet(port, "/conversations", { origin: pair, [PUBLIC_BASE_HEADER]: signed })).status).toBe(403)
    })
  })

  it("assets: share the page's tunnel static-shell exemption, and only for a valid file name", async () => {
    await withServer(
      async port => {
        const tunnel = { "x-forwarded-for": "203.0.113.7" }
        expect((await rawGet(port, page, tunnel)).status).toBe(200)
        expect((await rawGet(port, asset("index-abc123.js"), tunnel)).status).toBe(200)
        // A malformed asset path is not the shell: the bearer gate applies.
        expect((await rawGet(port, asset(".hidden"), tunnel)).status).toBe(401)
        expect((await rawGet(port, asset("a%2Fb.js"), tunnel)).status).toBe(401)
        // The APIs under the shell stay gated.
        expect((await rawGet(port, `/apps/${SHELL_APP_ID}/external-blob?root=/`, tunnel)).status).toBe(401)
      },
      { auth: { mode: "bearer", token: BEARER } },
    )
  })

  it("assets: builtin panels and unknown apps have none", async () => {
    await withServer(async port => {
      expect((await rawGet(port, `/apps/${encodeURIComponent(workBoardApp.id!)}/ui/assets/index-abc123.js`, {})).status).toBe(404)
      expect((await rawGet(port, `/apps/@nope/nope/ui/assets/index-abc123.js`, {})).status).toBe(404)
    })
  })

  // A page reached through a forward proxy (a tunnel, a preview host): the
  // browser sends `Origin` equal to the page's own public origin on the module
  // script (a module fetch is a CORS request) while the daemon only sees the
  // proxied Host. Such a page must load its own shell, and the browser must
  // also report the same origin itself (`Sec-Fetch-Site`).
  it("assets: the page's own forwarded origin is served, a foreign origin still 403s", async () => {
    await withServer(async port => {
      const own = await rawGet(port, asset("index-abc123.js"), {
        origin: "https://shell.example.test",
        "x-forwarded-host": "shell.example.test",
        "sec-fetch-dest": "script",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
      })
      expect(own.status).toBe(200)
      expect(own.body.toString("utf8")).toContain("asset-marker")

      const foreign = await rawGet(port, asset("index-abc123.js"), {
        origin: "https://other.example.test",
        "x-forwarded-host": "shell.example.test",
        "sec-fetch-site": "cross-site",
      })
      expect(foreign.status).toBe(403)
      expect((JSON.parse(foreign.body.toString("utf8")) as { error: string }).error).toBe("forbidden_origin")
    })
  })

  it("page: the same forwarded origin is served too", async () => {
    await withServer(async port => {
      const res = await rawGet(port, page, {
        origin: "https://shell.example.test",
        "x-forwarded-host": "shell.example.test",
        "sec-fetch-site": "same-origin",
      })
      expect(res.status).toBe(200)
      expect(res.body.toString("utf8")).toContain("shell-marker")
    })
  })

  // `X-Forwarded-Host` is not a forbidden request header, so a hostile page can
  // name its own origin in it: the forwarded-origin comparison must never be
  // enough on its own.
  it("a hostile Origin with a matching spoofed X-Forwarded-Host still 403s", async () => {
    await withServer(async port => {
      for (const path of [page, asset("index-abc123.js")]) {
        const spoof = await rawGet(port, path, {
          origin: "https://evil.example.test",
          "x-forwarded-host": "evil.example.test",
          "sec-fetch-site": "cross-site",
        })
        expect(spoof.status, path).toBe(403)
        const silent = await rawGet(port, path, {
          origin: "https://evil.example.test",
          "x-forwarded-host": "evil.example.test",
        })
        expect(silent.status, path).toBe(403)
      }
    })
  })

  // The refusal must leave a trace, and that trace must never carry the token.
  it("logs a refused shell naming the app, the route and the Origin, never the token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await withServer(async port => {
        const res = await rawGet(port, `${asset("index-abc123.js")}?et=shell-embed-secret`, {
          origin: "https://other.example.test",
        })
        expect(res.status).toBe(403)
      })
      const refusal = warn.mock.calls.map(c => String(c[0])).find(l => l.includes("[app-ui] shell refused"))
      expect(refusal).toBeDefined()
      expect(refusal).toContain("@agentproto/shell-app")
      expect(refusal).toContain("/apps/@agentproto/shell-app/ui/assets/index-abc123.js")
      expect(refusal).toContain("https://other.example.test")
      expect(refusal).not.toContain("shell-embed-secret")
    } finally {
      warn.mockRestore()
    }
  })
})

function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, res => {
      const chunks: Buffer[] = []
      res.on("data", (c: Buffer) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end()
  })
}
