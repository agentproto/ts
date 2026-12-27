/**
 * Unit coverage for app-ui-apps.ts — the AppRegistry → AgnoMcpApp[] bridge
 * that mounts installed apps' `ui` panels (app_ui_<slug>) next to the
 * built-in ones. No McpServer here — see the tools/list integration test
 * in app-tools.test.ts for the end-to-end wiring.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import {
  appUiToolId,
  createUiHtmlCache,
  injectMcpAppBridge,
  injectStandaloneAppBridge,
  makeInstalledAppUiApps,
  MCP_APP_BRIDGE_SCRIPT,
  STANDALONE_REST_BRIDGE_SCRIPT,
} from "../ui-apps.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"

// Wraps the real readFile in a vi.fn so `createUiHtmlCache`'s "unchanged
// file -> no re-read" behavior is verifiable by call count, not just by
// content equality (a fresh read of unchanged bytes returns an
// indistinguishable string).
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

describe("appUiToolId", () => {
  it("strips an @owner/ prefix and maps non-alnum chars to underscores", () => {
    expect(appUiToolId("@test/fixture-app")).toBe("app_ui_fixture_app")
  })
  it("passes through an unscoped id, mapping punctuation", () => {
    expect(appUiToolId("my.app")).toBe("app_ui_my_app")
  })
})

describe("makeInstalledAppUiApps", () => {
  let dir: string
  let appRegistry: AppRegistry

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-apps-test-"))
    appRegistry = createAppRegistry()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("builds exactly one AgnoMcpApp for the one installed app with a ui block", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><body>Panel</body></html>", "utf8")

    appRegistry.upsertApp({
      appId: "@test/no-ui-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
    })
    appRegistry.upsertApp({
      appId: "@test/ui-app",
      dir,
      name: "UI App",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, title: "Panel", tools: ["read_file"] },
    })

    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    expect(apps[0]!.id).toBe("app_ui_ui_app")
    expect(apps[0]!.title).toBe("Panel")
    // Served html is the source plus the injected McpApp bridge — not a
    // byte-for-byte passthrough of what's on disk.
    expect(await apps[0]!.html()).toContain("Panel")
    expect(await apps[0]!.html()).toContain("window.McpApp")
    const initData = await apps[0]!.execute!({})
    expect(initData).toEqual({ appId: "@test/ui-app", tools: ["read_file"] })
  })

  it("serves the single-file index.mcp.html to the ui:// resource when one sits next to ui.path", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><head></head><body>SHELL</body></html>", "utf8")
    await writeFile(join(dir, "index.mcp.html"), "<html><head></head><body>ALL-IN-ONE</body></html>", "utf8")
    appRegistry.upsertApp({
      appId: "@test/ui-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, tools: [] },
    })
    const apps = makeInstalledAppUiApps(appRegistry, createUiHtmlCache(), new Set())
    expect(await apps[0]!.html()).toContain("ALL-IN-ONE")
    expect(await apps[0]!.html()).not.toContain("SHELL")
  })

  it("bakes the request's public base (prefix included) into each panel's html, per call", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><head></head><body>Panel</body></html>", "utf8")
    appRegistry.upsertApp({
      appId: "@test/ui-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, tools: [] },
    })
    const cache = createUiHtmlCache()
    const base = "https://fp.agentproto.cloud/d/fp"
    const withBase = makeInstalledAppUiApps(appRegistry, cache, new Set(), base)
    const other = makeInstalledAppUiApps(appRegistry, cache, new Set(), "https://abc.trycloudflare.com")
    const without = makeInstalledAppUiApps(appRegistry, cache, new Set())
    expect(await withBase[0]!.html()).toContain(`window.__AGENTPROTO_BASEURL__=${JSON.stringify(base)}`)
    expect(await other[0]!.html()).toContain('window.__AGENTPROTO_BASEURL__="https://abc.trycloudflare.com"')
    expect(await other[0]!.html()).not.toContain("fp.agentproto.cloud")
    expect(await without[0]!.html()).not.toContain("__AGENTPROTO_BASEURL__")
  })

  it("skips an app whose derived tool id collides with an existing tool, with a console.warn", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html></html>", "utf8")
    appRegistry.upsertApp({
      appId: "@test/collide-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath },
    })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(
      appRegistry,
      cache,
      new Set([appUiToolId("@test/collide-app")]),
    )

    expect(apps).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]![0]).toContain("collide")
    warnSpy.mockRestore()
  })

  it("warns once per collision across rebuilds and names the app that holds the id", async () => {
    // The daemon rebuilds the panel list on every /mcp request: two installs
    // whose ids differ only by scope (`@old/x` and `@new/x` both derive
    // `app_ui_x`) used to log the same line on every request.
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html></html>", "utf8")
    for (const appId of ["@old-scope/warn-once-app", "@new-scope/warn-once-app"]) {
      appRegistry.upsertApp({
        appId,
        dir,
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        ui: { path: uiPath },
      })
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const cache = createUiHtmlCache()
    for (let i = 0; i < 3; i++) {
      const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())
      expect(apps.map(a => a.id)).toEqual(["app_ui_warn_once_app"])
    }

    expect(warnSpy).toHaveBeenCalledTimes(1)
    const line = String(warnSpy.mock.calls[0]![0])
    expect(line).toContain('"@new-scope/warn-once-app"')
    expect(line).toContain('already taken by installed app "@old-scope/warn-once-app"')
    warnSpy.mockRestore()
  })

  it("still mounts the panel (with a readable HTML error page, no console.warn) when ui.path can't be read", async () => {
    appRegistry.upsertApp({
      appId: "@test/unreadable-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "does-not-exist.html") },
    })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    expect(await apps[0]!.html()).not.toMatch(/^\s*\{"error"/)
    expect(await apps[0]!.html()).toContain("unreadable-app")
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it("mounts an error page (no console.warn) for a removed app dir, naming the dir", async () => {
    const goneDir = join(dir, "gone-app")
    await mkdir(goneDir, { recursive: true })
    appRegistry.upsertApp({
      appId: "@test/gone-dir-app",
      dir: goneDir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(goneDir, "index.html") },
    })
    await rm(goneDir, { recursive: true, force: true })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    expect(await apps[0]!.html()).toContain(goneDir)
    expect(await apps[0]!.html()).toContain("no longer exists")
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it("mounts a self-refreshing 'building' placeholder while a slow ui.build is still running", async () => {
    const uiPath = join(dir, "index.html")
    appRegistry.upsertApp({
      appId: "@test/slow-build-app",
      dir,
      name: "Slow Build App",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        build: { command: `sleep 0.6 && printf '<html>slow</html>' > "${uiPath}"` },
      },
    })

    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    // One read: a second one could land after the build finished.
    const page = await apps[0]!.html()
    expect(page).toContain('data-agentproto-ui-status="building"')
    expect(page).toContain("Slow Build App")
  })

  it("builds a missing ui.path bundle (per ui.build) before mounting the panel", async () => {
    const uiPath = join(dir, "index.html")
    appRegistry.upsertApp({
      appId: "@test/build-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: uiPath,
        title: "Built Panel",
        build: { command: `printf '<html><body>Built Panel</body></html>' > "${uiPath}"` },
      },
    })

    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    expect(await apps[0]!.html()).toContain("Built Panel")
  })

  it("still mounts a readable error page (no console.warn) when the bundle is missing and there's no ui.build", async () => {
    appRegistry.upsertApp({
      appId: "@test/still-unreadable-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "still-does-not-exist.html") },
    })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())

    expect(apps).toHaveLength(1)
    expect(await apps[0]!.html()).toContain("still-does-not-exist.html")
    expect(await apps[0]!.html()).not.toMatch(/^\s*\{"error"/)
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it("re-reads an in-place file rewrite even with no version change (rebuilt ui/index.html)", async () => {
    // The bug this guards: keying the cache on (path, app.updatedAt) alone
    // served stale html after a merged PR rebuilt the committed
    // ui/index.html bundle in place, because app.updatedAt only changes on
    // app_install — not when the file's bytes change underneath it.
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "v1", "utf8")

    const cache = createUiHtmlCache()
    const version = "2026-01-01T00:00:00.000Z"
    const first = await cache.get(uiPath, version)
    expect(first).toContain("v1")
    expect(first).toContain("window.McpApp")

    // Rebuilt in place, same version string, different size (and mtime).
    await writeFile(uiPath, "v2-rebuilt-bundle", "utf8")
    const second = await cache.get(uiPath, version)
    expect(second).toContain("v2-rebuilt-bundle")
    expect(second).toContain("window.McpApp")
    expect(second).not.toBe(first)
  })

  it("does not re-read the file from disk when neither the version nor the file changed", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "v1", "utf8")

    const readFileMock = vi.mocked(readFile)
    readFileMock.mockClear()

    const cache = createUiHtmlCache()
    const version = "2026-01-01T00:00:00.000Z"
    const first = await cache.get(uiPath, version)
    expect(readFileMock).toHaveBeenCalledTimes(1)

    const second = await cache.get(uiPath, version)
    expect(second).toBe(first)
    // Still 1 — a stat-only check confirmed nothing changed, no re-read.
    expect(readFileMock).toHaveBeenCalledTimes(1)

    await writeFile(uiPath, "v2-rebuilt-bundle", "utf8")
    await cache.get(uiPath, version)
    expect(readFileMock).toHaveBeenCalledTimes(2)
  })

  it("injects the public base once per (file, base) and shares that html across server builds", async () => {
    // The bug this guards: every McpServer build (one per /mcp connection)
    // ran injectPublicBaseUrl on the cached html, so each server held its
    // own full copy of every installed panel. On a live daemon that was
    // ~110 MB of duplicated html (the 0.93 MB Bureau page 44 times).
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><head></head><body>Panel</body></html>", "utf8")
    appRegistry.upsertApp({
      appId: "@test/ui-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, tools: [] },
    })
    const injectBase = vi.fn((html: string, base: string) => `${html}<!--${base}-->`)
    const cache = createUiHtmlCache({ injectBase })
    const base = "https://fp.agentproto.cloud/d/fp"

    const pages = await Promise.all(
      [1, 2, 3].map(() => makeInstalledAppUiApps(appRegistry, cache, new Set(), base)[0]!.html()),
    )
    for (const page of pages) expect(page).toContain(`<!--${base}-->`)
    expect(injectBase).toHaveBeenCalledTimes(1)

    await makeInstalledAppUiApps(appRegistry, cache, new Set(), "https://abc.trycloudflare.com")[0]!.html()
    expect(injectBase).toHaveBeenCalledTimes(2)
    await makeInstalledAppUiApps(appRegistry, cache, new Set())[0]!.html()
    expect(injectBase).toHaveBeenCalledTimes(2)

    // An in-place rebuild drops the per-base variants with the old bytes.
    await writeFile(uiPath, "<html><head></head><body>Panel v2 rebuilt</body></html>", "utf8")
    const rebuilt = makeInstalledAppUiApps(appRegistry, cache, new Set(), base)
    expect(await rebuilt[0]!.html()).toContain("Panel v2 rebuilt")
    expect(injectBase).toHaveBeenCalledTimes(3)
  })

  it("keeps a bounded number of per-base variants per file", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><head></head><body>Panel</body></html>", "utf8")
    const injectBase = vi.fn((html: string, base: string) => `${html}<!--${base}-->`)
    const cache = createUiHtmlCache({ injectBase, maxBaseVariants: 2 })
    const version = "2026-01-01T00:00:00.000Z"

    await cache.get(uiPath, version, "https://a.example")
    await cache.get(uiPath, version, "https://b.example")
    await cache.get(uiPath, version, "https://a.example") // hit, refreshes a
    expect(injectBase).toHaveBeenCalledTimes(2)
    await cache.get(uiPath, version, "https://c.example") // evicts b, the least recently used
    await cache.get(uiPath, version, "https://a.example")
    expect(injectBase).toHaveBeenCalledTimes(3)
    expect(await cache.get(uiPath, version, "https://b.example")).toContain("<!--https://b.example-->")
    expect(injectBase).toHaveBeenCalledTimes(4)
  })

  it("accepts an optional view up to 200 chars, rejects longer, and echoes it from execute", async () => {
    const uiPath = join(dir, "index.html")
    await writeFile(uiPath, "<html><body>Panel</body></html>", "utf8")
    appRegistry.upsertApp({
      appId: "@test/view-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: uiPath, tools: ["read_file"] },
    })

    const cache = createUiHtmlCache()
    const apps = makeInstalledAppUiApps(appRegistry, cache, new Set())
    expect(apps).toHaveLength(1)
    const app = apps[0]!

    expect(app.inputSchema.safeParse({}).success).toBe(true)
    expect(app.inputSchema.safeParse({ view: "wallets/my-profile" }).success).toBe(true)
    expect(app.inputSchema.safeParse({ view: "x".repeat(200) }).success).toBe(true)
    expect(app.inputSchema.safeParse({ view: "x".repeat(201) }).success).toBe(false)

    expect(await app.execute!({})).toEqual({
      appId: "@test/view-app",
      tools: ["read_file"],
      view: undefined,
    })
    expect(await app.execute!({ view: "wallets/my-profile" })).toEqual({
      appId: "@test/view-app",
      tools: ["read_file"],
      view: "wallets/my-profile",
    })
  })
})

describe("injectMcpAppBridge", () => {
  it("injects the public base before the bridge when given one, and only once", () => {
    const html = "<html><head></head><body>Panel</body></html>"
    const out = injectMcpAppBridge(html, "https://fp.agentproto.cloud/d/fp")
    expect(out).toContain('window.__AGENTPROTO_BASEURL__="https://fp.agentproto.cloud/d/fp"')
    expect(out.indexOf("__AGENTPROTO_BASEURL__")).toBeLessThan(out.indexOf("window.McpApp"))
    expect(injectMcpAppBridge(out, "https://fp.agentproto.cloud/d/fp")).toBe(out)
  })

  it("escapes a base that would close the script tag", () => {
    const out = injectMcpAppBridge("<html><head></head></html>", "https://a.test/</script><b>")
    expect(out).not.toContain("</script><b>")
  })

  it("injects the bridge right after <head> when present", () => {
    const html = "<html><head><title>t</title></head><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    expect(out).toContain("window.McpApp")
    expect(out).toContain('__AGENTPROTO_UI_TRANSPORT__ = "mcp"')
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("<title>"))
  })

  it("falls back to <body> when there is no <head>", () => {
    const html = "<html><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("Panel"))
  })

  it("falls back to prepending when there is no structural tag at all", () => {
    const html = "Panel"
    const out = injectMcpAppBridge(html)
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("Panel"))
  })

  it("does not mistake <header> for <head>", () => {
    const html =
      '<html><body><header class="top">Panel</header><script>var a = 1;</script></body></html>'
    const out = injectMcpAppBridge(html)
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("<header"))
  })

  it("keeps out of a <header> string in an inline script when there is no <head>", () => {
    // A page with no <head> whose only script builds markup: matching
    // `<header>` there would insert the bridge inside the JS string literal,
    // which breaks the script and renders its source as page text.
    const pageScript = "document.body.insertAdjacentHTML('afterbegin', '<header>Panel</header>')"
    const html = `<html><body><script>${pageScript}</script></body></html>`
    const out = injectMcpAppBridge(html)
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("insertAdjacentHTML"))
    expect(out).toContain(pageScript)
  })

  it("still places the bridge after a self-closing <head/>", () => {
    // HTML ignores the slash on a non-void element, so `<head/>` opens a real
    // head; skipping it would push the bridge to `<html>` and reorder it
    // after the page's own scripts.
    const out = injectMcpAppBridge("<html><head/><script>var a = 1;</script></html>")
    expect(out.indexOf("window.McpApp")).toBeGreaterThan(out.indexOf("<head/>"))
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("var a = 1"))
  })

  it("is idempotent: a no-op when the html already defines window.McpApp AND window.AgentprotoUI", () => {
    const html =
      "<html><head><script>window.McpApp = {}; window.AgentprotoUI = {};</script></head><body>Panel</body></html>"
    expect(injectMcpAppBridge(html)).toBe(html)
  })

  it("still injects the runner-select script when window.McpApp is already defined but window.AgentprotoUI isn't", () => {
    const html = "<html><head><script>window.McpApp = {};</script></head><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    expect(out).toContain("AgentprotoUI")
    expect(out).not.toContain("ui/initialize")
  })

  it("also injects the runner-select script, after the bridge", () => {
    const html = "<html><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    expect(out).toContain("AgentprotoUI")
    expect(out.indexOf("window.McpApp")).toBeLessThan(out.indexOf("AgentprotoUI"))
  })

  it("still injects when the html only CONSUMES window.McpApp.connect()", () => {
    // Every bundled app panel calls window.McpApp.connect() — a guard that
    // matches any mention of window.McpApp would skip injection for exactly
    // the documents that need the bridge, leaving connect() to throw in the
    // host iframe (mail-triage's "Not connected to host bridge" symptom).
    const html =
      "<html><head><title>t</title></head><body><script>window.McpApp.connect();</script></body></html>"
    const out = injectMcpAppBridge(html)
    expect(out).toContain("ui/initialize")
    expect(out.indexOf("ui/initialize")).toBeLessThan(out.indexOf("window.McpApp.connect()"))
  })

  it("only injects the bridge once even if run twice", () => {
    const html = "<html><body>Panel</body></html>"
    const once = injectMcpAppBridge(html)
    const twice = injectMcpAppBridge(once)
    expect(twice).toBe(once)
  })

  it("injects the bridge with updateModelContext, openLink, and onTeardown methods", () => {
    const html = "<html><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    expect(out).toContain("updateModelContext")
    expect(out).toContain("openLink")
    expect(out).toContain("onTeardown")
    expect(out).toContain("ui/update-model-context")
    expect(out).toContain("ui/open-link")
    expect(out).toContain("ui/resource-teardown")
  })

  it("bridge handles ui/resource-teardown by responding with result and calling registered callbacks", () => {
    // Simulate: the script defines teardownCbs array, onTeardown pushes,
    // and the message listener calls them + posts response.
    const html = "<html><body>Panel</body></html>"
    const out = injectMcpAppBridge(html)
    // The handler should post back {jsonrpc:"2.0", id, result:{}} for teardown
    expect(out).toContain('result: {}')
    expect(out).toContain("teardownCbs")
    expect(out).toContain("teardownCbs.push")
    expect(out).toContain("teardownCbs[i]()")
  })
})

describe("injectStandaloneAppBridge", () => {
  it("injects the REST bridge after <head>, before the app's own scripts", () => {
    const html =
      "<html><head><title>t</title></head><body><script>window.McpApp.connect();</script></body></html>"
    const out = injectStandaloneAppBridge(html)
    expect(out).toContain('var toolTarget = "./tool-call"')
    expect(out).toContain('__AGENTPROTO_UI_TRANSPORT__ = "http"')
    // The app html referencing window.McpApp must NOT suppress injection
    // (unlike injectMcpAppBridge's idempotence check) — every bundled UI
    // calls window.McpApp.connect(), and standalone serving still needs
    // the bridge defined first.
    expect(out.indexOf('var toolTarget = "./tool-call"')).toBeLessThan(out.indexOf("window.McpApp.connect()"))
  })

  it("injects the daemon base URL before the standalone bridge when supplied", () => {
    const html = "<html><head></head><body>Panel</body></html>"
    const out = injectStandaloneAppBridge(html, "https://localhost:18791")
    expect(out).toContain(
      'window.__AGENTPROTO_BASEURL__="https://localhost:18791"',
    )
    expect(out.indexOf("__AGENTPROTO_BASEURL__")).toBeLessThan(
      out.indexOf("__AGENTPROTO_UI_TRANSPORT__"),
    )
  })

  it("escapes a closing script sequence in the injected daemon base URL", () => {
    const html = "<html><head></head><body>Panel</body></html>"
    const out = injectStandaloneAppBridge(
      html,
      "https://example.test/</script><script>alert(1)</script>",
    )
    expect(out).not.toContain("</script><script>alert(1)</script>")
    expect(out).toContain("\\u003c/script>\\u003cscript>alert(1)\\u003c/script>")
  })

  it("falls back to prepending when there is no structural tag at all", () => {
    const out = injectStandaloneAppBridge("Panel")
    expect(out.indexOf('var toolTarget = "./tool-call"')).toBeLessThan(out.indexOf("Panel"))
  })

  it("injects standalone bridge with updateModelContext, openLink, and onTeardown", () => {
    const html = "<html><body>Panel</body></html>"
    const out = injectStandaloneAppBridge(html)
    expect(out).toContain("updateModelContext")
    expect(out).toContain("openLink")
    expect(out).toContain("onTeardown")
    expect(out).toContain("window.open")
  })

  it("also injects the runner-select script, after the standalone bridge", () => {
    const html = "<html><body>Panel</body></html>"
    const out = injectStandaloneAppBridge(html)
    expect(out).toContain("mountRunnerSelect")
    // Matched on the definition, not the bare `AgentprotoUI` name: the
    // bridge itself now reaches for that namespace (installDisplayMode), so
    // the name alone no longer marks where the injected scripts begin.
    expect(out.indexOf('var toolTarget = "./tool-call"')).toBeLessThan(out.indexOf("mountRunnerSelect ="))
  })

  it("does not re-inject the runner-select script on a second pass", () => {
    const html = "<html><body>Panel</body></html>"
    const once = injectStandaloneAppBridge(html)
    const twice = injectStandaloneAppBridge(once)
    expect(twice.match(/mountRunnerSelect = function/g)).toHaveLength(1)
  })
})

/**
 * Executes the REAL `STANDALONE_REST_BRIDGE_SCRIPT` in a `vm` sandbox (the
 * script only touches `window` / `fetch` / `Promise` / `JSON` / `Error`, no
 * DOM) with a stubbed `fetch`, so the precedence between a route's
 * `message`, its machine `error` slug, and the HTTP status is asserted on
 * behavior rather than on the emitted string.
 */
interface FakeResponse {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

interface StandaloneConn {
  callTool: (name: string, args?: unknown) => Promise<unknown>
}

function loadStandaloneBridge(fetchImpl: () => Promise<FakeResponse>): {
  connect: () => Promise<StandaloneConn>
} {
  const windowObj: Record<string, unknown> = {}
  const sandbox: Record<string, unknown> = {
    window: windowObj,
    fetch: fetchImpl,
    Promise,
    JSON,
    Error,
  }
  const js = STANDALONE_REST_BRIDGE_SCRIPT.replace("<script>", "").replace("</script>", "")
  runInNewContext(js, sandbox)
  return windowObj.McpApp as { connect: () => Promise<StandaloneConn> }
}

function response(status: number, body: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }
}

async function callToolError(res: FakeResponse): Promise<string> {
  const bridge = loadStandaloneBridge(() => Promise.resolve(res))
  const conn = await bridge.connect()
  try {
    await conn.callTool("rendezvous_send", {})
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  throw new Error("expected callTool to reject on a non-ok response")
}

describe("STANDALONE_REST_BRIDGE_SCRIPT callTool error precedence", () => {
  it("surfaces body.message, not the machine slug, when both are present", async () => {
    const message =
      "MCP error -32600: rendezvous_send: this principal token was derived read-only, " +
      "so it can list your rooms but not speak in them. The send capability is part " +
      "of the token itself, not a setting — mint a new one with `principal-token " +
      "<provider> <contactRef> --can-send`."
    expect(await callToolError(response(502, { error: "tool_call_failed", message }))).toBe(message)
  })

  it("falls back to the body.error slug when there is no message", async () => {
    expect(await callToolError(response(502, { error: "tool_call_failed" }))).toBe("tool_call_failed")
  })

  it("surfaces the HTTP status when the body is unparseable", async () => {
    const res: FakeResponse = {
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError("Unexpected token")),
    }
    expect(await callToolError(res)).toBe("tool-call failed: HTTP 502")
  })

  // Every error framing app-serve.ts can emit carries its human reason in
  // `message`; fix the precedence for all of them, not just the 502 slug.
  const envelopes: [number, { error: string; message: string }][] = [
    [400, { error: "bad_request", message: 'body must be `{ "name": string, args?: object }`.' }],
    [403, { error: "forbidden", message: 'tool "x" is not in this app\'s ui.tools allowlist: a' }],
    [502, { error: "tool_call_failed", message: "MCP error -32600: read-only token" }],
    [502, { error: "daemon_unreachable", message: "could not reach the MCP endpoint: ECONNREFUSED." }],
  ]
  for (const [status, body] of envelopes) {
    it(`surfaces the message for the ${status} ${body.error} envelope`, async () => {
      expect(await callToolError(response(status, body))).toBe(body.message)
    })
  }
})

describe("STANDALONE_REST_BRIDGE_SCRIPT tool input", () => {
  it("has no host to deliver tool input, so getToolInput is always null and onToolInput never fires", async () => {
    const bridge = loadStandaloneBridge(() => Promise.resolve(response(200, {})))
    const conn = (await bridge.connect()) as unknown as {
      getToolInput: () => unknown
      onToolInput: (cb: (i: unknown) => void) => void
    }
    expect(conn.getToolInput()).toBeNull()
    const seen: unknown[] = []
    conn.onToolInput(i => seen.push(i))
    expect(seen).toHaveLength(0)
  })
})

/**
 * The display-mode surface of the injected postMessage bridge
 * (`MCP_APP_BRIDGE_SCRIPT`). Installed apps had NO toggle at all before this
 * — they could never leave `inline` — and the bridge ignored
 * `ui/notifications/host-context-changed` entirely, so it had nothing to
 * drive one with. The button itself is not re-tested here: it lives in
 * `@agentproto/app-client/display-mode` and is executed against a real DOM
 * by that package's `display-mode.test.ts`. This covers the wiring — host
 * context in, `window.McpApp.displayMode` out.
 *
 * Executed in a `vm` sandbox with a fake `window` (the script touches
 * `window.parent.postMessage` / `addEventListener` and no DOM), so the
 * assertions are on behaviour rather than on the emitted string.
 */
interface BridgeHarness {
  mcpApp: {
    connect: (opts?: { displayToggle?: string }) => Promise<Record<string, unknown>>
    displayMode?: Record<string, unknown>
  }
  posted: Array<Record<string, unknown>>
  /** Deliver a window message. `source` defaults to the host (`window.parent`). */
  deliver: (msg: unknown, source?: unknown) => void
}

function loadPostMessageBridge(agentprotoUI?: unknown): BridgeHarness {
  const posted: Array<Record<string, unknown>> = []
  const listeners: Array<(e: { data: unknown; source: unknown }) => void> = []
  const windowObj: Record<string, unknown> = {
    // A distinct object from `window` — the script's standalone check is
    // `window.parent === window`, and this harness is the HOSTED path.
    parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
    addEventListener: (_type: string, cb: (e: { data: unknown; source: unknown }) => void) => listeners.push(cb),
  }
  if (agentprotoUI) windowObj.AgentprotoUI = agentprotoUI
  const sandbox: Record<string, unknown> = {
    window: windowObj,
    Promise,
    JSON,
    Error,
    Object,
    console,
  }
  const js = MCP_APP_BRIDGE_SCRIPT.replace("<script>", "").replace("</script>", "")
  runInNewContext(js, sandbox)
  return {
    mcpApp: windowObj.McpApp as BridgeHarness["mcpApp"],
    posted,
    deliver: (msg, source = windowObj.parent) => {
      for (const cb of listeners) cb({ data: msg, source })
    },
  }
}

/** Answer the pending `ui/initialize` with `hostContext`, as a host does. */
async function connectWith(
  bridge: BridgeHarness,
  hostContext: Record<string, unknown> | undefined,
  opts?: { displayToggle?: string },
): Promise<Record<string, unknown>> {
  const pending = bridge.mcpApp.connect(opts)
  const init = bridge.posted.find(m => m.method === "ui/initialize")
  bridge.deliver({
    jsonrpc: "2.0",
    id: init?.id,
    result: hostContext ? { hostContext } : {},
  })
  return pending
}

describe("MCP_APP_BRIDGE_SCRIPT sender check", () => {
  it("ignores a message from a window that is not the host and handles one from the host", async () => {
    const bridge = loadPostMessageBridge()
    const pending = bridge.mcpApp.connect()
    const init = bridge.posted.find(m => m.method === "ui/initialize")
    const reply = { jsonrpc: "2.0", id: init?.id, result: { hostContext: { displayMode: "inline" } } }

    let settled = false
    void pending.then(() => {
      settled = true
    })
    // A foreign window answers the app's JSON-RPC call: it must be dropped.
    bridge.deliver(reply, { postMessage: () => {} })
    bridge.deliver(reply, null)
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    // The host's answer to the same call is handled.
    bridge.deliver(reply)
    const conn = await pending
    expect((conn.getHostContext as () => Record<string, unknown>)()).toEqual({ displayMode: "inline" })
  })

  it("does not let a foreign window change the host context or tool input", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, { displayMode: "inline" })
    const foreign = { postMessage: () => {} }
    bridge.deliver(
      { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { displayMode: "fullscreen" } },
      foreign,
    )
    bridge.deliver(
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { evil: true } } },
      foreign,
    )
    expect((conn.getHostContext as () => Record<string, unknown>)()).toEqual({ displayMode: "inline" })
    expect((conn.getToolInput as () => unknown)()).toBeNull()
  })
})

describe("MCP_APP_BRIDGE_SCRIPT display mode", () => {
  it("captures the hostContext carried by the ui/initialize result", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {
      displayMode: "inline",
      availableDisplayModes: ["inline", "fullscreen"],
      safeAreaInsets: { top: 48, right: 12, bottom: 0, left: 0 },
    })
    const ctx = (conn.getHostContext as () => Record<string, unknown>)()
    expect(ctx.availableDisplayModes).toEqual(["inline", "fullscreen"])
    expect(ctx.safeAreaInsets).toEqual({ top: 48, right: 12, bottom: 0, left: 0 })
  })

  it("merges ui/notifications/host-context-changed and replays to subscribers", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {
      displayMode: "inline",
      availableDisplayModes: ["inline", "fullscreen"],
    })
    const seen: Array<Record<string, unknown>> = []
    ;(conn.onHostContext as (cb: (c: Record<string, unknown>) => void) => void)(c => seen.push(c))
    // Replayed immediately — a late subscriber isn't stuck blind.
    expect(seen).toHaveLength(1)

    // The notification carries only the changed keys; the rest must survive.
    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { displayMode: "fullscreen" },
    })
    expect(seen).toHaveLength(2)
    expect(seen[1]).toEqual({
      displayMode: "fullscreen",
      availableDisplayModes: ["inline", "fullscreen"],
    })
  })

  it("publishes the controller on window.McpApp and on the connection", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, { availableDisplayModes: ["fullscreen"] })
    expect(bridge.mcpApp.displayMode).toBeTruthy()
    expect(conn.displayMode).toBe(bridge.mcpApp.displayMode)

    const dm = conn.displayMode as { available: () => string[]; request: (m: string) => Promise<unknown> }
    expect(dm.available()).toEqual(["fullscreen"])

    void dm.request("fullscreen")
    const req = bridge.posted.find(m => m.method === "ui/request-display-mode")
    expect(req?.params).toEqual({ mode: "fullscreen" })
  })

  it("forwards connect({displayToggle}) to the shared installer as its toggle option", async () => {
    const calls: Array<unknown> = []
    const bridge = loadPostMessageBridge({
      installDisplayMode: (_api: unknown, opts: unknown) => {
        calls.push(opts)
        return { get: () => "inline", available: () => [], mountToggle: () => null }
      },
    })
    await connectWith(bridge, {}, { displayToggle: "none" })
    expect(calls).toEqual([{ toggle: "none" }])
  })

  it("passes no options through when the app asks for nothing", async () => {
    const calls: Array<unknown> = []
    const bridge = loadPostMessageBridge({
      installDisplayMode: (_api: unknown, opts: unknown) => {
        calls.push(opts)
        return { get: () => "inline", available: () => [], mountToggle: () => null }
      },
    })
    await connectWith(bridge, {})
    expect(calls).toEqual([null])
  })

  it("hands the installer plumbing that reaches the host", async () => {
    let captured: { requestDisplayMode: (m: string) => Promise<unknown> } | undefined
    const bridge = loadPostMessageBridge({
      installDisplayMode: (api: { requestDisplayMode: (m: string) => Promise<unknown> }) => {
        captured = api
        return { get: () => "inline", available: () => [], mountToggle: () => null }
      },
    })
    await connectWith(bridge, { availableDisplayModes: ["fullscreen"] })
    void captured?.requestDisplayMode("fullscreen")
    expect(bridge.posted.find(m => m.method === "ui/request-display-mode")?.params).toEqual({
      mode: "fullscreen",
    })
  })

  it("keeps window.McpApp.displayMode callable when the app ships its own AgentprotoUI namespace", async () => {
    // That namespace suppresses the display-mode script's injection (see
    // injectMcpAppBridge) — the API must not become undefined for it.
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, { displayMode: "inline", availableDisplayModes: [] })
    const dm = conn.displayMode as {
      get: () => string
      available: () => string[]
      mountToggle: () => unknown
    }
    expect(dm.get()).toBe("inline")
    expect(dm.available()).toEqual([])
    expect(dm.mountToggle()).toBeNull()
  })
})

/**
 * The `view`-input surface of the injected postMessage bridge
 * (PR-5): an installed app's panel tool now accepts a `view` deep-link
 * argument, and the bridge exposes what it was invoked with —
 * `ui/notifications/tool-input` primarily, falling back to
 * `ui/notifications/tool-result` (the tool's own echoed return value) for a
 * host that forwards results but not inputs.
 */
describe("MCP_APP_BRIDGE_SCRIPT tool input", () => {
  it("getToolInput is null and a subscriber isn't called before any notification arrives", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})
    expect((conn.getToolInput as () => unknown)()).toBeNull()

    const seen: unknown[] = []
    ;(conn.onToolInput as (cb: (i: unknown) => void) => void)(i => seen.push(i))
    expect(seen).toHaveLength(0)
  })

  it("delivers ui/notifications/tool-input to onToolInput, and replays it to a late subscriber", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})

    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { view: "wallets/my-profile" } },
    })

    expect((conn.getToolInput as () => unknown)()).toEqual({ view: "wallets/my-profile" })
    const seen: unknown[] = []
    ;(conn.onToolInput as (cb: (i: unknown) => void) => void)(i => seen.push(i))
    expect(seen).toEqual([{ view: "wallets/my-profile" }])
  })

  it("falls back to a ui/notifications/tool-result text envelope when no tool-input arrived", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})

    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ appId: "@agentproto/config", tools: [], view: "harnesses/x" }),
          },
        ],
      },
    })

    expect((conn.getToolInput as () => unknown)()).toEqual({
      appId: "@agentproto/config",
      tools: [],
      view: "harnesses/x",
    })
  })

  it("reads structuredContent directly off a tool-result when present", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})

    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { view: "models/x" }, content: [] },
    })

    expect((conn.getToolInput as () => unknown)()).toEqual({ view: "models/x" })
  })

  it("a later tool-input notification replaces the earlier value for every subscriber", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})
    const seen: unknown[] = []
    ;(conn.onToolInput as (cb: (i: unknown) => void) => void)(i => seen.push(i))

    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { view: "wallets/a" } },
    })
    bridge.deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { view: "wallets/b" } },
    })

    expect(seen).toEqual([{ view: "wallets/a" }, { view: "wallets/b" }])
    expect((conn.getToolInput as () => unknown)()).toEqual({ view: "wallets/b" })
  })
})

describe("display-mode script injection", () => {
  it("rides along with the bridge, after it and before runner-select", () => {
    const out = injectMcpAppBridge("<html><body>Panel</body></html>")
    expect(out).toContain("installDisplayMode")
    expect(out.indexOf("ui/initialize")).toBeLessThan(out.indexOf("installDisplayMode ="))
    expect(out.indexOf("installDisplayMode =")).toBeLessThan(out.indexOf("mountRunnerSelect ="))
  })

  it("ships to standalone-served apps too, so window.McpApp.displayMode is never undefined", () => {
    const out = injectStandaloneAppBridge("<html><body>Panel</body></html>")
    expect(out).toContain("installDisplayMode =")
    expect(out.indexOf('var toolTarget = "./tool-call"')).toBeLessThan(out.indexOf("installDisplayMode ="))
  })

  it("injects the installer exactly once on a repeated pass", () => {
    const once = injectMcpAppBridge("<html><body>Panel</body></html>")
    const twice = injectMcpAppBridge(once)
    expect(twice.match(/installDisplayMode = function/g)).toHaveLength(1)
    expect(twice).toBe(once)
  })

  it("stands aside for an app that defines its own window.AgentprotoUI", () => {
    const html = "<html><head><script>window.AgentprotoUI = {};</script></head><body>P</body></html>"
    expect(injectMcpAppBridge(html)).not.toContain("installDisplayMode =")
  })
})

describe("MCP_APP_BRIDGE_SCRIPT ui/message and host capabilities", () => {
  async function connectWithCaps(bridge: BridgeHarness, hostCapabilities: Record<string, unknown>) {
    const pending = bridge.mcpApp.connect()
    const init = bridge.posted.find(m => m.method === "ui/initialize")
    bridge.deliver({ jsonrpc: "2.0", id: init?.id, result: { hostContext: {}, hostCapabilities } })
    return pending
  }

  it("exposes the hostCapabilities of the ui/initialize result", async () => {
    const bridge = loadPostMessageBridge()
    const caps = { "openai/message.draft": true }
    const conn = await connectWithCaps(bridge, caps)
    expect((conn.getHostCapabilities as () => unknown)()).toEqual(caps)
  })

  it("getHostCapabilities is null when the host sends none", async () => {
    const conn = await connectWith(loadPostMessageBridge(), {})
    expect((conn.getHostCapabilities as () => unknown)()).toBeNull()
  })

  it("forwards _meta on ui/message and omits it when absent", async () => {
    const bridge = loadPostMessageBridge()
    const conn = await connectWith(bridge, {})
    const send = conn.sendMessage as (p: unknown) => Promise<unknown>
    const content = [{ type: "text", text: "hi" }]
    void send({ content, _meta: { "openai/message": { send: false } } })
    void send("plain")
    const msgs = bridge.posted.filter(m => m.method === "ui/message")
    expect(msgs[0]?.params).toEqual({ role: "user", content, _meta: { "openai/message": { send: false } } })
    expect(msgs[1]?.params).toEqual({ role: "user", content: [{ type: "text", text: "plain" }] })
  })
})

it("uses the operator grant through the actual injected standalone bridge", async () => {
  const token = "x".repeat(43)
  const location = new URL(`http://127.0.0.1:18790/d/local/apps/%40example%2Fconsole/ui/deep#operator=${token}`)
  const headersSeen: string[] = []
  const routes: string[] = []
  const replaceState = vi.fn()
  const html = injectStandaloneAppBridge("<html><head></head></html>", undefined, {
    toolTarget: "../tool-call",
    operatorEnabled: true,
  })
  const script = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map(match => match[1]).find(body => body?.includes("connectOperator"))
  expect(script).toBeDefined()
  const window = {} as { McpApp?: { connect: () => Promise<{ operatorSession: boolean; callTool(name: string, args: object): Promise<unknown> }> } }
  runInNewContext(script!, {
    window, location, history: { replaceState }, URL, URLSearchParams,
    fetch: async (target: URL | string, { headers }: RequestInit) => {
      const path = new URL(target, location).pathname
      routes.push(path)
      headersSeen.push(new Headers(headers).get("x-agentproto-app-operator") ?? "")
      return Response.json(path.endsWith("/operator-session") ? { authenticated: true } : { result: "called" })
    },
  })
  const bridge = await window.McpApp!.connect()
  expect(bridge.operatorSession).toBe(true)
  expect(replaceState).toHaveBeenCalledWith(undefined, "", location.pathname)
  await expect(bridge.callTool("console.write", {})).resolves.toEqual({ result: "called" })
  expect(routes).toEqual([
    "/d/local/apps/%40example%2Fconsole/operator-session",
    "/d/local/apps/%40example%2Fconsole/tool-call",
  ])
  expect(headersSeen).toEqual([token, token])
})
