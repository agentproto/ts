import { createServer, type Server } from "node:http"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type FakeMcp, type FakeMcpOptions, startFakeMcp } from "../../../collect/src/__tests__/fake-mcp"
import { cleanStores, cli, workdir } from "./helpers"
import { fileURLToPath } from "node:url"

const BROWSER_CONNECTORS = fileURLToPath(new URL("./fixtures/browser-connectors.mjs", import.meta.url))
const SITE = {
  "https://in.test/": { contentType: "text/html", text: "welcome, you are signed in" },
  "https://out.test/": { contentType: "text/html", text: "please log in" },
  "https://nocheck.test/": { contentType: "text/html", text: "anything" },
}

const servers: FakeMcp[] = []
const http: Server[] = []
afterEach(async () => {
  delete process.env.NEWS_URL
  while (servers.length) await servers.pop()!.close()
  while (http.length) await new Promise((r) => http.pop()!.close(() => r(undefined)))
  cleanStores()
})

async function mcp(options: FakeMcpOptions = {}): Promise<FakeMcp> {
  const s = await startFakeMcp({ site: { ...SITE }, ...options })
  servers.push(s)
  return s
}

const tabsClean = (s: FakeMcp) => {
  expect(s.closed.sort()).toEqual(s.opened.sort())
  expect(s.foreignTouched).toEqual([])
}

const PACE = ["--browser-pace", "0-0"]
const sessions = ["--connector", BROWSER_CONNECTORS]

describe("doctor with a browser", () => {
  it("lists tools, opens and closes a blank tab, and reports each session", async () => {
    const s = await mcp({ profile: "tab-tools", framing: "sse" })
    const dir = workdir("doctor-a")
    const r = await cli(["doctor", ...sessions, "--source", "site-in", "--source", "site-nocheck", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE], { cwd: dir })
    expect(r.stderr).toBe("")
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/browser: http:\/\/127\.0\.0\.1:\d+\/mcp profile tab-tools: ok/)
    expect(r.stdout).toContain("opened and closed a blank tab")
    expect(r.stdout).toMatch(/site-in\s+session.*browser:yes\s+open \(in\.test\)\s+yes/)
    expect(r.stdout).toMatch(/site-nocheck.*unknown \(nocheck\.test\)\s+yes/)
    expect(r.stdout).toContain("site-nocheck: session unknown: the connector declares no session check")
    // blank tab + the one check page
    expect(s.opened).toHaveLength(2)
    tabsClean(s)
    expect(new Set(s.calls.map((c) => c.tool))).toEqual(new Set(["browser_new_tab", "browser_navigate", "browser_evaluate", "browser_close_tab"]))
  })

  it("exits 1 when a requested connector has no open session, and says so in json", async () => {
    const s = await mcp({ profile: "tab-tools" })
    const dir = workdir("doctor-b")
    const r = await cli(["doctor", ...sessions, "--source", "site-in", "--source", "site-out", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--json", ...PACE], { cwd: dir })
    expect(r.code).toBe(1)
    const j = r.json<{ ok: boolean; browser: { ok: boolean; blankTab: boolean }; connectors: Array<{ id: string; session: { state: string }; usable: boolean; problems: string[] }> }>()
    expect(j.ok).toBe(false)
    expect(j.browser).toMatchObject({ ok: true, blankTab: true })
    const by = Object.fromEntries(j.connectors.map((c) => [c.id, c]))
    expect(by["site-in"]).toMatchObject({ usable: true, session: { state: "open" } })
    expect(by["site-out"]).toMatchObject({ usable: false, session: { state: "none" } })
    expect(by["site-out"]!.problems.join(" ")).toContain("no open session on out.test")
    tabsClean(s)
    // The check never reads cookies or tokens.
    const checks = s.calls.map((c) => String(c.args.expression ?? "")).filter((e) => e.includes("signed in"))
    expect(checks.length).toBeGreaterThan(0)
    expect(checks.join("\n")).not.toMatch(/cookie|localStorage|token/i)
  })

  it("exits 1 without a browser, naming the flag", async () => {
    const dir = workdir("doctor-c")
    const r = await cli(["doctor", ...sessions, "--source", "site-in"], { cwd: dir })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain("no browser: use --browser-mcp <url>")
    expect(r.stdout).toContain("no usable browser is configured")
  })

  it("exits 1 when the profile's tools are missing", async () => {
    const s = await mcp({ profile: "chrome-devtools" })
    const dir = workdir("doctor-d")
    const r = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--json"], { cwd: dir })
    expect(r.code).toBe(1)
    const j = r.json<{ browser: { ok: boolean; missingTools: string[] } }>()
    expect(j.browser.ok).toBe(false)
    expect(j.browser.missingTools).toContain("browser_new_tab")
    expect(s.opened).toHaveLength(0)
  })

  it("exits 1 when the browser server is unreachable, even if no connector needs it", async () => {
    const s = await mcp()
    const endpoint = s.endpoint
    await s.close()
    servers.pop()
    const dir = workdir("doctor-e")
    const r = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", endpoint, "--browser-profile", "tab-tools"], { cwd: dir })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain("FAILED")
  })

  it("works through a proxy tool and a fixed instance", async () => {
    const s = await mcp({ profile: "tab-tools", proxy: { tool: "call_remote", alias: "main" }, instance: "inst-1" })
    const dir = workdir("doctor-f")
    const r = await cli(
      ["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--browser-proxy-tool", "call_remote", "--browser-alias", "main", "--browser-instance", "inst-1", "--json", ...PACE],
      { cwd: dir },
    )
    expect(r.code).toBe(0)
    expect(r.json<{ browser: { proxy: boolean } }>().browser.proxy).toBe(true)
    tabsClean(s)
  })

  it("sends --browser-header and never prints its value", async () => {
    const s = await mcp({ profile: "tab-tools", requireHeader: { name: "authorization", value: "Bearer tok-1234567890" } })
    const dir = workdir("doctor-g")
    const good = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--browser-header", "Authorization: Bearer tok-1234567890", ...PACE], { cwd: dir })
    expect(good.code).toBe(0)
    expect(good.stdout + good.stderr).not.toContain("tok-1234567890")
    const bad = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--browser-header", "Authorization: Bearer wrong-9999999", "--json"], { cwd: dir })
    expect(bad.code).toBe(1)
    expect(bad.stdout + bad.stderr).not.toContain("wrong-9999999")
    expect(bad.json<{ browser: { error: string } }>().browser.error).toContain("401")
  })

  it("reads the browser settings from the environment", async () => {
    const s = await mcp({ profile: "tab-tools" })
    const dir = workdir("doctor-h")
    const r = await cli(["doctor", ...sessions, "--source", "site-in"], {
      cwd: dir,
      env: { COLLECT_BROWSER_MCP: s.endpoint, COLLECT_BROWSER_PROFILE: "tab-tools", COLLECT_BROWSER_PACE: "0-0" },
    })
    expect(r.code).toBe(0)
  })
})

describe("browser usage errors", () => {
  const dir = () => workdir("usage")
  it.each([
    [["--browser-proxy-tool", "t", "--browser-mcp", "http://127.0.0.1:1/mcp"], /go together/],
    [["--browser-alias", "a"], /needs --browser-mcp/],
    [["--browser-mcp", "ftp://x/mcp"], /http\(s\) URL/],
    [["--browser-mcp", "http://127.0.0.1:1/mcp", "--browser-profile", "nope"], /unknown browser profile/],
    [["--browser-mcp", "http://127.0.0.1:1/mcp", "--browser-header", "no-colon-secret-value"], /Name: value/],
    [["--browser-mcp", "http://127.0.0.1:1/mcp", "--browser-pace", "9-1"], /min-max/],
  ])("%j exits 2", async (flags, message) => {
    const r = await cli(["doctor", ...sessions, "--source", "site-in", ...flags], { cwd: dir() })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(message)
    expect(r.stderr).not.toContain("no-colon-secret-value")
  })
})

describe("run with a browser", () => {
  async function newsSite(mcpServer: FakeMcp) {
    const web = createServer((_req, res) => void res.writeHead(403, { "content-type": "text/plain" }).end("denied"))
    http.push(web)
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r))
    const { port } = web.address() as { port: number }
    const url = `http://127.0.0.1:${port}/front`
    // The fixture connector reads it when it plans.
    process.env.NEWS_URL = url
    const posts = [1, 2].map((n) => ({ id: `p${n}`, text: `post ${n}` }))
    mcpServer.site[url] = { contentType: "text/html", text: JSON.stringify({ posts }) }
    return url
  }

  it("escalates http 403 to the browser and closes every tab", async () => {
    const s = await mcp({ profile: "tab-tools" })
    const url = await newsSite(s)
    const dir = workdir("run-a")
    const store = join(dir, "store")
    expect((await cli(["init", store], { cwd: dir })).code).toBe(0)
    const r = await cli(["run", "--source", "news", ...sessions, "--store", store, "--rate-ms", "0", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE, "--json", "-q"], {
      cwd: dir,
    })
    expect(r.code).toBe(0)
    const report = r.json<{ connectors: Array<{ status: string; newItems: number; escalations: unknown[] }> }>()
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 2, escalations: [{ from: "http", to: "browser", count: 1 }] })
    expect(s.opened).toHaveLength(1)
    tabsClean(s)
  })

  it("skips a browser-only connector, with a reason, when no browser is configured", async () => {
    const dir = workdir("run-b")
    const store = join(dir, "store")
    await cli(["init", store], { cwd: dir })
    const r = await cli(["run", "--source", "site-in", ...sessions, "--store", store, "--json", "-q"], { cwd: dir })
    expect(r.code).toBe(1)
    expect(r.json<{ connectors: Array<{ status: string }> }>().connectors[0]!.status).toBe("skipped")
  })

  it("never prints a header value, even in the run output", async () => {
    const s = await mcp({ profile: "tab-tools", requireHeader: { name: "x-key", value: "key-abcdef123456" } })
    const url = await newsSite(s)
    const dir = workdir("run-c")
    const store = join(dir, "store")
    await cli(["init", store], { cwd: dir })
    const r = await cli(["run", "--source", "news", ...sessions, "--store", store, "--rate-ms", "0", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--browser-header", "x-key: key-abcdef123456", ...PACE], {
      cwd: dir,
    })
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).not.toContain("key-abcdef123456")
    expect(s.headersSeen.every((h) => h["x-key"] === "key-abcdef123456")).toBe(true)
  })
})
