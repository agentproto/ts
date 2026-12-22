/**
 * App UI page sub-paths: `/apps/<id>/ui/<a>/<b>/...` answers with the same
 * page, headers and access control as `/apps/<id>/ui`, over a bounded
 * grammar. Covers the shared predicate and the real REST layer (including the
 * tunnel-auth static-shell exemption).
 */

import { afterEach, describe, expect, it } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import { workBoardApp } from "@agentproto/apps"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createAppRegistry } from "../apps/registry.js"
import { appUiBridgeTarget, parseAppUiPagePath } from "../apps/ui-page-path.js"

const APP = "@acme/my-app"
const BEARER = "subpath-bearer-secret"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }

describe("appUiBridgeTarget", () => {
  it("resolves to the app's tool-call route under any mount prefix", () => {
    for (const app of ["my-app", "@scope/my-app"]) {
      for (const sub of ["a", "a/b", "a/b/c", "a/b/c/d"]) {
        for (const slash of ["", "/"]) {
          const path = `/apps/${app}/ui/${sub}${slash}`
          const target = appUiBridgeTarget(path)!
          for (const prefix of ["", "/d/abc", "/d/abc/x"]) {
            const hit = new URL(target, new URL(`https://host.example${prefix}${path}`))
            expect(hit.pathname).toBe(`${prefix}/apps/${app}/tool-call`)
          }
        }
      }
    }
  })

  it("uses the default for /ui and moves up one level for /ui/", () => {
    expect(appUiBridgeTarget("/apps/my-app/ui")).toBeUndefined()
    expect(appUiBridgeTarget("/apps/my-app/ui/")).toBe("../tool-call")
    expect(appUiBridgeTarget("/apps/my-app/tool-call")).toBeUndefined()
  })
})

describe("parseAppUiPagePath", () => {
  it("keeps /ui and /ui/ exactly as before", () => {
    expect(parseAppUiPagePath("/apps/@acme/my-app/ui")).toEqual({ rawAppId: "@acme/my-app", subpath: [] })
    expect(parseAppUiPagePath("/apps/@acme/my-app/ui/")).toEqual({ rawAppId: "@acme/my-app", subpath: [] })
    expect(parseAppUiPagePath("/apps/@acme%2Fmy-app/ui")).toEqual({ rawAppId: "@acme%2Fmy-app", subpath: [] })
  })

  it("keeps routing an appId whose last segment is ui", () => {
    expect(parseAppUiPagePath("/apps/@acme/ui/ui")).toEqual({ rawAppId: "@acme/ui", subpath: [] })
  })

  it("accepts a bounded sub-path", () => {
    expect(parseAppUiPagePath("/apps/@acme/my-app/ui/i/inst-1/view")?.subpath).toEqual(["i", "inst-1", "view"])
    expect(parseAppUiPagePath("/apps/@acme/my-app/ui/i/a.b_c/view/")?.subpath).toEqual(["i", "a.b_c", "view"])
    expect(parseAppUiPagePath("/apps/my-app/ui/a/b/c/d")?.subpath).toHaveLength(4)
    expect(parseAppUiPagePath(`/apps/my-app/ui/${"a".repeat(64)}`)?.subpath).toHaveLength(1)
  })

  it.each([
    ["dot segment", "/apps/x/ui/a/./b"],
    ["dot-dot segment", "/apps/x/ui/a/../b"],
    ["only dots", "/apps/x/ui/..."],
    ["encoded dot-dot", "/apps/x/ui/%2e%2e/b"],
    ["encoded slash", "/apps/x/ui/a%2fb"],
    ["percent anything", "/apps/x/ui/a%20b"],
    ["empty segment", "/apps/x/ui/a//b"],
    ["too deep", "/apps/x/ui/a/b/c/d/e"],
    ["segment too long", `/apps/x/ui/${"a".repeat(65)}`],
    ["forbidden character", "/apps/x/ui/a;b"],
    ["backslash", "/apps/x/ui/a\\b"],
    ["assets", "/apps/x/ui/assets"],
    ["assets file", "/apps/x/ui/assets/app.js"],
    ["nested assets", "/apps/x/ui/i/assets/z"],
    ["tool-call", "/apps/x/ui/tool-call"],
    ["external-blob", "/apps/x/ui/external-blob"],
    ["manifest", "/apps/x/ui/manifest.webmanifest"],
    ["icons", "/apps/x/ui/icons/1"],
    ["icon", "/apps/x/ui/icon"],
    ["ui inside the sub-path", "/apps/x/ui/i/y/ui"],
    ["not an app path", "/other/x/ui/a"],
  ])("rejects %s", (_name, path) => {
    expect(parseAppUiPagePath(path)).toBeUndefined()
  })

  it("never lets the appId swallow a sub-path", () => {
    // Would be appId `x/ui/i/y` under a greedy appId group.
    expect(parseAppUiPagePath("/apps/x/ui/i/y/ui")).toBeUndefined()
  })
})

describe("app UI sub-paths over HTTP", () => {
  let dir: string

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function withServer(
    auth: { mode: "none" } | { mode: "bearer"; token: string },
    fn: (port: number) => Promise<void>,
  ): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-ui-subpaths-"))
    const uiPath = join(dir, "ui.html")
    await writeFile(uiPath, "<!doctype html><html><head></head><body>page-marker</body></html>", "utf8")
    const registry = createAppRegistry()
    registry.upsertApp({
      appId: APP,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "My App" },
    })
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer()
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    const http = await startHttpServer({
      port,
      auth,
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: {
        async open() {},
        async appendTurn() {},
        async read() {
          return { meta: {} as never, turns: [] }
        },
        async list() {
          return []
        },
        pathFor: (id: string) => id,
      },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry: registry,
      appToolCallDeps: { dispatchTool: async () => "ok" },
    })
    try {
      await fn(port)
    } finally {
      await http.stop()
    }
  }

  /** Raw request: the path goes on the wire verbatim (fetch would normalise `..`). */
  function raw(
    port: number,
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, res => {
        const chunks: Buffer[] = []
        res.on("data", c => chunks.push(c as Buffer))
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        )
      })
      req.on("error", reject)
      req.end(method === "POST" ? "{}" : undefined)
    })
  }

  const UI = `/apps/${APP}/ui`

  it("keeps the page and headers while caching the trailing-slash bridge separately", async () => {
    await withServer({ mode: "none" }, async port => {
      const base = await raw(port, "GET", UI)
      expect(base.status).toBe(200)
      expect(base.body).toContain("page-marker")
      // The page itself is untouched: relative bridge call kept byte for byte.
      expect(base.body).toContain('var toolTarget = "./tool-call"')
      for (const path of [`${UI}/i/inst-1/view`, `${UI}/i/inst-1/view/`, `${UI}/a/b/c/d`]) {
        const sub = await raw(port, "GET", path)
        expect(sub.status).toBe(200)
        expect(sub.body).toContain("page-marker")
        for (const h of ["content-type", "content-security-policy", "x-frame-options", "cache-control", "vary", "x-content-type-options"]) {
          expect(sub.headers[h], `${path} ${h}`).toEqual(base.headers[h])
        }
        // The bridge reaches the app's own route, not `<subpath>/tool-call`,
        // through a relative url (never an absolute one: see the mount-prefix test).
        expect(sub.body).not.toContain('var toolTarget = "./tool-call"')
        expect(sub.body).not.toContain(`var toolTarget = "/apps/${APP}/tool-call"`)
        expect(sub.body).toMatch(/var toolTarget = "(\.\.\/)+tool-call"/)
      }
      // /ui/ has a different bridge URL and must have its own cache entry.
      const trailing = await raw(port, "GET", `${UI}/`)
      expect(trailing.status).toBe(200)
      expect(trailing.body).toContain('var toolTarget = "../tool-call"')
      expect(trailing.headers.etag).not.toBe(base.headers.etag)
      expect((await raw(port, "GET", UI)).headers.etag).toBe(base.headers.etag)
    })
  })

  it("resolves the bridge call under any mount prefix", async () => {
    await withServer({ mode: "none" }, async port => {
      for (const app of [APP, encodeURIComponent(APP)]) {
        for (const sub of ["", "/a/b", "/i/inst-1/view", "/a/b/c/d", "/x/y/z"]) {
          for (const slash of ["", "/"]) {
            const path = `/apps/${app}/ui${sub}${slash}`
            const body = (await raw(port, "GET", path)).body
            const m = /var toolTarget = "([^"]*tool-call)"/.exec(body)
            expect(m, path).not.toBeNull()
            for (const prefix of ["", "/d/abc", "/d/abc/x"]) {
              const page = new URL(`https://host.example${prefix}${path}`)
              const hit = new URL(m![1]!, page)
              expect(hit.pathname, `${prefix}${path}`).toBe(`${prefix}/apps/${app}/tool-call`)
            }
          }
        }
      }
    })
  })

  it("applies the same relative bridge target to a builtin panel", async () => {
    await withServer({ mode: "none" }, async port => {
      const id = encodeURIComponent(workBoardApp.id!)
      const base = (await raw(port, "GET", `/apps/${id}/ui`)).body
      expect(base).toContain('var toolTarget = "./tool-call"')
      const trailing = await raw(port, "GET", `/apps/${id}/ui/`)
      expect(trailing.status).toBe(200)
      expect(trailing.body).toContain('var toolTarget = "../tool-call"')
      const sub = await raw(port, "GET", `/apps/${id}/ui/i/inst-1/view`)
      expect(sub.status).toBe(200)
      expect(sub.body).toContain('var toolTarget = "../../../tool-call"')
      const hit = new URL("../../../tool-call", new URL(`https://host.example/d/abc/apps/${id}/ui/i/inst-1/view`))
      expect(hit.pathname).toBe(`/d/abc/apps/${id}/tool-call`)
    })
  })

  it("documents the known limits: trailing-slash rewrite and a page-provided <base href>", () => {
    const page = "https://host.example/d/abc/apps/my-app/ui/a/b"
    const target = appUiBridgeTarget("/apps/my-app/ui/a/b")!
    // Served for `/ui/a/b`, resolved from the same URL: correct.
    expect(new URL(target, page).pathname).toBe("/d/abc/apps/my-app/tool-call")
    // A page that rewrites its address bar to add a trailing slash before the
    // call lands one level too high (a reserved segment, so a 404).
    expect(new URL(target, `${page}/`).pathname).toBe("/d/abc/apps/my-app/ui/tool-call")
    // A page that sets its own `<base href=".../ui">` resolves the target
    // against that base, so it lands above the app route.
    expect(new URL(target, "https://host.example/d/abc/apps/my-app/ui").pathname).toBe("/d/abc/tool-call")
  })

  it("does not serve shapes outside the grammar", async () => {
    await withServer({ mode: "none" }, async port => {
      for (const path of [
        `${UI}/a/../b`,
        `${UI}/%2e%2e/b`,
        `${UI}/a%2fb`,
        `${UI}/${"a".repeat(65)}`,
        `${UI}/a/b/c/d/e`,
        `${UI}/a//b`,
        `${UI}/a;b`,
        `${UI}/i/y/ui`,
        `${UI}/tool-call`,
        `${UI}/external-blob`,
      ]) {
        const res = await raw(port, "GET", path)
        expect(res.status, path).not.toBe(200)
        expect(res.body, path).not.toContain("page-marker")
      }
    })
  })

  it("keeps the browser-origin guard, other methods and unknown apps", async () => {
    await withServer({ mode: "none" }, async port => {
      const evil = { origin: "https://evil.example", "sec-fetch-site": "cross-site" }
      expect((await raw(port, "GET", UI, evil)).status).toBe(403)
      expect((await raw(port, "GET", `${UI}/i/x/view`, evil)).status).toBe(403)
      expect((await raw(port, "POST", `${UI}/i/x/view`)).status).not.toBe(200)
      expect((await raw(port, "GET", `/apps/@acme/other/ui/i/x/view`)).status).toBe(404)
    })
  })

  it("tunnel: only GET on the shell skips the bearer; everything else stays gated", async () => {
    await withServer({ mode: "bearer", token: BEARER }, async port => {
      // GET sub-path exempt like /ui.
      expect((await raw(port, "GET", UI, FORWARDED)).status).toBe(200)
      expect((await raw(port, "GET", `${UI}/i/x/view`, FORWARDED)).status).toBe(200)
      // Not GET, or outside the grammar: gated.
      expect((await raw(port, "POST", `${UI}/i/x/view`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/a/../b`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/%2e%2e/b`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/a/b/c/d/e`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/tool-call`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/external-blob`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/i/y/ui`, FORWARDED)).status).toBe(401)
      // Existing routes keep their guard.
      expect((await raw(port, "POST", `/apps/${APP}/tool-call`, FORWARDED)).status).toBe(401)
      expect((await raw(port, "GET", `${UI}/assets/x/y`, FORWARDED)).status).toBe(401)
      // Assets stay exempt (file absent: 404, not 401).
      expect((await raw(port, "GET", `${UI}/assets/app.js`, FORWARDED)).status).toBe(404)
      // With the bearer, the sub-path page serves too.
      const authed = { ...FORWARDED, authorization: `Bearer ${BEARER}` }
      expect((await raw(port, "GET", `${UI}/i/x/view`, authed)).status).toBe(200)
    })
  })
})
