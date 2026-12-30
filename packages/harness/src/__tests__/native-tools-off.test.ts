import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** `start({ nativeTools: "none" })` on the real start path; only the child process and the ACP client are doubles. */

interface SpawnCall { env: Record<string, string> }
const spawnCalls: SpawnCall[] = []
const sessions: Array<{ kind: "new" | "load"; params: { cwd: string; meta?: unknown } }> = []
let handshakeError: Error | undefined

function fakeChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill: vi.fn(),
  }) as unknown as ChildProcess
  queueMicrotask(() => child.emit("spawn"))
  return child
}

vi.mock("node:child_process", async importOriginal => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn((_bin: string, _args: string[], opts: { env: Record<string, string> }) => {
    spawnCalls.push({ env: opts.env })
    return fakeChild()
  }),
}))

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: { loadSession: true },
    async newSession(params: { cwd: string; meta?: unknown }) {
      if (handshakeError) throw handshakeError
      sessions.push({ kind: "new", params })
      return { sessionId: "sess-1", availableModes: ["build", "plan", "mine"].map(id => ({ id, name: id })) }
    },
    async loadSession(params: { cwd: string; meta?: unknown }) {
      sessions.push({ kind: "load", params })
      return {}
    },
    onDisconnect: () => () => {},
    close: async () => {},
  })),
}))

const { defineHarness, createAgentCliRuntime } = await import("../define-agent-cli.js")
const { nativeToolsOffProblem } = await import("../native-tools-off.js")
const { npxCacheKey } = await import("../npx-fast-path.js")
import type { AgentCliDefinition, AgentCliNativeToolsOff, AgentCliStartOptions } from "../types.js"

const base = (id: string, pin: string, nativeToolsOff?: AgentCliNativeToolsOff): AgentCliDefinition => ({
  name: id,
  id,
  description: "test double",
  version: "0.1.0",
  bin: "npx",
  bin_args: ["-y", pin],
  install: [{ method: "npm", package: pin }],
  version_check: { cmd: `${id} --version`, parse: "(\\d+)", range: ">=0.0.0" },
  auth: { ref: "./SECRETS.md", state: { env: [] } },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./x.ACP.md",
  capabilities: { ...(nativeToolsOff ? { nativeToolsOff } : {}) },
})
const claude = () =>
  base("claude-code", "@acme/claude-acp@1.0.0", {
    via: "claude-options",
    provenOn: { "@acme/claude-acp": "1.0.0" },
    binaryEnv: ["ACME_CLAUDE_BIN"],
    webSearch: true,
  })
const opencode = () =>
  base("opencode", "@acme/opencode@1.0.0", { via: "opencode-config", provenOn: { "@acme/opencode": "1.0.0" } })
const codex = (): AgentCliDefinition => ({
  ...base("codex", "@acme/codex-acp@1.0.0", {
    via: "codex-config",
    provenOn: { "@acme/codex-acp": "1.0.0", "@acme/codex": "2.0.0" },
    notOn: ["win32"],
  }),
  stateHome: { env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"], seed: { "config.toml": "project_root_markers = []\n" } },
})

let root: string
const start = (definition: AgentCliDefinition, opts: AgentCliStartOptions = {}) =>
  createAgentCliRuntime(defineHarness(definition)).start({ cwd: root, nativeTools: "none", ...opts })

const writePackage = (dir: string, manifest: Record<string, unknown>) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest))
}
/** The wrapper in npm's cache, with the dependency at `version`. */
function installCodex(version: string): void {
  const modules = join(root, "npm", "_npx", npxCacheKey(["@acme/codex-acp@1.0.0"]), "node_modules")
  writePackage(join(modules, "@acme/codex-acp"), { version: "1.0.0", bin: "./cli.js" })
  writeFileSync(join(modules, "@acme/codex-acp", "cli.js"), "")
  writePackage(join(modules, "@acme/codex"), { version })
  mkdirSync(join(modules, ".bin"), { recursive: true })
  symlinkSync("../@acme/codex-acp/cli.js", join(modules, ".bin", "codex-acp"))
}

beforeEach(() => {
  spawnCalls.length = 0
  sessions.length = 0
  handshakeError = undefined
  root = realpathSync(mkdtempSync(join(tmpdir(), "native-tools-off-")))
  vi.stubEnv("npm_config_cache", join(root, "npm"))
  for (const name of ["CODEX_CONFIG", "CODEX_HOME", "OPENCODE_CONFIG_CONTENT", "ACME_CLAUDE_BIN"]) vi.stubEnv(name, undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe("refusals: nothing is started", () => {
  const refusal = async (definition: AgentCliDefinition, opts?: AgentCliStartOptions) => {
    const error = await start(definition, opts).then(() => undefined, (e: Error & { code?: string }) => e)
    expect(error?.code).toBe("native_tools_unenforceable")
    expect(spawnCalls).toEqual([])
    return error!.message
  }

  it("a harness that does not declare it", async () => {
    expect(await refusal(base("hermes", "@acme/hermes@1.0.0"))).toBe(
      "hermes cannot run without its built-in tools. Run this agent with another coding agent.",
    )
  })
  it("a harness that cannot keep only web search refuses web-search", async () => {
    for (const harness of [codex(), opencode()]) {
      expect(await refusal(harness, { nativeTools: "web-search" })).toBe(
        `${harness.id} cannot run without its built-in tools except web search. Run this agent with another coding agent.`,
      )
    }
  })
  it("a pinned version other than the proven one", async () => {
    expect(await refusal({ ...claude(), bin_args: ["-y", "@acme/claude-acp@1.0.1"] })).toContain("in this version")
  })
  it("a program the operator substituted, from the process or from the session's env", async () => {
    expect(await refusal(claude(), { env: { ACME_CLAUDE_BIN: "/opt/claude" } })).toContain("Unset ACME_CLAUDE_BIN")
    vi.stubEnv("ACME_CLAUDE_BIN", "/opt/claude")
    expect(await refusal(claude())).toContain("Unset ACME_CLAUDE_BIN")
  })
  it("Codex on Windows: says so, not to install it", () => {
    expect(nativeToolsOffProblem(codex(), "win32")).toBe("codex cannot run without its built-in tools on Windows for now.")
    expect(nativeToolsOffProblem(codex(), "linux")).toBeUndefined()
    const twoPackages = base("two", "@acme/two@1.0.0", { via: "claude-options", provenOn: { "@acme/two": "1.0.0", "@acme/dep": "1.0.0" } })
    for (const harness of [claude(), opencode(), twoPackages]) expect(nativeToolsOffProblem(harness, "win32")).toBeUndefined()
    expect(nativeToolsOffProblem(claude(), "linux", "web-search")).toBeUndefined()
    expect(nativeToolsOffProblem(codex(), "linux", "web-search")).toBe("codex cannot run without its built-in tools except web search.")
  })
  it.runIf(process.platform !== "win32")("a dependency whose version is not known yet: says to install", async () => {
    expect(await refusal(codex())).toContain("Run `agentproto install codex`")
  })
  it.runIf(process.platform !== "win32")("a dependency that resolved to another version: names both", async () => {
    installCodex("2.0.1")
    const message = await refusal(codex())
    expect(message).toContain("@acme/codex 2.0.1")
    expect(message).toContain("(2.0.0)")
  })
  it.runIf(process.platform !== "win32")("an app's session: judged on the installed copy, the one it runs, not on the one in npm's cache", async () => {
    // `npm i -g` in a prefix of its own, with the dependency at `version`.
    const installedPath = (version: string): string => {
      const prefix = join(root, `prefix-${version}`)
      const pkg = join(prefix, "lib", "node_modules", "@acme", "codex-acp")
      writePackage(pkg, { version: "1.0.0", bin: "./cli.js" })
      writeFileSync(join(pkg, "cli.js"), "")
      writePackage(join(pkg, "node_modules", "@acme", "codex"), { version })
      mkdirSync(join(prefix, "bin"))
      symlinkSync("../lib/node_modules/@acme/codex-acp/cli.js", join(prefix, "bin", "codex-acp"))
      return [join(prefix, "bin"), process.env.PATH].join(delimiter)
    }
    const app = (PATH: string): AgentCliStartOptions => ({ env: { PATH }, fsZones: { readOnly: [root], writable: [] } })
    installCodex("2.0.0")
    expect(await refusal(codex(), app(installedPath("2.0.1")))).toContain("@acme/codex 2.0.1")
    // The other way round, this check lets it through.
    rmSync(join(root, "npm"), { recursive: true })
    installCodex("2.0.1")
    const later = await start(codex(), app(installedPath("2.0.0"))).then(() => undefined, (e: Error & { code?: string }) => e.code)
    expect(later).toBeUndefined()
  })
  it("an inline config that cannot be read", async () => {
    expect(await refusal(opencode(), { env: { OPENCODE_CONFIG_CONTENT: "{" } })).toContain("OPENCODE_CONFIG_CONTENT")
  })
})

describe("claude-code", () => {
  const off = { claudeCode: { options: { tools: [], strictMcpConfig: true } } }

  it("sends the setting with a new session and with a resumed one", async () => {
    await start(claude())
    await start(claude(), { resumeSessionId: "old" })
    expect(sessions.map(s => [s.kind, s.params.meta])).toEqual([["new", off], ["load", off]])
  })
  it("keeps only WebSearch and allows it for new and resumed sessions", async () => {
    const onlySearch = { claudeCode: { options: { tools: ["WebSearch"], strictMcpConfig: true, settings: { permissions: { allow: ["WebSearch"] } } } } }
    await start(claude(), { nativeTools: "web-search" })
    await start(claude(), {
      nativeTools: "web-search",
      resumeSessionId: "old",
      nativeSettings: { permissions: { allow: ["Bash(ls)"], deny: ["mcp__x__y"] } },
    })
    expect(sessions.map(s => [s.kind, s.params.meta])).toEqual([
      ["new", onlySearch],
      ["load", { claudeCode: { options: { ...onlySearch.claudeCode.options, settings: { permissions: { allow: ["Bash(ls)", "WebSearch"], deny: ["mcp__x__y"] } } } } }],
    ])
  })
  it("keeps the permission lines beside it", async () => {
    await start(claude(), { nativeSettings: { permissions: { deny: ["mcp__x__y"] } } })
    expect(sessions[0]!.params.meta).toEqual({
      claudeCode: { options: { ...off.claudeCode.options, settings: { permissions: { deny: ["mcp__x__y"] } } } },
    })
  })
  it("keeps the settings sources of an app's session beside it, new or resumed", async () => {
    const both = { claudeCode: { options: { ...off.claudeCode.options, settingSources: ["user", "project"] } } }
    await start(claude(), { isolateHostContext: true })
    await start(claude(), { isolateHostContext: true, resumeSessionId: "old" })
    expect(sessions.map(s => [s.kind, s.params.meta])).toEqual([["new", both], ["load", both]])
  })
  it("sends nothing when it was not asked", async () => {
    await start(claude(), { nativeTools: undefined })
    expect(sessions[0]!.params.meta).toBeUndefined()
  })
})

describe("opencode", () => {
  const mcpServers = [{ name: "acme tools", transport: "http" as const, url: "http://127.0.0.1:1/mcp" }]
  const config = () => JSON.parse(spawnCalls[0]!.env.OPENCODE_CONFIG_CONTENT!)

  it("denies everything but the session's own servers, whatever the posture, for every agent", async () => {
    await start(opencode(), { mcpServers, posture: "bypass" })
    const only = { "*": "deny", "acme_tools_*": "allow" }
    expect(config().permission).toEqual(only)
    expect(Object.keys(config().permission)).toEqual(["*", "acme_tools_*"])
    expect(config().default_agent).toBe("build")
    for (const name of ["build", "plan", "general", "explore"]) expect(config().agent[name].permission).toEqual(only)
    expect(spawnCalls[0]!.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1")
  })
  it("overrides an agent's own block and keeps a stricter rule on the session's servers", async () => {
    const prior = {
      model: "acme/m",
      mcp: { other: { type: "remote", url: "http://127.0.0.1:1/mcp" } },
      permission: { bash: "allow", acme_tools_send: "ask" },
      default_agent: "mine",
      agent: { mine: { prompt: "p", permission: { "*": "allow", acme_tools_drop: "deny" } } },
    }
    await start(opencode(), { mcpServers, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(prior) } })
    expect(config().model).toBe("acme/m")
    expect(config().mcp).toBeUndefined()
    expect(config().default_agent).toBe("build")
    expect(config().permission).toEqual({ "*": "deny", "acme_tools_*": "allow", acme_tools_send: "ask" })
    expect(config().agent.mine).toEqual({
      prompt: "p",
      permission: { "*": "deny", "acme_tools_*": "allow", acme_tools_send: "ask", acme_tools_drop: "deny" },
    })
  })
  it("does not switch to an agent whose rules it did not write", async () => {
    const session = await start(opencode(), { mcpServers })
    expect(session.availableModes.map(m => m.id)).toEqual(["build", "plan"])
    expect(await session.setSessionMode("mine")).toMatchObject({ applied: false })
  })
})

// The dependency check needs npm's POSIX cache layout, as the direct start of a cached package does.
describe.runIf(process.platform !== "win32")("codex", () => {
  beforeEach(() => installCodex("2.0.0"))
  const config = () => JSON.parse(spawnCalls[0]!.env.CODEX_CONFIG!)

  it("starts with no execution environment and its tools switched off, in its own home", async () => {
    const configDir = join(root, "session")
    await start(codex(), { configDir })
    const { env } = spawnCalls[0]!
    expect(env.CODEX_EXEC_SERVER_URL).toBe("none")
    expect(config()).toMatchObject({
      web_search: "disabled",
      agents: { enabled: false },
      features: { multi_agent: false, apps: false, plugins: false, computer_use: false },
      projects: { [root]: { trust_level: "untrusted" } },
    })
    expect(env.CODEX_HOME).toBe(configDir)
    const toml = readFileSync(join(configDir, "config.toml"), "utf8")
    expect(toml.startsWith("project_root_markers = []\nweb_search = ")).toBe(true)
    expect(toml).toContain("[features]\nmulti_agent = false")
  })
  it("keeps the other settings of the inline config, not the ones that add tools", async () => {
    const prior = {
      developer_instructions: "hi",
      features: { default_mode_request_user_input: true, apps: true },
      "features.multi_agent": true,
      "mcp_servers.extra": { url: "http://127.0.0.1:1" },
      mcp_servers: { other: {} },
      web_search: "live",
    }
    await start(codex(), { env: { CODEX_CONFIG: JSON.stringify(prior) } })
    const got = config()
    expect(got.developer_instructions).toBe("hi")
    expect(got.features).toMatchObject({ default_mode_request_user_input: true, apps: false, multi_agent: false })
    expect(got.web_search).toBe("disabled")
    expect(Object.keys(got).filter(k => k.includes(".") || k === "mcp_servers")).toEqual([])
  })
  it("gives Codex the real path of its workspace", async () => {
    const real = join(root, "work")
    mkdirSync(real)
    const link = join(root, "link")
    symlinkSync(real, link)
    await start(codex(), { cwd: link })
    expect(sessions[0]!.params.cwd).toBe(real)
    expect(Object.keys(config().projects)).toEqual([real])
  })
})

describe("a start that fails", () => {
  it("says what to do, after the harness's own error, and only for such a session", async () => {
    handshakeError = new Error("handshake refused")
    await expect(start(claude())).rejects.toThrow(
      /^handshake refused\nThis agent was started without claude-code's built-in tools.*`agentproto install claude-code --force`.*another coding agent\.$/s,
    )
    await expect(start(claude(), { nativeTools: undefined })).rejects.toThrow(/^handshake refused$/)
  })
})
