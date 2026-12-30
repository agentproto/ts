import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `AgentCliDefinition.userProgram` on the real start path: only the agent's
 * child process and the ACP client are doubles. The installed program is a
 * real script, asked for its version. It has a made-up name, so nothing
 * installed on the machine running the test can be found instead.
 */

const spawnCalls: Array<{ env: Record<string, string> }> = []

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
vi.mock("../command-sandbox-wrap.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../command-sandbox-wrap.js")>()),
  willConfineAgentCliSpawn: vi.fn(async (o: { mode?: string }) => o.mode === "workspace"),
  wrapAgentCliSpawn: vi.fn(async (bin: string, args: string[]) => [bin, args]),
}))
vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: {},
    async newSession() {
      return { sessionId: "sess-1" }
    },
  })),
}))

const { defineHarness, createAgentCliRuntime } = await import("../define-agent-cli.js")
const { installedProgram } = await import("../user-program.js")
import type { AgentCliDefinition, AgentCliStartOptions, AgentCliUserProgram, ResolvedAuthSpec } from "../types.js"

const BIN = "agp-test-claude"
const ENV = "CLAUDE_CODE_EXECUTABLE"
const PROGRAM: AgentCliUserProgram = {
  bin: BIN,
  label: "Claude Code",
  env: ENV,
  minVersion: "2.1.327",
  homeDirs: [".local/bin"],
  install: { posix: "curl -fsSL https://example.test/install.sh | bash", win32: "irm https://example.test/install.ps1 | iex" },
  update: "claude update",
}

const definition = (withProgram = true): AgentCliDefinition => ({
  name: "claude-code",
  id: "claude-code",
  description: "test double",
  version: "0.1.0",
  bin: "npx",
  bin_args: ["-y", "@acme/claude-acp@1.0.0"],
  install: [{ method: "npm", package: "@acme/claude-acp" }],
  version_check: { cmd: "x", parse: "(\\d+)", range: ">=0.0.0" },
  auth: { ref: "./SECRETS.md", state: { env: [] } },
  provider: "anthropic",
  authEnforce: "always",
  authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./x.ACP.md",
  capabilities: {
    nativeToolsOff: { via: "claude-options", provenOn: { "@acme/claude-acp": "1.0.0" }, binaryEnv: [ENV] },
  },
  ...(withProgram ? { userProgram: PROGRAM } : {}),
})

const subscription = (ownLogin: boolean): ResolvedAuthSpec => ({
  mode: "subscription",
  credential: "FAKE-TOKEN",
  setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  unsetEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  explicit: true,
  enforce: "always",
  ...(ownLogin ? { nativeLogin: { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" } } } : {}),
})
const apiKey: ResolvedAuthSpec = {
  mode: "api-key",
  credential: "FAKE-KEY",
  setEnv: "ANTHROPIC_API_KEY",
  unsetEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
  explicit: true,
  enforce: "always",
}

describe.skipIf(process.platform === "win32")("userProgram: which copy of the CLI a session runs", () => {
  let home: string

  const install = (dir: string, version: string): string => {
    const path = join(home, dir, BIN)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `#!/bin/sh\necho "${version} (Claude Code)"\n`)
    chmodSync(path, 0o755)
    return path
  }
  const start = async (opts: AgentCliStartOptions = {}, withProgram = true) => {
    spawnCalls.length = 0
    const session = await createAgentCliRuntime(defineHarness(definition(withProgram))).start({
      cwd: home,
      auth: subscription(true),
      ...opts,
    })
    return { program: session.program, env: spawnCalls[0]!.env }
  }
  const CODE = "[user_program_unavailable at userProgram] "
  const refusal = async (opts: AgentCliStartOptions = {}) => {
    const message = await start(opts).then(
      () => "started",
      (err: Error) => err.message,
    )
    expect(spawnCalls).toHaveLength(0)
    return message
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agp-user-program-"))
    vi.stubEnv("HOME", home)
    vi.stubEnv(ENV, "")
    delete process.env[ENV]
    vi.spyOn(console, "info").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  it("own login: runs the installed program, found outside a short PATH", async () => {
    const path = install(".local/bin", "2.1.355")
    const { program, env } = await start()
    expect(env[ENV]).toBe(path)
    expect(program).toEqual({ source: "user", path, version: "2.1.355" })
  })

  it("finds it in agentproto's own npm prefix", async () => {
    const path = install(".agentproto/npm/bin", "2.1.327")
    expect((await start()).env[ENV]).toBe(path)
  })

  it("passes over an old copy earlier on PATH for a recent one, and over a project's node_modules/.bin", async () => {
    const old = install("old", "2.1.100")
    const local = install("repo/node_modules/.bin", "2.1.999")
    const path = install(".local/bin", "2.1.355")
    vi.stubEnv("PATH", [dirname(local), dirname(old), process.env.PATH].join(delimiter))
    expect((await start()).env[ENV]).toBe(path)
  })

  it("missing: refuses the start and names the install command", async () => {
    expect(await refusal()).toBe(
      CODE +
        `Claude Code is not installed. This session uses your own Claude Code login, so it runs the \`${BIN}\` program ` +
        "installed on this machine, and none was found on PATH or in ~/.local/bin, ~/.agentproto/npm/bin. " +
        `Install it with \`curl -fsSL https://example.test/install.sh | bash\`, run \`${BIN}\` once to sign in, then start the session again.`,
    )
  })

  it("too old: refuses the start and names the update command", async () => {
    const path = install(".local/bin", "2.1.326")
    expect(await refusal()).toBe(
      CODE +
        `Claude Code 2.1.326 at ${path} is too old. This session uses your own Claude Code login, so it runs the \`${BIN}\` ` +
        "program installed on this machine, and 2.1.327 or newer is needed. Run `claude update`, then start the session again.",
    )
  })

  it("a program the operator named is kept, whatever is installed", async () => {
    install(".local/bin", "2.1.355")
    const chosen = install("chosen", "2.1.340")
    vi.stubEnv(ENV, chosen)
    for (const auth of [subscription(true), apiKey]) {
      const { program, env } = await start({ auth })
      expect(env[ENV]).toBe(chosen)
      expect(program).toEqual({ source: "operator", path: chosen, version: "2.1.340" })
    }
  })

  it("a program the operator named that is too old is refused", async () => {
    const chosen = install("chosen", "2.0.1")
    vi.stubEnv(ENV, chosen)
    expect(await refusal()).toBe(
      CODE +
        `${ENV} points to ${chosen}, which is Claude Code 2.0.1: 2.1.327 or newer is needed. ` +
        `Run \`${chosen} update\`, or unset ${ENV} and restart agentproto.`,
    )
  })

  it("a program the operator named that does not run is refused", async () => {
    vi.stubEnv(ENV, join(home, "nowhere"))
    expect(await refusal()).toContain("did not report a version")
  })

  it.each([
    ["an API key", { auth: apiKey }, "api-key"],
    ["a stored token", { auth: subscription(false) }, "not-own-login"],
    ["a confined session", { commandSandbox: "workspace" as const }, "confined"],
  ])("%s keeps the shipped copy, and says why", async (_name, opts, reason) => {
    install(".local/bin", "2.1.355")
    const { program, env } = await start(opts)
    expect(env).not.toHaveProperty(ENV)
    expect(program).toEqual({ source: "bundled", reason })
  })

  it("a session without built-in tools keeps the shipped copy", async () => {
    install(".local/bin", "2.1.355")
    const { program, env } = await start({ nativeTools: "none" })
    expect(env).not.toHaveProperty(ENV)
    expect(program).toEqual({ source: "bundled", reason: "no-native-tools" })
  })

  it("adds the program's path to the environment, and no other variable: no token, no key", async () => {
    install(".local/bin", "2.1.355")
    const before = Object.keys((await start({}, false)).env)
    const after = Object.keys((await start()).env)
    expect(after.filter(name => !before.includes(name))).toEqual([ENV])
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      expect(after).not.toContain(name)
    }
  })

  it("an empty install list still says what to do", async () => {
    await expect(installedProgram(PROGRAM, { PATH: "" }, { home, systemDirs: [] })).rejects.toThrow("is not installed")
  })

  it("on Windows, searches the .cmd of agentproto's npm prefix, and names the places it searched", async () => {
    const host = { home, platform: "win32" as const, systemDirs: [] }
    await expect(installedProgram(PROGRAM, { PATH: "" }, host)).rejects.toThrow(
      "none was found on PATH or in ~/.local/bin, ~/.agentproto/npm. Install it with `irm ",
    )
    const path = `${install(".agentproto/npm", "2.1.355")}.cmd`
    renameSync(path.slice(0, -".cmd".length), path)
    await expect(installedProgram(PROGRAM, { PATH: "" }, host)).resolves.toMatchObject({ path })
  })

  it("the version check gets no credential", async () => {
    const path = install(".local/bin", "2.1.355")
    writeFileSync(path, '#!/bin/sh\n[ -n "$ANTHROPIC_API_KEY" ] && exit 1\necho 2.1.355\n')
    vi.stubEnv("ANTHROPIC_API_KEY", "FAKE-KEY")
    vi.stubEnv(ENV, path)
    expect((await start({ auth: apiKey })).program).toMatchObject({ source: "operator", path })
  })

  it("a relative path named by the operator is refused", async () => {
    vi.stubEnv(ENV, "./claude")
    expect(await refusal()).toContain("Set it to an absolute path")
  })
})
