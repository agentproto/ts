/**
 * Direct tests for `agentproto provider-preset` (`commands/presets.ts`).
 * Daemon discovery and the HTTP call are mocked; output is read off the code.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return { ...orig, discoverDaemon: vi.fn(), httpGetJson: vi.fn(), printNoDaemonError: vi.fn() }
})

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpGetJson = vi.mocked(helpers.httpGetJson)
const printNoDaemonError = vi.mocked(helpers.printNoDaemonError)
const { runProviderPresets, runPresets } = await import("../commands/presets.js")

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
  printNoDaemonError.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function daemonFound(): void {
  discoverDaemon.mockResolvedValue({ found: { url: "http://127.0.0.1:18790" } } as unknown as Awaited<
    ReturnType<typeof helpers.discoverDaemon>
  >)
}

describe("agentproto provider-preset", () => {
  it("--help and no subcommand print usage and exit 0", async () => {
    expect(await runProviderPresets(["--help"])).toBe(0)
    expect(await runProviderPresets([])).toBe(0)
    expect(out[0]).toContain("Usage:\n  agentproto provider-preset list [--json]\n")
    expect(out[1]).toBe(out[0])
  })

  it("unknown subcommand exits 2", async () => {
    expect(await runProviderPresets(["nope"])).toBe(2)
    expect(err.join("")).toBe('agentproto provider-preset: unknown subcommand "nope"\n  Known: list\n')
  })

  it("list without a daemon exits 2 via printNoDaemonError", async () => {
    discoverDaemon.mockResolvedValue({ found: null } as unknown as Awaited<ReturnType<typeof helpers.discoverDaemon>>)
    expect(await runProviderPresets(["list"])).toBe(2)
    expect(printNoDaemonError).toHaveBeenCalledWith(expect.anything(), "agentproto provider-preset list")
  })

  it("list prints a table from GET /presets", async () => {
    daemonFound()
    httpGetJson.mockResolvedValue({
      presets: [
        {
          slug: "moonshot",
          status: "ready",
          info: { schemaFlavor: "anthropic", keyEnv: "MOONSHOT_API_KEY", defaultModel: "kimi", baseUrl: "https://api.example" },
        },
        { slug: "bare", status: "available" },
      ],
    })
    expect(await runProviderPresets(["list"])).toBe(0)
    expect(httpGetJson).toHaveBeenCalledWith("http://127.0.0.1:18790/presets")
    const lines = out.join("").split("\n")
    expect(lines[0]).toBe(
      `${"ID".padEnd(12)}  ${"STATUS".padEnd(10)}  ${"SCHEMA".padEnd(10)}  ${"KEY ENV".padEnd(22)}  ${"DEFAULT MODEL".padEnd(18)}  BASE URL`,
    )
    expect(lines[1]).toBe(
      `${"moonshot".padEnd(12)}  ${"ready".padEnd(10)}  ${"anthropic".padEnd(10)}  ${"MOONSHOT_API_KEY".padEnd(22)}  ${"kimi".padEnd(18)}  https://api.example`,
    )
    expect(lines[2]).toBe(
      `${"bare".padEnd(12)}  ${"available".padEnd(10)}  ${"".padEnd(10)}  ${"".padEnd(22)}  ${"—".padEnd(18)}  `,
    )
  })

  it("list --json prints the raw presets; an empty list says so", async () => {
    daemonFound()
    httpGetJson.mockResolvedValueOnce({ presets: [{ slug: "x", status: "ready" }] })
    expect(await runProviderPresets(["list", "--json"])).toBe(0)
    expect(JSON.parse(out.join(""))).toEqual([{ slug: "x", status: "ready" }])
    out.length = 0
    httpGetJson.mockResolvedValueOnce({ presets: [] })
    expect(await runProviderPresets(["list"])).toBe(0)
    expect(out.join("")).toBe("No presets.\n")
  })

  it("an HTTP failure exits 1 with the message", async () => {
    daemonFound()
    httpGetJson.mockRejectedValue(new Error("HTTP 500: boom"))
    expect(await runProviderPresets(["list"])).toBe(1)
    expect(err.join("")).toBe("agentproto provider-preset list: HTTP 500: boom\n")
  })

  it("runPresets is the legacy alias", () => {
    expect(runPresets).toBe(runProviderPresets)
  })
})
