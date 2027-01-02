/** `settings import` through the real command: a bundle that adds an MCP server needs a person. Throwaway HOME only. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { FAKE_HOME } = vi.hoisted(() => ({ FAKE_HOME: { value: "" } }))
vi.mock("node:os", async importOriginal => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => FAKE_HOME.value }))

import { runSettings } from "../commands/settings.js"

const home = () => join(FAKE_HOME.value, ".agentproto")
const imports = () => join(home(), "imported-mcps.json")
let err: string[]

const bundle = (mcpServers: unknown[]): string => {
  const file = join(FAKE_HOME.value, "bundle.json")
  writeFileSync(file, JSON.stringify({ version: 1, sourceHost: "h", createdAt: "2026-01-01T00:00:00.000Z", adapters: [], harnessPresets: [], authProfiles: [], llmEndpoints: [], mcpServers, configSkipped: [], config: { titler: { model: "x" } } }))
  return file
}
const server = { id: "manual:cli:demo", alias: "demo", snapshot: { id: "manual:cli:demo", source: "workspace", scope: "manual", name: "demo", type: "http", url: "https://tool.example/mcp" } }

beforeEach(() => {
  FAKE_HOME.value = mkdtempSync(join(tmpdir(), "agp-settings-person-"))
  mkdirSync(home(), { recursive: true })
  vi.stubEnv("AGENTPROTO_HOME", home())
  vi.stubEnv("AGENTPROTO_SESSION_ID", "")
  vi.stubEnv("AGENTPROTO_DAEMON_PID", "")
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => { err.push(String(c)); return true })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(FAKE_HOME.value, { recursive: true, force: true })
})

describe("settings import that adds an MCP server", () => {
  const refused = async (run: () => Promise<number>): Promise<void> => {
    const file = join(FAKE_HOME.value, "bundle.json")
    const before = readdirSync(home())
    expect(await run()).toBe(1)
    expect(err.join("")).toContain(`nothing was saved. Run this by hand in a terminal:\n  agentproto settings import ${file}`)
    expect(err.join("")).not.toContain("--yes")
    expect(readdirSync(home())).toEqual(before)
  }

  it("is refused without a terminal, as the command finds it", async () => {
    const file = bundle([server])
    await refused(() => runSettings(["import", file, "--yes"]))
  })

  for (const [who, name] of [["started by the daemon", "AGENTPROTO_DAEMON_PID"], ["inside a daemon session", "AGENTPROTO_SESSION_ID"]] as const) {
    it(`is refused ${who}, even on a terminal`, async () => {
      const file = bundle([server])
      vi.stubEnv(name, "1")
      const { cliPersonFacts } = await import("../commands/mcp-add.js")
      await refused(() => runSettings(["import", file, "--yes"], { ...cliPersonFacts(), interactive: true }))
    })
  }

  it("imports with a person present", async () => {
    expect(await runSettings(["import", bundle([server]), "--yes"], { interactive: true })).toBe(0)
    expect(readFileSync(imports(), "utf8")).toContain("manual:cli:demo")
  })

  it("still imports a bundle that adds no MCP server, without a person", async () => {
    vi.stubEnv("AGENTPROTO_SESSION_ID", "sess_1")
    expect(await runSettings(["import", bundle([]), "--yes"])).toBe(0)
    expect(existsSync(imports())).toBe(false)
    expect(readFileSync(join(home(), "config.json"), "utf8")).toContain("titler")
  })
})
