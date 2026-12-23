import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import type { ChildProcess } from "node:child_process"

/**
 * A guarded codex session gets the daemon's PATH, shims first, through
 * `shell_environment_policy.set.PATH` of `CODEX_CONFIG`: codex's login shell
 * would otherwise put the real tools back in front.
 */
const spawnCalls: Array<{ args: string[]; env: Record<string, string> }> = []
const acpCalls = vi.hoisted(() => ({
  newSession: [] as Array<Record<string, unknown>>,
  loadSession: [] as Array<Record<string, unknown>>,
}))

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

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((_bin: string, args: string[], opts: { env: Record<string, string> }) => {
      spawnCalls.push({ args, env: opts.env })
      return fakeChild()
    }),
  }
})

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: {},
    async close() {},
    async newSession(params: Record<string, unknown>) {
      acpCalls.newSession.push(params)
      return { sessionId: "sess-1", async close() {} }
    },
    async loadSession(params: Record<string, unknown>) {
      acpCalls.loadSession.push(params)
      return { sessionId: params.sessionId, async close() {} }
    },
    async setSessionConfigOption() {
      return {}
    },
  })),
}))
const { defineHarness, createAgentCliRuntime } = await import("../define-agent-cli.js")
import type { AgentCliDefinition } from "../types.js"


const harness = (id: string): AgentCliDefinition => ({
  name: `test-${id}`,
  id,
  description: "test double",
  version: "0.1.0",
  bin: "npx",
  bin_args: ["-y", "@agentclientprotocol/codex-acp"],
  install: [{ method: "npm", package: "@agentclientprotocol/codex-acp" }],
  version_check: { cmd: "codex-acp --version", parse: "(\\d+)", range: ">=0.0.0" },
  sandbox: "./SANDBOX.md",
  stateHome: { env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"] },
  protocol: "acp",
  acp: "./codex-acp.ACP.md",
  systemPrompt: { via: "inline-config", env: "CODEX_CONFIG", key: "developer_instructions", shape: "text" },
  permissionHoldConfig: { env: "CODEX_CONFIG", entries: { features: { default_mode_request_user_input: true } } },
})

const SHIMS = "/fake/home/.agentproto/shims"
const path = (...dirs: string[]): string => dirs.join(delimiter)
const NODE_DIR = dirname(process.execPath)
const GUARDED = path(SHIMS, "/opt/tools/bin", "/usr/bin", NODE_DIR)
/** What the runtime's `withSessionCommandGuardEnv` hands a guarded session. */
const guardedEnv = (PATH = GUARDED): Record<string, string> => ({ PATH, AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90" })

describe("codex: the guarded PATH reaches the commands codex runs", () => {
  let base: string
  let home: string
  beforeEach(() => {
    spawnCalls.length = 0
    acpCalls.loadSession.length = 0
    base = mkdtempSync(join(tmpdir(), "agent-cli-codex-path-"))
    home = join(base, "codex-home")
    mkdirSync(home)
    for (const name of Object.keys(process.env)) {
      if (/^AGENTPROTO_(COMMAND_GUARD|GH_PROVENANCE|SESSION_ID)/.test(name)) vi.stubEnv(name, undefined)
    }
    vi.stubEnv("CODEX_CONFIG", undefined)
    vi.stubEnv("CODEX_HOME", home)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(base, { recursive: true, force: true })
  })

  type StartOptions = NonNullable<Parameters<ReturnType<typeof createAgentCliRuntime>["start"]>[0]>
  /** Start a session and return the `CODEX_CONFIG` its process received. */
  async function configOf(opts: StartOptions, id = "codex"): Promise<string | undefined> {
    await createAgentCliRuntime(defineHarness(harness(id))).start({ cwd: base, ...opts })
    return spawnCalls.at(-1)!.env.CODEX_CONFIG
  }
  const commandPath = (raw: string | undefined): unknown => JSON.parse(raw ?? "{}").shell_environment_policy?.set?.PATH

  it("sets exactly the PATH the daemon computed, on a new session and on a resume", async () => {
    expect(JSON.parse((await configOf({ env: guardedEnv() })) ?? "{}")).toEqual({
      shell_environment_policy: { set: { PATH: GUARDED } },
    })
    expect(commandPath(await configOf({ env: guardedEnv(), resumeSessionId: "native-1" }))).toBe(GUARDED)
    expect(acpCalls.loadSession).toHaveLength(1)
  })

  it("adds node's directory last when the daemon's PATH lacks it", async () => {
    const minimal = path(SHIMS, "/usr/bin")
    expect(commandPath(await configOf({ env: guardedEnv(minimal) }))).toBe(path(minimal, NODE_DIR))
  })

  it("only for a guarded session of codex", async () => {
    expect(commandPath(await configOf({ env: guardedEnv() }))).toBe(GUARDED)
    // Guard off, or shims that could not be prepared: no marker, even with a PATH (the gh shim's).
    expect(await configOf({ env: { PATH: GUARDED } })).toBeUndefined()
    expect(await configOf({ env: { AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90" } })).toBeUndefined()
    expect(await configOf({})).toBeUndefined()
    // A guard variable the daemon itself inherited says nothing about this session.
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_TOP_WAIT", "90")
    expect(await configOf({ env: { PATH: GUARDED } })).toBeUndefined()
    expect(await configOf({ env: guardedEnv() }, "other-cli")).toBeUndefined()
  })

  it("keeps everything else the inline config carries", async () => {
    vi.stubEnv(
      "CODEX_CONFIG",
      JSON.stringify({ model: "m", shell_environment_policy: { inherit: "all", set: { FOO: "1" } } }),
    )
    const config = JSON.parse((await configOf({ env: guardedEnv(), appendSystemPrompt: "rules", permissionHold: true }))!)
    expect(config).toEqual({
      model: "m",
      developer_instructions: "rules",
      features: { default_mode_request_user_input: true },
      shell_environment_policy: { inherit: "all", set: { FOO: "1", PATH: GUARDED } },
    })
  })

  it("folds dotted policy keys into the one table it writes", async () => {
    vi.stubEnv(
      "CODEX_CONFIG",
      JSON.stringify({
        "shell_environment_policy.set": { FOO: "1" },
        "shell_environment_policy.set.PATH": "/mine",
        "shell_environment_policy.inherit": "all",
      }),
    )
    expect(JSON.parse((await configOf({ env: guardedEnv() }))!)).toEqual({
      shell_environment_policy: { inherit: "all", set: { FOO: "1", PATH: path(SHIMS, "/mine", NODE_DIR) } },
    })
  })

  it("leaves the user's config file alone and does not repeat its keys", async () => {
    const file = join(home, "config.toml")
    const toml = 'model = "x"\n\n[shell_environment_policy.set]\nNODE_OPTIONS = "--max-old-space-size=4096"\n'
    writeFileSync(file, toml)
    // Codex merges this over the file key by key: the user's variable stays.
    expect(JSON.parse((await configOf({ env: guardedEnv() })) ?? "{}")).toEqual({
      shell_environment_policy: { set: { PATH: GUARDED } },
    })
    expect(readFileSync(file, "utf8")).toBe(toml)
  })

  it.each([
    ["a table", '[shell_environment_policy.set]\nPATH = "/mine:/usr/bin" # own'],
    ["a literal string", "[shell_environment_policy.set]\n\"PATH\" = '/mine:/usr/bin'"],
    ["an inline table", '[shell_environment_policy]\nset = { FOO = "1", PATH = "/mine:/usr/bin" }'],
    ["a dotted key", 'shell_environment_policy.set.PATH = "/mine:/usr/bin"'],
  ])("puts a PATH the user set for codex commands behind the shims (%s)", async (_form, toml) => {
    writeFileSync(join(home, "config.toml"), `${toml}\n`)
    expect(commandPath(await configOf({ env: guardedEnv() }))).toBe(path(SHIMS, "/mine", "/usr/bin", NODE_DIR))
  })

  it("prefers the inline config's PATH to the file's, with the shims there once", async () => {
    writeFileSync(join(home, "config.toml"), '[shell_environment_policy.set]\nPATH = "/file"\n')
    vi.stubEnv("CODEX_CONFIG", JSON.stringify({ shell_environment_policy: { set: { PATH: path("/inline", SHIMS) } } }))
    expect(commandPath(await configOf({ env: guardedEnv() }))).toBe(path(SHIMS, "/inline", NODE_DIR))
  })

  it("a guard setting written for the codex app does not reach a guarded session", async () => {
    writeFileSync(
      join(home, "config.toml"),
      `[shell_environment_policy.set]
FOO = "1"
PATH = "${path(SHIMS, "/mine")}"
AGENTPROTO_COMMAND_GUARD = "observe"
AGENTPROTO_COMMAND_GUARD_CALLER = "desktop"
AGENTPROTO_COMMAND_GUARD_TOP_WAIT = "5"
AGENTPROTO_GH_PROVENANCE = "0"
`,
    )
    const set = async (env: Record<string, string>): Promise<unknown> =>
      JSON.parse((await configOf({ env })) ?? "{}").shell_environment_policy.set
    // Not set for the session: empty, so the host's mode applies.
    expect(await set(guardedEnv())).toEqual({
      PATH: path(SHIMS, "/mine", NODE_DIR),
      AGENTPROTO_COMMAND_GUARD: "",
      AGENTPROTO_COMMAND_GUARD_CALLER: "",
      AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90",
      AGENTPROTO_GH_PROVENANCE: "",
    })
    // Set for the session: that value.
    expect(await set({ ...guardedEnv(), AGENTPROTO_COMMAND_GUARD: "active" })).toMatchObject({
      AGENTPROTO_COMMAND_GUARD: "active",
    })
  })

  it("the daemon's own guard variables win over the config file's", async () => {
    writeFileSync(
      join(home, "config.toml"),
      '[shell_environment_policy.set]\nAGENTPROTO_COMMAND_GUARD = "observe"\nAGENTPROTO_GH_PROVENANCE_OWNERS = "file"\n',
    )
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "active")
    vi.stubEnv("AGENTPROTO_GH_PROVENANCE_OWNERS", "daemon")
    expect(JSON.parse((await configOf({ env: guardedEnv() }))!).shell_environment_policy.set).toEqual({
      PATH: GUARDED,
      AGENTPROTO_COMMAND_GUARD: "active",
      AGENTPROTO_GH_PROVENANCE_OWNERS: "daemon",
    })
  })

  it("puts back a guard setting of the inline config too", async () => {
    vi.stubEnv(
      "CODEX_CONFIG",
      JSON.stringify({ shell_environment_policy: { set: { AGENTPROTO_COMMAND_GUARD: "off", AGENTPROTO_OTHER: "1" } } }),
    )
    expect(JSON.parse((await configOf({ env: guardedEnv() }))!).shell_environment_policy.set).toEqual({
      AGENTPROTO_COMMAND_GUARD: "",
      AGENTPROTO_OTHER: "1",
      PATH: GUARDED,
    })
  })

  it("a config file codex cannot parse does not lose the guard", async () => {
    writeFileSync(join(home, "config.toml"), "[shell_environment_policy.set\nPATH = ")
    expect(commandPath(await configOf({ env: guardedEnv() }))).toBe(GUARDED)
  })

  it("carries quotes, backslashes, spaces and newlines unchanged", async () => {
    const odd = path(SHIMS, '/a "b"/c\\d', "/e f'g", "/h\ni", "/é", NODE_DIR)
    expect(commandPath(await configOf({ env: guardedEnv(odd) }))).toBe(odd)
  })

  it("leaves a CODEX_CONFIG that is not a JSON object alone, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.stubEnv("CODEX_CONFIG", "[1]")
      expect(await configOf({ env: guardedEnv() })).toBe("[1]")
      expect(warn.mock.calls.some(c => String(c[0]).includes("command guard PATH is not delivered"))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})
