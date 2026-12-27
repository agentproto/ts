/**
 * Tests for `agentproto app serve` (`commands/app-serve.ts`):
 * bridge-script construction + injection, declared ui.port parsing, and the
 * `/__agentproto/tool-call` proxy contract (bad body / daemon unreachable /
 * success). Every case is hermetic — the tool-call route is exercised with a
 * mocked client (the real daemon isn't needed and isn't contacted). No live
 * bind is done here; `runAppServe`'s full flow is covered by the pieces below.
 */

import { describe, it, expect, afterEach, vi } from "vitest"

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http"
import { createServer, request as httpRequest } from "node:http"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { APP_UI_DISCOVERY_TOOLS, RUNNER_SELECT_SCRIPT } from "@agentproto/app-client/runner-select"
import {
  buildBridgeScript,
  createAppServeRequestHandler,
  injectBridge,
  readDeclaredUIPort,
  resolveRequestedPort,
  readDeclaredUITools,
  readDeclaredExposedTools,
  readDeclaredCategory,
  readDeclaredLibraryBookIds,
  callDaemonTool,
  resolveListenHost,
  runAppServe,
  sanitizeUploadName,
  resolveInboxTarget,
  UploadSizeTracker,
  MAX_UPLOAD_BYTES,
  resolveRemoteMcpTarget,
  resolveRemoteAppResourceUri,
  createDaemonMcpClientGetter,
} from "../app-serve.js"

// Captures the options `createDaemonMcpClientGetter` hands to the transport
// constructor, without a real network connection: the transport's
// constructor runs synchronously before `client.connect()` is awaited, so
// this still captures the auth header even though connect() then fails
// (this fake has no `start`/`send`) and the returned getter rejects.
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => {
  class FakeTransport {
    static lastOpts: unknown
    constructor(_url: URL, opts?: unknown) {
      FakeTransport.lastOpts = opts
    }
  }
  return { StreamableHTTPClientTransport: FakeTransport }
})

const tmpRoots: string[] = []

async function mktmp(prefix = "app-serve-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
})

describe("buildBridgeScript", () => {
  it("defines window.McpApp with connect returning callTool/updateModelContext/openLink/onTeardown", () => {
    const script = buildBridgeScript("/__agentproto/tool-call")
    expect(script).toContain("window.McpApp")
    expect(script).toContain("connect")
    expect(script).toContain("callTool")
    expect(script).toContain("updateModelContext")
    expect(script).toContain("openLink")
    expect(script).toContain("onTeardown")
  })

  it("callTool POSTs the tool name + args to the configured route and resolves with the body", () => {
    const script = buildBridgeScript("/__agentproto/tool-call")
    expect(script).toContain('var ROUTE = "/__agentproto/tool-call"')
    expect(script).toContain('fetch(ROUTE')
    expect(script).toContain('JSON.stringify({ name: name, args: args || {}, requestId: newRequestId() })')
  })

  it("callAppTool rejects with a clear error and sends nothing (app serve cannot check a cross-app declaration)", () => {
    const script = buildBridgeScript("/__agentproto/tool-call").replace(/^<script>|<\/script>\s*$/g, "")
    const win: Record<string, unknown> = {}
    const fetchStub = vi.fn()
    new Function("window", "fetch", script)(win, fetchStub)
    return (win.McpApp as { connect(): Promise<{ callAppTool(): Promise<unknown> }> }).connect().then(async bridge => {
      await expect(bridge.callAppTool()).rejects.toThrow(/cross-app call needs the daemon/)
      expect(fetchStub).not.toHaveBeenCalled()
    })
  })

  it("onTeardown registers a beforeunload cleanup (standalone tab lifecycle)", () => {
    const script = buildBridgeScript("/x")
    expect(script).toContain('addEventListener("beforeunload"')
  })

  it("callTool prefers body.message over the machine slug, then error, then HTTP status", () => {
    // The route's human reason lives in `message`; `error` is a fixed slug.
    // Both bridge copies (this one and runtime's STANDALONE_REST_BRIDGE_SCRIPT)
    // must pick the same precedence or a refusal reads as "tool_call_failed".
    const script = buildBridgeScript("/__agentproto/tool-call")
    expect(script).toContain("(body && (body.message || body.error))")
    expect(script).toContain('("tool-call failed: HTTP " + res.status)')
  })
})

describe("buildBridgeScript + RUNNER_SELECT_SCRIPT", () => {
  it("concatenates cleanly so injectBridge places both before app scripts, bridge first", () => {
    const combined = buildBridgeScript("/__agentproto/tool-call") + RUNNER_SELECT_SCRIPT
    const html = "<html><head><title>t</title></head><body><script>window.McpApp.connect();</script></body></html>"
    const out = injectBridge(html, combined)
    expect(out).toContain("window.McpApp")
    expect(out).toContain("window.AgentprotoUI")
    expect(out.indexOf("window.McpApp = {")).toBeLessThan(out.indexOf("window.AgentprotoUI = window.AgentprotoUI"))
    expect(out.indexOf("window.AgentprotoUI")).toBeLessThan(out.indexOf("</head>"))
  })
})

describe("injectBridge", () => {
  it("injects the script immediately after <head>, so it runs before app scripts", () => {
    const script = "<script>/* bridge */</script>"
    const html = "<html><head><title>t</title></head><body><script>window.McpApp.connect();</script></body></html>"
    const out = injectBridge(html, script)
    expect(out.indexOf(script)).toBeGreaterThan(out.indexOf("<head>"))
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("<title>t</title>"))
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("window.McpApp.connect()"))
    expect(out).toContain('<title>t</title>')
  })

  it("falls back to prepending when there is no <head>/<body>/<html> structural tag", () => {
    const script = "<script>/* bridge */</script>"
    const out = injectBridge("Panel", script)
    expect(out.startsWith(script)).toBe(true)
  })

  it("falls back to after <head> when there is a head but no closing tag", () => {
    const script = "<script>/* bridge */</script>"
    const out = injectBridge("<html><head><body>Panel</body></html>", script)
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("<body>"))
  })

  it("does not land inside an inline <script> whose JS string literal contains the text </head>", () => {
    // Regression for a real bundle (a single-file Vite build) that inlines a
    // CSP-injection helper building a `<head>...</head>` fallback string as
    // plain JS text — the literal "</head>" appears in that string well
    // before the document's real closing head tag. Anchoring on the first
    // `</head>` match landed the bridge inside that JS string and broke the
    // page; the fix anchors on the opening structural tag instead.
    const script = "<script>/* bridge */</script>"
    const html =
      '<html><head><script>function f(e){return "<head>"+e+"</head>"}window.McpApp.connect();</script></head><body></body></html>'
    const out = injectBridge(html, script)
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("function f"))
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("window.McpApp.connect()"))
    expect(out).toContain('"<head>"+e+"</head>"')
  })

  it("does not mistake <header> for <head>", () => {
    const script = "<script>/* bridge */</script>"
    const html =
      '<html><body><header class="top">Panel</header><script>var a = 1;</script></body></html>'
    const out = injectBridge(html, script)
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("<header"))
  })

  it("keeps out of a <header> string in an inline script when there is no <head>", () => {
    const script = "<script>/* bridge */</script>"
    const pageScript = "document.body.insertAdjacentHTML('afterbegin', '<header>Panel</header>')"
    const out = injectBridge(`<html><body><script>${pageScript}</script></body></html>`, script)
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("insertAdjacentHTML"))
    expect(out).toContain(pageScript)
  })

  it("still places the bridge after a self-closing <head/>", () => {
    // HTML ignores the slash on a non-void element, so `<head/>` opens a real
    // head; skipping it would push the bridge to `<html>` and reorder it
    // after the page's own scripts.
    const script = "<script>/* bridge */</script>"
    const out = injectBridge("<html><head/><script>var a = 1;</script></html>", script)
    expect(out.indexOf(script)).toBeGreaterThan(out.indexOf("<head/>"))
    expect(out.indexOf(script)).toBeLessThan(out.indexOf("var a = 1"))
  })
})

describe("readDeclaredUIPort", () => {
  async function writeAppMd(dir: string, frontmatter: string) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(
      join(dir, ".agentproto", "APP.md"),
      `---\n${frontmatter}---\n`,
      "utf8",
    )
  }

  it("resolveRequestedPort: --port wins, then PORT env, else undefined", () => {
    expect(resolveRequestedPort("8123", { PORT: "9000" })).toEqual({
      value: "8123",
      source: "--port",
    })
    expect(resolveRequestedPort(undefined, { PORT: " 9000 " })).toEqual({
      value: "9000",
      source: "PORT env",
    })
    expect(resolveRequestedPort("", { PORT: "9000" })?.source).toBe("PORT env")
    expect(resolveRequestedPort(undefined, { PORT: "" })).toBeUndefined()
    expect(resolveRequestedPort(undefined, {})).toBeUndefined()
  })

  it("reads a valid ui.port from APP.md frontmatter", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nui:\n  path: .agentproto/ui/index.html\n  port: 8123\n")
    expect(await readDeclaredUIPort(dir)).toBe(8123)
  })

  it("returns undefined when no ui.port is declared", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nagents:\n  - id: a\n")
    expect(await readDeclaredUIPort(dir)).toBeUndefined()
  })

  it("returns undefined for a missing APP.md", async () => {
    const dir = await mktmp()
    expect(await readDeclaredUIPort(dir)).toBeUndefined()
  })

  it("returns undefined for an invalid port value (string / out of range)", async () => {
    const strDir = await mktmp()
    await writeAppMd(strDir, "schema: app/v1\nui:\n  port: \"8123\"\n")
    expect(await readDeclaredUIPort(strDir)).toBeUndefined()

    const rangeDir = await mktmp()
    await writeAppMd(rangeDir, "schema: app/v1\nui:\n  port: 99999\n")
    expect(await readDeclaredUIPort(rangeDir)).toBeUndefined()
  })
})

describe("resolveListenHost", () => {
  it("returns 127.0.0.1 when no host option is given", () => {
    expect(resolveListenHost()).toBe("127.0.0.1")
    expect(resolveListenHost(undefined)).toBe("127.0.0.1")
  })

  it("returns the caller-supplied address when given", () => {
    expect(resolveListenHost("0.0.0.0")).toBe("0.0.0.0")
    expect(resolveListenHost("::1")).toBe("::1")
  })
})

describe("readDeclaredUITools", () => {
  async function writeAppMd(dir: string, frontmatter: string) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(
      join(dir, ".agentproto", "APP.md"),
      `---\n${frontmatter}---\n`,
      "utf8",
    )
  }

  it("reads a ui.tools list from APP.md frontmatter", async () => {
    const dir = await mktmp()
    await writeAppMd(
      dir,
      "schema: app/v1\nui:\n  path: .agentproto/ui/index.html\n  tools:\n    - app_run\n    - app_status\n",
    )
    expect(await readDeclaredUITools(dir)).toEqual(["app_run", "app_status"])
  })

  it("returns an empty array when ui.tools is explicitly declared as []", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nui:\n  path: .agentproto/ui/index.html\n  tools: []\n")
    expect(await readDeclaredUITools(dir)).toEqual([])
  })

  it("returns undefined when ui.tools is not declared (absent field)", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nui:\n  path: .agentproto/ui/index.html\n")
    expect(await readDeclaredUITools(dir)).toBeUndefined()
  })

  it("returns undefined when there is no ui section at all", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nagents:\n  - id: a\n")
    expect(await readDeclaredUITools(dir)).toBeUndefined()
  })

  it("returns undefined for a missing APP.md", async () => {
    const dir = await mktmp()
    expect(await readDeclaredUITools(dir)).toBeUndefined()
  })
})

describe("readDeclaredExposedTools", () => {
  async function writeApp(dir: string, frontmatter: string, tools: { id: string; tags?: string[] }[] = []) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), `---\n${frontmatter}---\n`, "utf8")
    for (const t of tools) {
      await mkdir(join(dir, ".agentproto", "tools", t.id), { recursive: true })
      await writeFile(
        join(dir, ".agentproto", "tools", t.id, "TOOL.md"),
        [
          "---",
          "schema: agentproto/tool/v1",
          `id: ${t.id}`,
          `name: ${t.id}`,
          `description: Tool ${t.id}.`,
          "version: 1.0.0",
          "inputs:",
          "  type: object",
          "  properties:",
          "    q: { type: string }",
          "outputs: { type: object, properties: {} }",
          ...(t.tags ? [`tags: [${t.tags.join(", ")}]`] : []),
          "---",
          "",
        ].join("\n"),
        "utf8",
      )
    }
  }
  const block = (access: string, prefix = "bureau") =>
    `exposes:\n  prefix: ${prefix}\n  tools:\n    - id: bureau.status\n      access: ${access}\n      description: Bureau status.\nui:\n  path: .agentproto/ui/index.html\n  tools: [bureau.status]\n`

  it("returns the computed MCP name and the TOOL.md input schema", async () => {
    const dir = await mktmp()
    await writeApp(dir, block("read"), [{ id: "bureau.status" }])
    const resolved = await readDeclaredExposedTools(dir)
    expect(resolved?.map(r => [r.entry.id, r.name, r.entry.access])).toEqual([
      ["bureau.status", "bureau_status", "read"],
    ])
    expect(resolved?.[0]?.inputs).toMatchObject({ type: "object", properties: { q: { type: "string" } } })
  })

  it("returns undefined when exposes.tools is absent or the APP.md is missing", async () => {
    const dir = await mktmp()
    expect(await readDeclaredExposedTools(dir)).toBeUndefined()
    await writeApp(dir, "schema: app/v1\nui:\n  path: .agentproto/ui/index.html\n  tools: [app_run]\n")
    expect(await readDeclaredExposedTools(dir)).toBeUndefined()
  })

  it("throws, naming APP.md, when read is declared on a mutator-tagged tool", async () => {
    const dir = await mktmp()
    await writeApp(dir, block("read"), [{ id: "bureau.status", tags: ["mutator"] }])
    await expect(readDeclaredExposedTools(dir)).rejects.toThrow(/APP\.md.*access: read/s)
  })

  it("loads an exposed id that is not in ui.tools (rule 1.6 lifted)", async () => {
    const dir = await mktmp()
    const fm = block("read").replace("tools: [bureau.status]", "tools: [app_run]")
    await writeApp(dir, fm, [{ id: "bureau.status" }])
    const resolved = await readDeclaredExposedTools(dir)
    expect(resolved?.map(r => r.name)).toEqual(["bureau_status"])
  })

  it("throws on a malformed exposes.tools instead of falling back to the legacy ui.tools path", async () => {
    const dir = await mktmp()
    await writeApp(dir, "exposes:\n  prefix: bureau\n  tools: not-a-list\nui:\n  path: x\n  tools: [app_run]\n")
    await expect(readDeclaredExposedTools(dir)).rejects.toThrow(/exposes\.tools.*array/s)
  })

  it("resolves an explicit empty exposes.tools to [] (nothing exposed), not to the legacy fallback", async () => {
    const dir = await mktmp()
    await writeApp(dir, "exposes:\n  prefix: bureau\n  tools: []\nui:\n  path: x\n  tools: [app_run]\n")
    expect(await readDeclaredExposedTools(dir)).toEqual([])
  })

  it("throws when the prefix is the first segment of a daemon tool name", async () => {
    const dir = await mktmp()
    await writeApp(dir, block("read", "app"), [{ id: "bureau.status" }])
    await expect(readDeclaredExposedTools(dir)).rejects.toThrow(/reserved/)
  })
})

describe("readDeclaredCategory", () => {
  async function writeAppMd(dir: string, frontmatter: string) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(
      join(dir, ".agentproto", "APP.md"),
      `---\n${frontmatter}---\n`,
      "utf8",
    )
  }

  it("reads a declared category from APP.md frontmatter", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\ncategory: book\n")
    expect(await readDeclaredCategory(dir)).toBe("book")
  })

  it("returns undefined when category is not declared", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nagents:\n  - id: a\n")
    expect(await readDeclaredCategory(dir)).toBeUndefined()
  })

  it("returns undefined for a missing APP.md", async () => {
    const dir = await mktmp()
    expect(await readDeclaredCategory(dir)).toBeUndefined()
  })

  it("returns undefined for a non-string category value", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\ncategory: 42\n")
    expect(await readDeclaredCategory(dir)).toBeUndefined()
  })
})

describe("readDeclaredLibraryBookIds", () => {
  async function writeAppMd(dir: string, frontmatter: string) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(
      join(dir, ".agentproto", "APP.md"),
      `---\n${frontmatter}---\n`,
      "utf8",
    )
  }

  it("reads book ids from a declared library.books block", async () => {
    const dir = await mktmp()
    await writeAppMd(
      dir,
      "schema: app/v1\nlibrary:\n  books:\n    - id: book1\n      title: Book One\n    - id: book2\n",
    )
    expect(await readDeclaredLibraryBookIds(dir)).toEqual(["book1", "book2"])
  })

  it("returns an empty array when no library block is declared", async () => {
    const dir = await mktmp()
    await writeAppMd(dir, "schema: app/v1\nagents:\n  - id: a\n")
    expect(await readDeclaredLibraryBookIds(dir)).toEqual([])
  })

  it("returns an empty array when library.books is empty or malformed", async () => {
    const emptyDir = await mktmp()
    await writeAppMd(emptyDir, "schema: app/v1\nlibrary:\n  books: []\n")
    expect(await readDeclaredLibraryBookIds(emptyDir)).toEqual([])

    const malformedDir = await mktmp()
    await writeAppMd(malformedDir, "schema: app/v1\nlibrary:\n  notBooks: true\n")
    expect(await readDeclaredLibraryBookIds(malformedDir)).toEqual([])
  })

  it("returns an empty array for a missing APP.md", async () => {
    const dir = await mktmp()
    expect(await readDeclaredLibraryBookIds(dir)).toEqual([])
  })
})

describe("callDaemonTool", () => {
  it("returns 400 for a malformed body", async () => {
    const [status, body] = await callDaemonTool(
      async () => new Client({ name: "t", version: "0" }, { capabilities: {} }),
      { name: 42 },
    )
    expect(status).toBe(400)
    expect((body as { error: string }).error).toBe("bad_request")
  })

  it("returns 502 with a friendly message when the daemon is unreachable", async () => {
    const [status, body] = await callDaemonTool(
      () => Promise.reject(new Error("connect ECONNREFUSED")),
      { name: "command_execute" },
    )
    expect(status).toBe(502)
    // The advice must not assert the target is the daemon: the same route
    // backs `--remote-mcp-url` servers too, which are not the daemon.
    expect((body as { message: string }).message).toContain("Is the target server running")
    expect((body as { message: string }).message).toContain("agentproto serve")
  })

  it("forwards the call through the client and returns the MCP result envelope", async () => {
    const called: { name: string; args: unknown }[] = []
    const fakeClient = {
      callTool: (params: { name: string; arguments?: unknown }) => {
        called.push({ name: params.name, args: params.arguments })
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    const [status, body] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "read_file", args: { path: "/tmp/x" } },
    )
    expect(status).toBe(200)
    expect(called).toEqual([{ name: "read_file", args: { path: "/tmp/x" } }])
    expect(body).toEqual({ content: [{ type: "text", text: "ok" }] })
  })

  it("normalizes non-object args to {} and still forwards", async () => {
    const called: unknown[] = []
    const fakeClient = {
      callTool: (params: { name: string; arguments?: unknown }) => {
        called.push(params.arguments)
        return Promise.resolve({ content: [] })
      },
    }
    await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "do", args: "not-an-object" },
    )
    expect(called).toEqual([{}])
  })

  it("returns 403 for a tool not in the allowlist, without calling the daemon", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [] })
      },
    }
    const [status, body] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "command_execute", args: {} },
      ["app_run", "app_status"],
    )
    expect(status).toBe(403)
    expect((body as { error: string }).error).toBe("forbidden")
    expect((body as { message: string }).message).toContain("command_execute")
    expect(called).toHaveLength(0)
  })

  it("forwards another app's exposed tool by its MCP name only when the served app's ui.tools lists it (or declares none)", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    const getClient = () => Promise.resolve(fakeClient as unknown as Client)
    const body = { name: "ledger_list_entries", args: {} }
    expect((await callDaemonTool(getClient, body, ["ledger_list_entries"]))[0]).toBe(200)
    expect((await callDaemonTool(getClient, body, undefined))[0]).toBe(200)
    expect((await callDaemonTool(getClient, body, ["app_run"]))[0]).toBe(403)
    expect(called).toEqual(["ledger_list_entries", "ledger_list_entries"])
  })

  it("checks the inner tool of an app_tool_call meta-call against the allowlist, not the wrapper name", async () => {
    // The scaffolded UI bridge (create-agentproto-app templates, vscode app
    // panel) always sends `callTool("app_tool_call", { appId, tool, args })`.
    // The daemon's /apps/:appId/tool-call route unwraps that before checking
    // ui.tools; `app serve` must do the same or every UI call 403s.
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    const [status] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "app_tool_call", args: { appId: "demo", tool: "app_run", args: {} } },
      ["app_run", "app_status"],
    )
    expect(status).toBe(200)
    expect(called).toEqual(["app_tool_call"])
  })

  it("rejects an app_tool_call meta-call whose inner tool is outside the allowlist", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [] })
      },
    }
    const [status, body] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "app_tool_call", args: { appId: "demo", tool: "command_execute", args: {} } },
      ["app_run", "app_status"],
    )
    expect(status).toBe(403)
    expect((body as { message: string }).message).toContain('tool "command_execute"')
    expect(called).toHaveLength(0)
  })

  it("forwards a tool that is in the allowlist", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    const [status] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "app_run", args: {} },
      ["app_run", "app_status"],
    )
    expect(status).toBe(200)
    expect(called).toEqual(["app_run"])
  })

  it("allows all tools when allowedTools is undefined (ui.tools absent from APP.md)", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    const [status] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "command_execute", args: {} },
      undefined,
    )
    expect(status).toBe(200)
    expect(called).toEqual(["command_execute"])
  })

  it("blocks all tools when allowedTools is an empty array", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [] })
      },
    }
    const [status, body] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "app_run", args: {} },
      [],
    )
    expect(status).toBe(403)
    expect((body as { error: string }).error).toBe("forbidden")
    expect((body as { message: string }).message).toContain("(empty)")
    expect(called).toHaveLength(0)
  })

  it("allows APP_UI_DISCOVERY_TOOLS even when the declared ui.tools allowlist omits them", async () => {
    const called: string[] = []
    const fakeClient = {
      callTool: (params: { name: string }) => {
        called.push(params.name)
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
      },
    }
    for (const tool of APP_UI_DISCOVERY_TOOLS) {
      const [status] = await callDaemonTool(
        () => Promise.resolve(fakeClient as unknown as Client),
        { name: tool, args: {} },
        ["app_run"],
      )
      expect(status).toBe(200)
    }
    expect(called).toEqual([...APP_UI_DISCOVERY_TOOLS])
  })

  it("still blocks a non-discovery tool when allowedTools is an empty array", async () => {
    const fakeClient = {
      callTool: () => Promise.resolve({ content: [] }),
    }
    const [status, body] = await callDaemonTool(
      () => Promise.resolve(fakeClient as unknown as Client),
      { name: "command_execute", args: {} },
      [],
    )
    expect(status).toBe(403)
    expect((body as { error: string }).error).toBe("forbidden")
  })
})

describe("sanitizeUploadName", () => {
  it("accepts a plain filename, preserving its extension", () => {
    expect(sanitizeUploadName("photo.png")).toBe("photo.png")
  })

  it("takes the basename of a path-y value", () => {
    expect(sanitizeUploadName("some/dir/photo.png")).toBe("photo.png")
    expect(sanitizeUploadName("some\\dir\\photo.png")).toBe("photo.png")
  })

  it("rejects traversal attempts", () => {
    expect(sanitizeUploadName("../../etc/passwd")).toBe("passwd")
    expect(sanitizeUploadName("..")).toBeNull()
    expect(sanitizeUploadName("foo..bar")).toBeNull()
  })

  it("rejects empty and null/undefined names", () => {
    expect(sanitizeUploadName("")).toBeNull()
    expect(sanitizeUploadName(null)).toBeNull()
    expect(sanitizeUploadName(undefined)).toBeNull()
    expect(sanitizeUploadName("dir/")).toBeNull()
  })

  it("rejects dotfiles", () => {
    expect(sanitizeUploadName(".env")).toBeNull()
    expect(sanitizeUploadName(".gitignore")).toBeNull()
  })
})

describe("resolveInboxTarget", () => {
  it("uses the given name when the inbox is empty", async () => {
    const dir = await mktmp()
    const { finalName, path } = await resolveInboxTarget(dir, "report.pdf")
    expect(finalName).toBe("report.pdf")
    expect(path).toBe(join(dir, "report.pdf"))
  })

  it("suffixes with -2, -3, ... before the extension on collision", async () => {
    const dir = await mktmp()
    await writeFile(join(dir, "report.pdf"), "one", "utf8")
    const first = await resolveInboxTarget(dir, "report.pdf")
    expect(first.finalName).toBe("report-2.pdf")

    await writeFile(join(dir, "report-2.pdf"), "two", "utf8")
    const second = await resolveInboxTarget(dir, "report.pdf")
    expect(second.finalName).toBe("report-3.pdf")
  })

  it("suffixes extensionless names directly", async () => {
    const dir = await mktmp()
    await writeFile(join(dir, "notes"), "one", "utf8")
    const { finalName } = await resolveInboxTarget(dir, "notes")
    expect(finalName).toBe("notes-2")
  })
})

describe("UploadSizeTracker", () => {
  it("stays under the default 200 MB limit for small uploads", () => {
    const tracker = new UploadSizeTracker()
    expect(tracker.add(1024)).toBe(false)
    expect(tracker.bytes).toBe(1024)
  })

  it("flags the chunk that pushes the running total past the limit", () => {
    const tracker = new UploadSizeTracker(100)
    expect(tracker.add(60)).toBe(false)
    expect(tracker.add(60)).toBe(true)
    expect(tracker.bytes).toBe(120)
  })

  it("defaults to MAX_UPLOAD_BYTES (200 MB)", () => {
    expect(MAX_UPLOAD_BYTES).toBe(200 * 1024 * 1024)
    const tracker = new UploadSizeTracker()
    expect(tracker.add(MAX_UPLOAD_BYTES)).toBe(false)
    expect(tracker.add(1)).toBe(true)
  })
})

describe("resolveRemoteMcpTarget", () => {
  const ENV_KEYS = [
    "AGENTPROTO_REMOTE_MCP_URL",
    "AGENTPROTO_REMOTE_MCP_AUTH",
    "AGENTPROTO_REMOTE_APP_ID",
  ] as const
  const saved: Record<string, string | undefined> = {}

  function clearEnv() {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  }

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it("returns undefined when neither the flag nor the env var is set (default local-daemon path)", () => {
    clearEnv()
    expect(resolveRemoteMcpTarget({})).toBeUndefined()
  })

  it("enables remote mode from --remote-mcp-url alone", () => {
    clearEnv()
    expect(resolveRemoteMcpTarget({ "remote-mcp-url": "https://api.example.com/mcp" })).toEqual({
      url: "https://api.example.com/mcp",
    })
  })

  it("falls back to AGENTPROTO_REMOTE_MCP_URL / _AUTH / _APP_ID env vars", () => {
    clearEnv()
    process.env.AGENTPROTO_REMOTE_MCP_URL = "https://api.example.com/mcp"
    process.env.AGENTPROTO_REMOTE_MCP_AUTH = "gld_env_token"
    process.env.AGENTPROTO_REMOTE_APP_ID = "dashboard"
    expect(resolveRemoteMcpTarget({})).toEqual({
      url: "https://api.example.com/mcp",
      authToken: "gld_env_token",
      appId: "dashboard",
    })
  })

  it("prefers an explicit flag over its env-var fallback", () => {
    clearEnv()
    process.env.AGENTPROTO_REMOTE_MCP_URL = "https://env.example.com/mcp"
    process.env.AGENTPROTO_REMOTE_MCP_AUTH = "gld_env_token"
    process.env.AGENTPROTO_REMOTE_APP_ID = "env-app"
    expect(
      resolveRemoteMcpTarget({
        "remote-mcp-url": "https://flag.example.com/mcp",
        "remote-mcp-auth": "gld_flag_token",
        "remote-app-id": "flag-app",
      }),
    ).toEqual({
      url: "https://flag.example.com/mcp",
      authToken: "gld_flag_token",
      appId: "flag-app",
    })
  })

  it("trims whitespace and omits authToken/appId when blank", () => {
    clearEnv()
    expect(
      resolveRemoteMcpTarget({
        "remote-mcp-url": "  https://api.example.com/mcp  ",
        "remote-mcp-auth": "   ",
        "remote-app-id": "",
      }),
    ).toEqual({ url: "https://api.example.com/mcp" })
  })

  it("treats a blank --remote-mcp-url (and blank env fallback) as unset", () => {
    clearEnv()
    expect(resolveRemoteMcpTarget({ "remote-mcp-url": "   " })).toBeUndefined()
  })
})

describe("resolveRemoteAppResourceUri", () => {
  it("maps a bare app id to its ui:// resource URI", () => {
    expect(resolveRemoteAppResourceUri("dashboard")).toBe("ui://dashboard")
  })

  it("passes a full ui:// URI through unchanged", () => {
    expect(resolveRemoteAppResourceUri("ui://dashboard")).toBe("ui://dashboard")
  })

  it("passes any other schemed URI through unchanged", () => {
    expect(resolveRemoteAppResourceUri("https://example.com/dashboard")).toBe(
      "https://example.com/dashboard",
    )
  })
})

describe("createDaemonMcpClientGetter", () => {
  it("sends no Authorization header for the local daemon (no authToken)", async () => {
    const getClient = createDaemonMcpClientGetter("http://127.0.0.1:18790/mcp", "test")
    await getClient().catch(() => {})
    expect((StreamableHTTPClientTransport as unknown as { lastOpts: unknown }).lastOpts).toEqual({})
  })

  it("sends a Bearer Authorization header when authToken is given (remote-target path)", async () => {
    const getClient = createDaemonMcpClientGetter("https://api.example.com/mcp", "test", {
      authToken: "gld_abc123",
    })
    await getClient().catch(() => {})
    expect((StreamableHTTPClientTransport as unknown as { lastOpts: unknown }).lastOpts).toEqual({
      requestInit: { headers: { Authorization: "Bearer gld_abc123" } },
    })
  })
})
describe("app serve UI-root resolution (regression: ui.path was ignored)", () => {
  async function writeApp(dir: string, frontmatter: string | null) {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    if (frontmatter !== null) {
      await writeFile(join(dir, ".agentproto", "APP.md"), `---\n${frontmatter}---\n`, "utf8")
    }
  }

  it("serves an app whose ui.path points at ui/index.html (not .agentproto/ui)", async () => {
    const dir = await mktmp()
    await writeApp(dir, "schema: app/v1\nui:\n  path: ui/index.html\n")
    await mkdir(join(dir, "ui"), { recursive: true })
    await writeFile(join(dir, "ui", "index.html"), "<html><body>UIPATH-MARKER</body></html>", "utf8")

    // Mirror runAppServe's exact resolution, then serve from the resolved
    // root through the same handler factory runAppServe uses.
    const { resolveAppUIRoot } = await import("@agentproto/app")
    const uiRoot = (await resolveAppUIRoot(dir)) ?? join(dir, ".agentproto", "ui")
    expect(uiRoot).toBe(join(dir, "ui"))

    const handler = createAppServeRequestHandler({
      uiRoot,
      appDir: dir,
      bridgeScript: buildBridgeScript("/__agentproto/tool-call"),
      allowedTools: undefined,
      getClient: async () => {
        throw new Error("no daemon in this test")
      },
    })
    const server = createServer(handler)
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address()
    const port = addr && typeof addr === "object" ? addr.port : 0
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`)
      expect(res.ok).toBe(true)
      const html = await res.text()
      expect(html).toContain("UIPATH-MARKER")
      expect(html).toContain("window.McpApp")
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it("fails loudly (exit 2) naming the missing ui.path file when there's no ui.build", async () => {
    const dir = await mktmp()
    await writeApp(dir, "schema: app/v1\nui:\n  path: ui/index.html\n")
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const code = await runAppServe([dir])
      expect(code).toBe(2)
      const out = errSpy.mock.calls.map(c => String(c[0])).join("")
      // ensureAppUiBuilt's error now fires before the old "resolved UI root
      // does not exist" check even runs — it names the exact missing FILE
      // (not just its directory) and points at the fix (declare ui.build).
      expect(out).toContain(join(dir, "ui", "index.html"))
      expect(out).toContain("ui.build")
    } finally {
      errSpy.mockRestore()
    }
  })

  it("fails loudly (exit 2) when a declared ui.build exits 0 but never lands ui.path", async () => {
    const dir = await mktmp()
    await writeApp(
      dir,
      "schema: app/v1\nui:\n  path: ui/index.html\n  build:\n    command: mkdir -p wrong-dir\n",
    )
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const code = await runAppServe([dir])
      expect(code).toBe(2)
      const out = errSpy.mock.calls.map(c => String(c[0])).join("")
      expect(out).toContain("still missing")
    } finally {
      errSpy.mockRestore()
    }
  })

  it("fails loudly (exit 2) naming the .agentproto/ui fallback when no ui frontmatter exists", async () => {
    const dir = await mktmp()
    await writeApp(dir, "schema: app/v1\nagents: []\nworkflows: []\n")
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const code = await runAppServe([dir])
      expect(code).toBe(2)
      const out = errSpy.mock.calls.map(c => String(c[0])).join("")
      expect(out).toContain(join(dir, ".agentproto", "ui"))
    } finally {
      errSpy.mockRestore()
    }
  })

  it("exits 2 with the build's error when a declared ui.build fails", async () => {
    const dir = await mktmp()
    await writeApp(
      dir,
      "schema: app/v1\nui:\n  path: ui/index.html\n  build:\n    command: echo boom-build 1>&2 && exit 5\n",
    )
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const code = await runAppServe([dir])
      expect(code).toBe(2)
      const out = errSpy.mock.calls.map(c => String(c[0])).join("")
      expect(out).toContain("exit 5")
      expect(out).toContain("boom-build")
    } finally {
      errSpy.mockRestore()
    }
  })

  it("fails with exit 2 when APP.md is missing entirely", async () => {
    const dir = await mktmp()
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const code = await runAppServe([dir])
      expect(code).toBe(2)
      const out = errSpy.mock.calls.map(c => String(c[0])).join("")
      expect(out).toContain("not an agentproto app")
    } finally {
      errSpy.mockRestore()
    }
  })
})

describe("app serve shell delivery (compression, etag, assets route)", () => {
  const PAD = `<script type="module">${"console.log('serve-padding');\n".repeat(300)}</script>`

  async function withServe(fn: (port: number, uiRoot: string) => Promise<void>): Promise<void> {
    const dir = await mktmp()
    const uiRoot = join(dir, ".agentproto", "ui")
    await mkdir(join(uiRoot, "assets"), { recursive: true })
    await writeFile(join(uiRoot, "index.html"), `<html><head></head><body>SERVE-MARKER${PAD}</body></html>`, "utf8")
    await writeFile(join(uiRoot, "assets", "index-abc123.js"), `export const y = "SERVE-ASSET";\n`.repeat(100), "utf8")
    await writeFile(join(uiRoot, "secret.txt"), "OUTSIDE-ASSETS", "utf8")
    const handler = createAppServeRequestHandler({
      uiRoot,
      appDir: dir,
      bridgeScript: buildBridgeScript("/__agentproto/tool-call"),
      allowedTools: undefined,
      getClient: async () => {
        throw new Error("no daemon in this test")
      },
    })
    const server = createServer(handler)
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address()
    const port = addr && typeof addr === "object" ? addr.port : 0
    try {
      await fn(port, uiRoot)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  it("serves the daemon's /apps/:appId/ui shape, br-encoded, revalidating with a strong etag", async () => {
    await withServe(async (port, uiRoot) => {
      for (const path of ["/", "/apps/@agentik/session-chat/ui", "/apps/%40agentik%2Fsession-chat/ui/"]) {
        const res = await rawGet(port, path, { "accept-encoding": "gzip, br" })
        expect(res.status, path).toBe(200)
        expect(res.headers["content-encoding"], path).toBe("br")
        expect(res.headers.vary, path).toBe("Origin, accept-encoding")
        expect(res.headers["cache-control"], path).toBe("no-cache")
        const html = brotliDecompressSync(res.body).toString("utf8")
        expect(html).toContain("SERVE-MARKER")
        expect(html).toContain("window.McpApp")
      }
      const first = await rawGet(port, "/apps/@agentik/session-chat/ui", { "accept-encoding": "gzip" })
      expect(first.headers["content-encoding"]).toBe("gzip")
      expect(gunzipSync(first.body).toString("utf8")).toContain("SERVE-MARKER")
      const etag = first.headers.etag as string
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/)
      const again = await rawGet(port, "/apps/@agentik/session-chat/ui", { "if-none-match": etag })
      expect(again.status).toBe(304)
      expect(again.body.length).toBe(0)

      await writeFile(join(uiRoot, "index.html"), "<html><head></head><body>SERVE-MARKER-V2</body></html>", "utf8")
      const changed = await rawGet(port, "/apps/@agentik/session-chat/ui", { "if-none-match": etag })
      expect(changed.status).toBe(200)
      expect(changed.body.toString("utf8")).toContain("SERVE-MARKER-V2")
    })
  })

  it("serves /apps/:appId/ui/assets/:file immutable + compressed, and 404s anything but a flat valid name", async () => {
    await withServe(async port => {
      const js = await rawGet(port, "/apps/@agentik/session-chat/ui/assets/index-abc123.js", { "accept-encoding": "br" })
      expect(js.status).toBe(200)
      expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8")
      expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable")
      expect(js.headers["content-encoding"]).toBe("br")
      expect(brotliDecompressSync(js.body).toString("utf8")).toContain("SERVE-ASSET")
      const revalidated = await rawGet(port, "/apps/@agentik/session-chat/ui/assets/index-abc123.js", {
        "if-none-match": js.headers.etag as string,
      })
      expect(revalidated.status).toBe(304)

      for (const bad of ["..", ".hidden", "..%2Fsecret.txt", "a%2Fb.js", "", "missing.js"]) {
        const res = await rawGet(port, `/apps/@agentik/session-chat/ui/assets/${bad}`, {})
        expect(res.status, bad).toBe(404)
        expect(res.body.toString("utf8"), bad).not.toContain("OUTSIDE-ASSETS")
      }
    })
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
