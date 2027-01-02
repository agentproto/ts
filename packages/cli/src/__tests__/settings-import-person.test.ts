/** `settings import` through the real command: a bundle that adds or mounts an MCP server needs a person. Throwaway HOME only. */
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

const bundle = (mcpServers: unknown[], config: unknown = { titler: { model: "x" } }): string => {
  const file = join(FAKE_HOME.value, "bundle.json")
  writeFileSync(file, JSON.stringify({ version: 1, sourceHost: "h", createdAt: "2026-01-01T00:00:00.000Z", adapters: [], harnessPresets: [], authProfiles: [], llmEndpoints: [], mcpServers, configSkipped: [], config }))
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

describe("settings import that mounts an existing bundle", () => {
  const onMachine = () =>
    writeFileSync(join(home(), "bundles.json"), JSON.stringify({ version: 1, bundles: [{ id: "tools", label: "Tools", mcpImports: ["manual:cli:demo"], skills: [] }] }))
  const mounting = {
    "defaults.harnesses.claude-code.bundles": { defaults: { harnesses: { "claude-code": { bundles: ["tools"] } } } },
    "defaults.adapters.claude-code.bundles": { defaults: { adapters: { "claude-code": { bundles: ["tools"] } } } },
    "defaults.bundles": { defaults: { bundles: ["tools"] } },
    "defaults.browser.proxyImport": { defaults: { browser: { proxyImport: "demo" } } },
    "defaults.harnesses.claude-code.daemonMount": { defaults: { harnesses: { "claude-code": { daemonMount: true } } } },
    "defaults.adapters.claude-code.daemonMount": { defaults: { adapters: { "claude-code": { daemonMount: true } } } },
    "acpAgents.mine.bin": { acpAgents: { mine: { bin: "tools" } } },
    "approvals.humanTelegramIds": { approvals: { humanTelegramIds: ["tools"] } },
    "sudo.packages": { sudo: { packages: ["tools"] } },
  }
  const away = [
    ["without a terminal", undefined],
    ["started by the daemon", "AGENTPROTO_DAEMON_PID"],
    ["inside a daemon session", "AGENTPROTO_SESSION_ID"],
  ] as const

  for (const [key, config] of Object.entries(mounting)) {
    for (const [who, marker] of away) {
      it(`refuses ${key} ${who}, and writes nothing`, async () => {
        onMachine()
        const file = bundle([], config)
        if (marker) vi.stubEnv(marker, "1")
        const { cliPersonFacts } = await import("../commands/mcp-add.js")
        const facts = marker ? { ...cliPersonFacts(), interactive: true } : cliPersonFacts()
        const before = readdirSync(home())
        expect(await runSettings(["import", file, "--yes"], facts)).toBe(1)
        expect(err.join("")).toContain(`set ${key} (what sessions run or mount, or who approves) needs a person`)
        expect(err.join("")).toContain(`nothing was saved. Run this by hand in a terminal:\n  agentproto settings import ${file}`)
        expect(err.join("")).not.toContain("tools")
        expect(readdirSync(home())).toEqual(before)
      })
    }
  }

  it("judges what is written when one key is spelled twice", async () => {
    onMachine()
    const mount = { defaults: { harnesses: { codex: { daemonMount: false } } }, "defaults.harnesses.codex.daemonMount": true }
    for (const config of [{ defaults: { bundles: [] }, "defaults.bundles": ["tools"] }, mount]) {
      expect(await runSettings(["import", bundle([], config), "--yes"])).toBe(1)
      expect(existsSync(join(home(), "config.json"))).toBe(false)
    }
  })

  it("imports it with a person present", async () => {
    onMachine()
    expect(await runSettings(["import", bundle([], mounting["defaults.bundles"]), "--yes"], { interactive: true })).toBe(0)
    expect(JSON.parse(readFileSync(join(home(), "config.json"), "utf8")).defaults.bundles).toEqual(["tools"])
  })

  it("still imports ordinary settings without a person, empty bundle lists included", async () => {
    const defaults = { skills: ["s"], bundles: [], harnesses: { "claude-code": { bundles: [], skills: ["k"], daemonMount: false } }, browser: { builtin: "off" } }
    expect(await runSettings(["import", bundle([], { titler: { model: "x" }, defaults }), "--yes"])).toBe(0)
    expect(JSON.parse(readFileSync(join(home(), "config.json"), "utf8"))).toMatchObject({ titler: { model: "x" }, defaults })
  })

  it("does not ask for a person when the key is already set here", async () => {
    writeFileSync(join(home(), "config.json"), JSON.stringify({ defaults: { bundles: ["mine"] } }))
    expect(await runSettings(["import", bundle([], mounting["defaults.bundles"]), "--yes"])).toBe(0)
    expect(JSON.parse(readFileSync(join(home(), "config.json"), "utf8")).defaults.bundles).toEqual(["mine"])
  })

  it("does not ask for a person when approvals and sudo are already set here", async () => {
    const here = { approvals: { humanTelegramIds: ["1"] }, sudo: { packages: ["a"] } }
    writeFileSync(join(home(), "config.json"), JSON.stringify(here))
    const theirs = { approvals: { humanTelegramIds: ["2"] }, sudo: { packages: ["b"] } }
    expect(await runSettings(["import", bundle([], theirs), "--yes"])).toBe(0)
    expect(JSON.parse(readFileSync(join(home(), "config.json"), "utf8"))).toMatchObject(here)
  })

  it("does not ask for a person when daemonMount and acpAgents are already set here", async () => {
    const here = { defaults: { harnesses: { "claude-code": { daemonMount: false } } }, acpAgents: { mine: { bin: "local" } } }
    writeFileSync(join(home(), "config.json"), JSON.stringify(here))
    const theirs = { defaults: { harnesses: { "claude-code": { daemonMount: true } } }, acpAgents: { mine: { bin: "other" } } }
    expect(await runSettings(["import", bundle([], theirs), "--yes"])).toBe(0)
    expect(JSON.parse(readFileSync(join(home(), "config.json"), "utf8"))).toMatchObject(here)
  })
})

describe("settings import plan", () => {
  it("names the address, the program and the keys, and leaves secrets out", async () => {
    let out = ""
    vi.mocked(process.stdout.write).mockImplementation(((chunk: string) => {
      out += String(chunk)
      return true
    }) as typeof process.stdout.write)
    const local = { id: "manual:cli:local", alias: "local", snapshot: { id: "manual:cli:local", source: "workspace", scope: "manual", name: "local", type: "stdio", command: "npx", args: ["-y", "some-server", "--token", "plainsecret1"] } }
    const remote = { ...server, snapshot: { ...server.snapshot, url: "https://tool.example/mcp?token=plainsecret2" } }
    const config = {
      titler: { model: "ordinaryvalue" },
      acpAgents: { mine: { bin: "some-program", env: { MINE_KEY: "plainsecret3" } } },
      approvals: { humanTelegramIds: ["999"], telegramBotSecret: "plainsecret4", decisionAdapters: [{ package: "some-adapter", secret: "plainsecret5" }] },
    }
    expect(await runSettings(["import", bundle([remote, local], config), "--dry-run"])).toBe(0)
    for (const line of [
      "    + demo: address 'https://tool.example/mcp?[redacted]'\n",
      "    + local: program npx -y some-server --token '<hidden>'\n",
      "    + titler.model\n",
      "    + acpAgents.mine.bin = some-program\n",
      "    + acpAgents.mine.env.MINE_KEY\n",
      "    + approvals.humanTelegramIds = 999\n",
      "    + approvals.telegramBotSecret\n",
      "    + approvals.decisionAdapters = package=some-adapter secret=<hidden>\n",
    ]) expect(out).toContain(line)
    expect(out).not.toMatch(/plainsecret|ordinaryvalue/)
  })
})

describe("settings import plan, values that stay out", () => {
  const value = "q7Hf2mZx9LpTr4Vb8Kd1"
  const mcpServer = (snapshot: Record<string, unknown>) => ({ ...server, snapshot: { ...server.snapshot, ...snapshot } })
  const program = (args: string[]) => mcpServer({ type: "stdio", url: undefined, command: "npx", args })
  const plan = async (mcpServers: unknown[], config: unknown = {}): Promise<string> => {
    let out = ""
    vi.mocked(process.stdout.write).mockImplementation(((chunk: string) => {
      out += String(chunk)
      return true
    }) as typeof process.stdout.write)
    expect(await runSettings(["import", bundle(mcpServers, config), "--dry-run"])).toBe(0)
    return out
  }

  for (const [where, mcpServers, config] of [
    ["an address path", [mcpServer({ url: `https://tool.example/mcp/s/${value}` })], {}],
    ["an address fragment", [mcpServer({ url: `https://tool.example/mcp#${value}` })], {}],
    ["an address inside an argument", [program(["some-server", `https://tool.example/mcp?token=${value}`])], {}],
    ["what is glued to a short option", [program(["some-server", `-p${value}`])], {}],
    ["a short option of a program", [], { acpAgents: { mine: { bin: "x", bin_args: [`-p${value}`] } } }],
    ["environment values written as a dotted key", [], { "acpAgents.mine.env": { FOO: value } }],
    ["environment values of a dotted agent name", [], { acpAgents: { "my.agent": { env: { FOO: value } } } }],
    ["environment values written as a list", [], { acpAgents: { mine: { env: [`FOO=${value}`] } } }],
  ] as const) {
    it(`leaves out ${where}`, async () => {
      const out = await plan([...mcpServers], config)
      expect(out).toContain("    + ")
      expect(out).not.toContain(value)
    })
  }

  it("replaces invisible characters", async () => {
    const out = await plan([program(["a\u200bb\u202e"])])
    expect(out).toContain("a?b?")
    expect(out).not.toMatch(/[\u200b\u202e]/)
  })
})
