/**
 * Direct tests for `agentproto browser` (`commands/browser.ts`): usage and
 * dispatch, argument errors, and the stop/list paths against a mocked daemon.
 * Messages and table layout are read off the code.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
    httpGetJson: vi.fn(),
    httpPostJson: vi.fn(),
    printNoDaemonError: vi.fn(),
  }
})

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpGetJson = vi.mocked(helpers.httpGetJson)
const httpPostJson = vi.mocked(helpers.httpPostJson)
const printNoDaemonError = vi.mocked(helpers.printNoDaemonError)
const { runBrowser } = await import("../commands/browser.js")
const { browserAdapters } = await import("@agentproto/adapter-browser")

type Report = Awaited<ReturnType<typeof helpers.discoverDaemon>>

let out: string[]
let err: string[]

beforeEach(() => {
  out = []
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out.push(String(c))
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err.push(String(c))
    return true
  })
  discoverDaemon.mockReset()
  httpGetJson.mockReset()
  httpPostJson.mockReset()
  printNoDaemonError.mockReset()
  discoverDaemon.mockResolvedValue({ found: { url: "http://127.0.0.1:18790", token: "tok" } } as unknown as Report)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("agentproto browser — dispatch", () => {
  it("--help prints usage and exits 0", async () => {
    expect(await runBrowser(["--help"])).toBe(0)
    expect(out.join("")).toContain("Usage:\n  agentproto browser install <adapter>")
  })

  it("a missing or unknown sub-command exits 2 with usage", async () => {
    expect(await runBrowser([])).toBe(2)
    expect(err.join("")).toContain('agentproto browser: missing or unknown sub-command "".\n\n')
    err.length = 0
    expect(await runBrowser(["fly"])).toBe(2)
    expect(err.join("")).toContain('agentproto browser: missing or unknown sub-command "fly".\n\nagentproto browser — manage')
  })
})

describe("agentproto browser — argument errors", () => {
  it("install without an adapter, or with an unknown one", async () => {
    expect(await runBrowser(["install"])).toBe(2)
    expect(err.join("")).toBe(
      "agentproto browser install: missing adapter.\n" +
        "  Try: agentproto browser install camofox\n" +
        "       agentproto browser install bureau\n",
    )
    err.length = 0
    expect(await runBrowser(["install", "netscape"])).toBe(2)
    expect(err.join("")).toBe(
      'agentproto browser install: unknown adapter "netscape".\n' +
        `  Available: ${Object.keys(browserAdapters).join(", ")}\n`,
    )
  })

  it("start without an adapter, or with extra positionals", async () => {
    expect(await runBrowser(["start"])).toBe(2)
    expect(err.join("")).toContain("agentproto browser start: missing adapter.\n")
    err.length = 0
    expect(await runBrowser(["start", "camofox", "x", "y"])).toBe(2)
    expect(err.join("")).toBe("agentproto browser start: unexpected extra positionals: x y\n")
  })

  it("stop and status need exactly one session id", async () => {
    expect(await runBrowser(["stop"])).toBe(2)
    expect(err.join("")).toBe(
      "agentproto browser stop: missing session id.\n" +
        "  Try: agentproto browser stop <id>  (find ids with `agentproto browser list`)\n",
    )
    err.length = 0
    expect(await runBrowser(["stop", "a", "b"])).toBe(2)
    expect(err.join("")).toBe("agentproto browser stop: unexpected extra positionals: b\n")
    err.length = 0
    expect(await runBrowser(["status"])).toBe(2)
    expect(err.join("")).toContain("agentproto browser status: missing session id.\n")
    expect(discoverDaemon).not.toHaveBeenCalled()
  })

  it("strict parsing rejects an unknown flag", async () => {
    await expect(runBrowser(["list", "--nope"])).rejects.toThrow()
  })
})

describe("agentproto browser stop", () => {
  it("POSTs the kill route and reports SIGTERM", async () => {
    httpPostJson.mockResolvedValue({ ok: true, sessionId: "sess 1" })
    expect(await runBrowser(["stop", "sess 1"])).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith("http://127.0.0.1:18790/sessions/sess%201/kill", {}, "tok")
    expect(out.join("")).toBe("agentproto browser stop: SIGTERM sent to sess 1\n")
  })

  it("not running → exit 1; --json prints the result", async () => {
    httpPostJson.mockResolvedValue({ ok: false, sessionId: "s" })
    expect(await runBrowser(["stop", "s"])).toBe(1)
    expect(out.join("")).toBe("agentproto browser stop: s not running\n")
    out.length = 0
    expect(await runBrowser(["stop", "s", "--json"])).toBe(1)
    expect(JSON.parse(out.join(""))).toEqual({ ok: false, sessionId: "s" })
  })

  it("maps 401 / 404 / other errors", async () => {
    httpPostJson.mockRejectedValueOnce(new Error("HTTP 401: no"))
    expect(await runBrowser(["stop", "s"])).toBe(1)
    expect(err.join("")).toBe("agentproto browser stop: 401 Unauthorized — daemon token mismatch.\n")
    err.length = 0
    httpPostJson.mockRejectedValueOnce(new Error("HTTP 404: gone"))
    expect(await runBrowser(["stop", "s"])).toBe(2)
    expect(err.join("")).toBe('agentproto browser stop: no session "s".\n')
    err.length = 0
    httpPostJson.mockRejectedValueOnce(new Error("socket hang up"))
    expect(await runBrowser(["stop", "s"])).toBe(1)
    expect(err.join("")).toBe("agentproto browser stop: socket hang up\n")
  })

  it("no daemon → exit 2 via printNoDaemonError", async () => {
    discoverDaemon.mockResolvedValue({ found: null } as unknown as Report)
    expect(await runBrowser(["stop", "s"])).toBe(2)
    expect(printNoDaemonError).toHaveBeenCalledWith(expect.anything(), "agentproto browser stop")
  })
})

describe("agentproto browser list", () => {
  const sessions = [
    {
      id: "sess_aaaa",
      kind: "browser",
      status: "running",
      browserAdapterId: "camofox",
      browserBaseUrl: "http://127.0.0.1:9377",
      startedAt: new Date().toISOString(),
    },
    { id: "sess_bbbb", kind: "browser", status: "exited", startedAt: new Date().toISOString() },
    { id: "sess_agent", kind: "agent-cli", status: "running", startedAt: new Date().toISOString() },
  ]

  it("keeps browser sessions only; --alive keeps running ones; --json is raw", async () => {
    httpGetJson.mockResolvedValue({ sessions })
    expect(await runBrowser(["list", "--json"])).toBe(0)
    expect(httpGetJson).toHaveBeenCalledWith("http://127.0.0.1:18790/sessions")
    expect(JSON.parse(out.join("")).map((s: { id: string }) => s.id)).toEqual(["sess_aaaa", "sess_bbbb"])
    out.length = 0
    expect(await runBrowser(["list", "--alive", "--json"])).toBe(0)
    expect(JSON.parse(out.join("")).map((s: { id: string }) => s.id)).toEqual(["sess_aaaa"])
  })

  it("prints the table header and one row per browser session", async () => {
    httpGetJson.mockResolvedValue({ sessions })
    expect(await runBrowser(["list"])).toBe(0)
    expect(out[0]).toBe("\x1b[2mID         ADAPTER  STATUS   AGE     URL\x1b[0m\n")
    expect(out[1]!.startsWith("sess_aaaa  camofox  \x1b[32mrunning\x1b[0m  ")).toBe(true)
    expect(out[1]!.endsWith("  http://127.0.0.1:9377\n")).toBe(true)
    expect(out[2]!.startsWith("sess_bbbb           \x1b[2mexited \x1b[0m  ")).toBe(true)
    expect(out[2]!.endsWith("  —\n")).toBe(true)
    expect(out).toHaveLength(3)
  })

  it("empty results and HTTP errors", async () => {
    httpGetJson.mockResolvedValueOnce({ sessions: [] })
    expect(await runBrowser(["list"])).toBe(0)
    expect(out.join("")).toBe("No browser sessions.\n")
    out.length = 0
    httpGetJson.mockResolvedValueOnce({})
    expect(await runBrowser(["list", "--alive"])).toBe(0)
    expect(out.join("")).toBe("No alive browser sessions.\n")
    httpGetJson.mockRejectedValueOnce(new Error("HTTP 500: boom"))
    expect(await runBrowser(["list"])).toBe(1)
    expect(err.join("")).toBe("agentproto browser list: HTTP 500: boom\n")
  })
})
