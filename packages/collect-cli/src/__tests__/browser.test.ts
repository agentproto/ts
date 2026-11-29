import { createServer, type Server } from "node:http"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { type FakeMcp, type FakeMcpOptions, startFakeMcp } from "../../../collect/src/__tests__/fake-mcp"
import { cleanStores, cli, workdir } from "./helpers"
import { fileURLToPath } from "node:url"

const BROWSER_CONNECTORS = fileURLToPath(new URL("./fixtures/browser-connectors.mjs", import.meta.url))
const SITE = {
  "https://in.test/": { contentType: "text/html", text: "welcome, you are signed in" },
  "https://out.test/": { contentType: "text/html", text: "please log in" },
  "https://nocheck.test/": { contentType: "text/html", text: "anything" },
  "https://leaky.test/": { contentType: "text/html", text: "hello" },
  "https://boom.test/": { contentType: "text/html", text: "hello" },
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
    expect(r.stdout).toContain("opened a probe tab, navigated it to a safe data: URL, evaluated 1+1 in it and closed it")
    expect(r.stdout).toMatch(/site-in\s+session.*browser:yes\s+open \(in\.test\)\s+yes/)
    expect(r.stdout).toMatch(/site-nocheck.*unknown \(nocheck\.test\)\s+yes/)
    expect(r.stdout).toContain("site-nocheck: session unknown: the connector declares no session check")
    // blank tab + the one check page
    expect(s.opened).toHaveLength(2)
    tabsClean(s)
    expect(new Set(s.calls.map((c) => c.tool))).toEqual(new Set(["browser_new_tab", "browser_navigate", "browser_evaluate", "browser_close_tab", "browser_list_owned_tabs"]))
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

  it.each(["chrome-devtools", "chrome-devtools-index"] as const)("%s: evaluates 1+1 on the probe tab, directly and through a proxy, and checks every tool of the profile", async (profile) => {
    for (const proxy of [undefined, { tool: "call_remote", alias: "main" }]) {
      const s = await mcp({ profile, ...(proxy ? { proxy } : {}) })
      const dir = workdir("doctor-probe")
      const flags = proxy ? ["--browser-proxy-tool", proxy.tool, "--browser-alias", proxy.alias] : []
      const r = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", profile, ...flags, "--json", ...PACE], { cwd: dir })
      expect(r.code).toBe(0)
      expect(r.json<{ browser: { evaluate: boolean } }>().browser.evaluate).toBe(true)
      expect(s.calls.some((c) => String(c.args.function ?? "").includes("1+1"))).toBe(true)
      // The probe tab is navigated to a safe data: URL, through the proxy too.
      expect(s.calls.some((c) => c.tool === "navigate_page" && String(c.args.url).startsWith("data:text/html,collect-probe"))).toBe(true)
      // Only the index fallback selects pages; the id profile names them in every call.
      expect(s.calls.some((c) => c.tool === "select_page")).toBe(profile === "chrome-devtools-index")
      if (profile === "chrome-devtools") expect(s.calls.filter((c) => ["navigate_page", "evaluate_script", "close_page"].includes(c.tool)).every((c) => typeof c.args.pageId === "number")).toBe(true)
      tabsClean(s)
    }
  })

  it("reports missing tools for each profile", async () => {
    const s = await mcp({ profile: "tab-tools" })
    const dir = workdir("doctor-tools")
    const index = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "chrome-devtools-index", "--json"], { cwd: dir })
    expect(index.code).toBe(1)
    expect(index.json<{ browser: { missingTools: string[] } }>().browser.missingTools).toEqual(expect.arrayContaining(["select_page", "list_pages"]))
    const ids = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "chrome-devtools", "--json"], { cwd: dir })
    expect(ids.code).toBe(1)
    expect(ids.json<{ browser: { missingTools: string[] } }>().browser.missingTools).toEqual(expect.arrayContaining(["new_page", "list_pages"]))
  })

  it("says when the profile does not match how the server names pages", async () => {
    const dir = workdir("doctor-mismatch")
    const old = await mcp({ profile: "chrome-devtools-index" })
    const a = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", old.endpoint, "--browser-profile", "chrome-devtools", "--json"], { cwd: dir })
    expect(a.code).toBe(1)
    expect(a.json<{ browser: { error: string } }>().browser.error).toContain("--browser-profile chrome-devtools-index")
    const current = await mcp({ profile: "chrome-devtools" })
    const b = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", current.endpoint, "--browser-profile", "chrome-devtools-index", "--json"], { cwd: dir })
    expect(b.code).toBe(1)
    expect(b.json<{ browser: { error: string } }>().browser.error).toContain("--browser-profile chrome-devtools")
    expect(old.opened).toHaveLength(0)
  })

  it("lets only a fixed code cross back from a session check, and reports fixed words", async () => {
    const s = await mcp({ profile: "tab-tools" })
    const dir = workdir("doctor-bool")
    const r = await cli(["doctor", ...sessions, "--source", "site-leaky", "--source", "site-boom", "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--json", ...PACE], { cwd: dir })
    expect(r.stdout + r.stderr).not.toMatch(/tok-LEAK-123|boom-secret-123/)
    const j = r.json<{ ok: boolean; connectors: Array<{ id: string; usable: boolean; session: { state: string; note?: string } }> }>()
    const by = Object.fromEntries(j.connectors.map((c) => [c.id, c]))
    // Only `=== true` means logged in: a string is "none", and a throw is caught page-side.
    expect(by["site-leaky"]!.session).toEqual({ site: "leaky.test", state: "none" })
    expect(by["site-boom"]!.session).toMatchObject({ state: "error", note: "the check could not run" })
    expect(by["site-in"]!.session).toEqual({ site: "in.test", state: "open" })
    // The actual MCP replies of the three checks carry the fixed code and nothing else.
    const checkReplies = s.evalReplies.filter((t) => /"value": "(open|none|error)"/.test(t))
    expect(checkReplies.map((t) => JSON.parse(t) as unknown)).toEqual(expect.arrayContaining([{ value: "none", truncated: false }, { value: "error", truncated: false }, { value: "open", truncated: false }]))
    expect(s.evalReplies.join("\n")).not.toMatch(/tok-LEAK-123|boom-secret-123/)
    // `ok` and the exit code come from the same predicate.
    expect(j.ok).toBe(false)
    expect(r.code).toBe(1)
    tabsClean(s)
  })

  it("reports a probe tab that cannot be closed as an unhealthy browser, and still tries to dispose", async () => {
    const s = await mcp({ profile: "tab-tools" })
    s.inject.isError!.set("browser_close_tab", "the tab refuses to close")
    const dir = workdir("doctor-close")
    const r = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--json", ...PACE], { cwd: dir })
    const j = r.json<{ ok: boolean; browser: { ok: boolean; probeClosed: boolean; error: string } }>()
    expect(j.ok).toBe(false)
    expect(j.browser).toMatchObject({ ok: false, probeClosed: false })
    expect(j.browser.error).toContain("probe tab could not be closed")
    expect(r.code).toBe(1)
    // The disposal asked again, best effort (the browser still refuses).
    expect(s.calls.filter((c) => c.tool === "browser_close_tab").length).toBeGreaterThan(1)
    const text = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE], { cwd: dir })
    expect(text.code).toBe(1)
    expect(text.stdout).toContain("FAILED")
  })

  it("keeps the JSON ok and the exit code in step, and reports that it cannot list tabs", async () => {
    const s = await mcp({ profile: "tab-tools", noList: true })
    const dir = workdir("doctor-nolist")
    const json = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--json", ...PACE], { cwd: dir })
    expect(json.json<{ ok: boolean; browser: { listing: boolean } }>()).toMatchObject({ ok: true, browser: { listing: false } })
    expect(json.code).toBe(0)
    const text = await cli(["doctor", ...sessions, "--source", "site-in", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE], { cwd: dir })
    expect(text.stdout).toContain("cannot list tabs")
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

describe("run with a browser: cancellation and secrets", () => {
  async function web(s: FakeMcp) {
    const server = createServer((_req, res) => void res.writeHead(403, { "content-type": "text/plain" }).end("denied"))
    http.push(server)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/front`
    process.env.NEWS_URL = url
    s.site[url] = { contentType: "text/html", text: JSON.stringify({ posts: [{ id: "p1", text: "post" }] }) }
    return url
  }

  it("a SIGINT during a navigation leaves every tab closed, and the interrupted run resumes to completion", async () => {
    const s = await mcp({ profile: "tab-tools" })
    await web(s)
    const dir = workdir("run-sigint")
    const store = join(dir, "store")
    await cli(["init", store], { cwd: dir })
    s.inject.hang!.add("browser_navigate")
    const ctl = new AbortController()
    const running = cli(["run", "--source", "news", ...sessions, "--store", store, "--rate-ms", "0", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE, "--json", "-q"], { cwd: dir, signal: ctl.signal })
    while (!s.calls.some((c) => c.tool === "browser_navigate")) await new Promise((r) => setTimeout(r, 5))
    ctl.abort()
    const r = await running
    expect(r.code).toBe(1)
    const interrupted = r.json<{ interrupted: boolean; runId: string }>()
    expect(interrupted.interrupted).toBe(true)
    expect(s.opened).toHaveLength(1)
    tabsClean(s)
    // The browser answers again: the same run resumes and finishes its task.
    s.inject.hang!.clear()
    const resumed = await cli(["resume", interrupted.runId, ...sessions, "--store", store, "--rate-ms", "0", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", ...PACE, "--json", "-q"], { cwd: dir })
    expect(resumed.code).toBe(0)
    expect(resumed.json<{ connectors: Array<{ status: string; newItems: number }> }>().connectors[0]).toMatchObject({ status: "ok", newItems: 1 })
    tabsClean(s)
  })

  it("a header value echoed by the server reaches no output, event or run record", async () => {
    const SECRET = "echo-secret-ABCDEF-987"
    const s = await mcp({ profile: "tab-tools", echoHeaders: true })
    await web(s)
    s.inject.isError!.set("browser_navigate", "navigation refused")
    const dir = workdir("run-echo")
    const store = join(dir, "store")
    await cli(["init", store], { cwd: dir })
    const r = await cli(["run", "--source", "news", ...sessions, "--store", store, "--rate-ms", "0", "--browser-mcp", s.endpoint, "--browser-profile", "tab-tools", "--browser-header", `x-secret-key: ${SECRET}`, ...PACE, "--json"], { cwd: dir })
    // The server did echo it, and the run failed on that very error.
    expect(s.echoed.join("")).toContain(SECRET)
    expect(r.code).toBe(1)
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(r.stdout + r.stderr).toContain("navigation refused")
    // Nothing persisted carries it either.
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]))
    for (const f of files(store)) {
      const text = readFileSync(f)
      const gz = f.endsWith(".gz") ? gunzipSync(text).toString() : text.toString()
      expect(gz).not.toContain(SECRET)
    }
    tabsClean(s)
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
