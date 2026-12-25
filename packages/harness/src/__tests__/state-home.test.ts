import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChildProcess } from "node:child_process"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import type { AgentCliDefinition, AgentCliStateHome, AgentCliStateHomeContext } from "../types.js"
import { agentCliFrontmatterSchema } from "../schema.js"

/**
 * `stateHome` at the driver seam: an OS-confined spawn of a CLI that keeps
 * state under `$HOME` (codex) gets an isolated home with only the login file
 * linked back, and the sandbox grants exactly those paths. Spawns no real CLI.
 */

const spawnCalls: Array<{ bin: string; args: string[]; env: Record<string, string> }> = []

/** ENOENT for the next spawn instead of a child that starts. */
let failSpawn = false

function fakeChild(): ChildProcess {
  const child: ChildProcess = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => child.emit("exit", 0, null)),
  }) as unknown as ChildProcess
  const failure = failSpawn ? Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) : undefined
  queueMicrotask(() => (failure ? child.emit("error", failure) : child.emit("spawn")))
  return child
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], opts: { env: Record<string, string> }) => {
      spawnCalls.push({ bin, args, env: opts.env })
      return fakeChild()
    }),
  }
})

/** Prompts that reached a client, as `<session>:<text>`, in order. */
const prompts: string[] = []
let sessions = 0

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: {},
    async newSession() {
      const sessionId = `sess-${++sessions}`
      return {
        sessionId,
        async *prompt(message: unknown) {
          prompts.push(`${sessionId}:${JSON.stringify(message)}`)
          yield { kind: "turn-end", sessionId, reason: "completed" }
        },
        async cancel() {},
        async close() {},
      }
    },
    async close() {},
  })),
}))

const { defineHarness, createAgentCliRuntime } = await import("../define-agent-cli.js")

const codexLike = (): AgentCliDefinition => ({
  name: "codex",
  id: "codex",
  description: "test double",
  version: "0.1.0",
  // Not `npx`: an app's session would look for the installed package.
  bin: "stand-in",
  bin_args: ["acp"],
  install: [{ method: "npm", package: "@agentclientprotocol/codex-acp" }],
  version_check: { cmd: "npm view x", parse: "(\\d+)", range: ">=0.0.0" },
  sandbox: "./SANDBOX.md",
  stateHome: { env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"] },
  protocol: "acp",
  acp: "./codex-acp.ACP.md",
})

const backendAvailable = resolveCommandSandbox() !== null

describe("stateHome: isolated adapter home for confined spawns", () => {
  let prevHome: string | undefined
  let base: string
  let realHome: string
  let app: string
  let runWs: string
  beforeEach(() => {
    spawnCalls.length = 0
    prevHome = process.env.CODEX_HOME
    base = realpathSync(mkdtempSync(join(tmpdir(), "agent-cli-state-home-")))
    realHome = join(base, "real-codex")
    app = join(base, "app")
    runWs = join(base, "runs", "r1")
    for (const d of [realHome, app, runWs]) mkdirSync(d, { recursive: true })
    writeFileSync(join(realHome, "auth.json"), '{"tokens":{}}')
    writeFileSync(join(realHome, "config.toml"), 'model = "x"')
    // The operator's real home, as the ambient env names it.
    process.env.CODEX_HOME = realHome
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevHome
    rmSync(base, { recursive: true, force: true })
  })

  it.runIf(backendAvailable)(
    "points CODEX_HOME at the session config dir, links only auth.json, and grants exactly those paths",
    async () => {
      const configDir = join(base, "adapter-config", "sess_1")
      const runtime = createAgentCliRuntime(defineHarness(codexLike()))
      await runtime.start({ cwd: app, configDir, fsZones: { readOnly: [], writable: [runWs] } })

      const call = spawnCalls[0]!
      expect(["sandbox-exec", "bwrap"]).toContain(call.bin)
      expect(call.env.CODEX_HOME).toBe(configDir)
      const link = join(configDir, "auth.json")
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(readlinkSync(link)).toBe(join(realHome, "auth.json"))
      // config.toml (MCP servers, sandbox mode) stays out of reach.
      expect(() => lstatSync(join(configDir, "config.toml"))).toThrow()

      const argv = call.args.join("\n")
      expect(argv).toContain(configDir)
      expect(argv).toContain(join(realHome, "auth.json"))
      if (call.bin === "sandbox-exec") {
        // Never the real home as a whole.
        expect(argv).not.toContain(`(subpath "${realHome}")`)
      } else {
        expect(call.args).not.toContain(realHome)
      }
    },
  )

  it.runIf(backendAvailable)("re-asserts the link over a regular file left in a reused config dir", async () => {
    const configDir = join(base, "adapter-config", "sess_2")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "auth.json"), '{"stale":true}')
    const runtime = createAgentCliRuntime(defineHarness(codexLike()))
    await runtime.start({ cwd: app, configDir, fsZones: { readOnly: [], writable: [runWs] } })
    expect(lstatSync(join(configDir, "auth.json")).isSymbolicLink()).toBe(true)
  })

  it.runIf(backendAvailable)(
    "writes seed files into the isolated home, never through a link into the real one",
    async () => {
      const configDir = join(base, "adapter-config", "sess_4")
      mkdirSync(configDir, { recursive: true })
      // A reused dir holding a link to the operator's config must not be written through.
      symlinkSync(join(realHome, "config.toml"), join(configDir, "config.toml"))
      const def = codexLike()
      def.stateHome = { ...def.stateHome!, seed: { "config.toml": "project_root_markers = []\n" } }
      const runtime = createAgentCliRuntime(defineHarness(def))
      await runtime.start({ cwd: app, configDir, fsZones: { readOnly: [], writable: [runWs] } })

      const seeded = join(configDir, "config.toml")
      expect(lstatSync(seeded).isSymbolicLink()).toBe(false)
      expect(readFileSync(seeded, "utf8")).toBe("project_root_markers = []\n")
      expect(readFileSync(join(realHome, "config.toml"), "utf8")).toBe('model = "x"')
    },
  )

  it("leaves an unconfined spawn on the operator's own home", async () => {
    const runtime = createAgentCliRuntime(defineHarness(codexLike()))
    await runtime.start({ cwd: app, configDir: join(base, "adapter-config", "sess_3") })
    const call = spawnCalls[0]!
    expect(call.bin).not.toBe("sandbox-exec")
    expect(call.env.CODEX_HOME).toBe(realHome)
  })
})

describe("stateHome: isolate always", () => {
  let base: string
  let realHome: string
  let released: string[]
  let contexts: AgentCliStateHomeContext[]
  const prevHome = process.env.X_HOME
  beforeEach(() => {
    spawnCalls.length = 0
    failSpawn = false
    released = []
    contexts = []
    base = realpathSync(mkdtempSync(join(tmpdir(), "agent-cli-state-home-")))
    realHome = join(base, "real")
    mkdirSync(join(realHome, "tools"), { recursive: true })
    mkdirSync(join(realHome, "skills"))
    writeFileSync(join(realHome, "auth.json"), "{}")
    writeFileSync(join(realHome, "gateway.lock"), "")
    process.env.X_HOME = realHome
  })
  afterEach(() => {
    failSpawn = false
    if (prevHome === undefined) delete process.env.X_HOME
    else process.env.X_HOME = prevHome
    rmSync(base, { recursive: true, force: true })
  })

  const runtimeWith = (over: Partial<AgentCliStateHome> = {}) =>
    createAgentCliRuntime(
      defineHarness({
        ...codexLike(),
        stateHome: {
          env: "X_HOME",
          defaultDir: ".x",
          isolate: "always",
          share: ["auth.json", "skills"],
          shareReadOnly: ["tools"],
          prepare: async ctx => {
            contexts.push(ctx)
            return { env: { X_EXTRA: "1" } }
          },
          release: async dir => {
            released.push(dir)
          },
          ...over,
        },
      }),
    )

  it("gives two unconfined spawns two homes, linking only the declared entries", async () => {
    const runtime = runtimeWith()
    const dirs = [join(base, "cfg", "s1"), join(base, "cfg", "s2")]
    await Promise.all(dirs.map(configDir => runtime.start({ cwd: base, configDir })))

    expect(spawnCalls.map(c => c.env.X_HOME).sort()).toEqual(dirs)
    expect(spawnCalls.every(c => c.env.X_EXTRA === "1")).toBe(true)
    for (const dir of dirs) {
      expect(readlinkSync(join(dir, "auth.json"))).toBe(join(realHome, "auth.json"))
      expect(readlinkSync(join(dir, "tools"))).toBe(join(realHome, "tools"))
      expect(existsSync(join(dir, "gateway.lock"))).toBe(false)
      if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700)
    }
  })

  it("releases a home before reusing it and again when the session closes", async () => {
    const configDir = join(base, "cfg", "s1")
    const session = await runtimeWith().start({ cwd: base, configDir })
    expect(released).toEqual([configDir])
    await session.close()
    expect(released).toEqual([configDir, configDir])
    // The host owns this directory: a later resume needs it.
    expect(existsSync(configDir)).toBe(true)
  })

  it("does not release a home a newer spawn took over (restart of a live session)", async () => {
    const configDir = join(base, "cfg", "s1")
    const runtime = runtimeWith()
    const before = await runtime.start({ cwd: base, configDir })
    const after = await runtime.start({ cwd: base, configDir })
    released.length = 0
    await before.close()
    expect(released).toEqual([])
    await after.close()
    expect(released).toEqual([configDir])
  })

  it.each([
    ["the older session closes first", [0, 1]],
    ["the newer session closes first", [1, 0]],
  ])("releases a reused home once, for the latest spawn: %s", async (_name, order) => {
    const configDir = join(base, "cfg", "s1")
    const runtime = runtimeWith()
    const both = [await runtime.start({ cwd: base, configDir }), await runtime.start({ cwd: base, configDir })]
    released.length = 0
    for (const i of order) await both[i]!.close()
    expect(released).toEqual([configDir])
    // Nothing is remembered of a home no session holds: the next one owns it.
    released.length = 0
    await (await runtime.start({ cwd: base, configDir })).close()
    expect(released).toEqual([configDir, configDir])
  })

  it("gives the home back to the running session when the new spawn fails", async () => {
    const configDir = join(base, "cfg", "s1")
    const runtime = runtimeWith()
    const running = await runtime.start({ cwd: base, configDir })
    failSpawn = true
    await expect(runtime.start({ cwd: base, configDir })).rejects.toThrow()
    released.length = 0
    await running.close()
    expect(released).toEqual([configDir])
  })

  it("gives the home back when prepare fails", async () => {
    const configDir = join(base, "cfg", "s1")
    let fail = false
    const runtime = runtimeWith({
      prepare: async () => {
        if (fail) throw new Error("no home")
      },
    })
    const running = await runtime.start({ cwd: base, configDir })
    fail = true
    await expect(runtime.start({ cwd: base, configDir })).rejects.toThrow("no home")
    released.length = 0
    await running.close()
    expect(released).toEqual([configDir])
  })

  describe("while a new session starts on the same home", () => {
    /** An older session, and a newer one stuck in `prepare` until `go()`. */
    async function overlap() {
      const configDir = join(base, "cfg", "s1")
      let go = (): void => {}
      let entered = (): void => {}
      const inPrepare = new Promise<void>(r => (entered = r))
      let hold: Promise<void> | undefined
      const runtime = runtimeWith({
        prepare: async () => {
          if (!hold) return
          entered()
          await hold
        },
      })
      const older = await runtime.start({ cwd: base, configDir })
      hold = new Promise<void>(r => (go = r))
      const starting = runtime.start({ cwd: base, configDir })
      await inPrepare
      prompts.length = 0
      return { older, starting, go: () => go() }
    }
    const run = async (turn: AsyncIterable<{ kind: string; reason?: string }>) => {
      const events = []
      for await (const e of turn) events.push(e)
      return events.at(-1)
    }
    const text = (t: string) => ({ type: "text", text: t }) as const
    const settle = () => new Promise(r => setTimeout(r, 20))

    it("holds a prompt to the older one, which would start a process with the old env", async () => {
      const { older, starting, go } = await overlap()
      const turn = run(older.send(text("hi")))
      await settle()
      expect(prompts).toEqual([])
      go()
      await starting
      expect(await turn).toMatchObject({ kind: "turn-end", reason: "completed" })
      expect(prompts).toEqual([expect.stringMatching(new RegExp(`^${older.sessionId}:.*"hi"`))])
    })

    it("runs the held prompt when the new start fails", async () => {
      const { older, starting, go } = await overlap()
      const turn = run(older.send(text("hi")))
      failSpawn = true
      go()
      await expect(starting).rejects.toThrow()
      expect(await turn).toMatchObject({ reason: "completed" })
      expect(prompts).toHaveLength(1)
    })

    it.each(["cancel", "close"] as const)("drops a held prompt on %s", async verb => {
      const { older, starting, go } = await overlap()
      const turn = run(older.send(text("hi")))
      await settle()
      await older[verb]()
      go()
      await starting
      expect(await turn).toMatchObject({ kind: "turn-end", reason: "cancelled" })
      expect(prompts).toEqual([])
    })
  })

  it("releases the home of a print-protocol session on close", async () => {
    const { acp: _acp, ...def } = codexLike()
    const runtime = createAgentCliRuntime(
      defineHarness({
        ...def,
        protocol: "print",
        stateHome: {
          env: "X_HOME",
          defaultDir: ".x",
          isolate: "always",
          release: async dir => {
            released.push(dir)
          },
        },
      }),
    )
    const configDir = join(base, "cfg", "s1")
    const session = await runtime.start({ cwd: base, configDir })
    // A print session learns its id on the first turn: a copy would keep "".
    expect(Object.getOwnPropertyDescriptor(session, "sessionId")?.get).toBeTypeOf("function")
    released.length = 0
    await session.close()
    expect(released).toEqual([configDir])
  })

  it.runIf(backendAvailable)("releases the home of a confined spawn too", async () => {
    const configDir = join(base, "cfg", "s1")
    const session = await runtimeWith({ isolate: "confined" }).start({
      cwd: base,
      configDir,
      fsZones: { readOnly: [], writable: [base] },
    })
    released.length = 0
    await session.close()
    expect(released).toEqual([configDir])
  })

  it("refuses to resume without the session's own directory", async () => {
    await expect(runtimeWith().start({ cwd: base, resumeSessionId: "old" })).rejects.toThrow(
      /cannot resume 'old' without the session's own directory/,
    )
    expect(spawnCalls).toEqual([])
  })

  it("removes a home the host did not give, on close", async () => {
    const session = await runtimeWith().start({ cwd: base })
    const dir = spawnCalls[0]!.env.X_HOME!
    expect(existsSync(dir)).toBe(true)
    await session.close()
    expect(released).toEqual([dir])
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(join(realHome, "auth.json"))).toBe(true)
  })

  it("releases the home when the spawn fails", async () => {
    failSpawn = true
    await expect(runtimeWith().start({ cwd: base })).rejects.toThrow()
    expect(released).toHaveLength(1)
    expect(existsSync(released[0]!)).toBe(false)
  })

  it("tells prepare which env names the spawn decided, not the ones it inherited", async () => {
    process.env.X_AMBIENT = "1"
    try {
      await runtimeWith().start({
        cwd: base,
        env: { X_CALLER: "1" },
        auth: {
          mode: "api-key",
          credential: "k",
          setEnv: "X_KEY",
          unsetEnv: ["X_OTHER_KEY"],
          explicit: true,
          enforce: "when-configured",
        },
      })
    } finally {
      delete process.env.X_AMBIENT
    }
    const { pinnedEnv, realHome: seen } = contexts[0]!
    expect(seen).toBe(realHome)
    for (const name of ["X_CALLER", "X_KEY", "X_OTHER_KEY"]) expect(pinnedEnv.has(name)).toBe(true)
    expect(pinnedEnv.has("X_AMBIENT")).toBe(false)
  })

  it("counts what the driver writes late: the system prompt file and the home itself", async () => {
    const runtime = createAgentCliRuntime(
      defineHarness({
        ...codexLike(),
        systemPrompt: { via: "env-file", env: "X_PROMPT_FILE" },
        stateHome: {
          env: "X_HOME",
          defaultDir: ".x",
          isolate: "always",
          prepare: async ctx => {
            contexts.push(ctx)
          },
        },
      }),
    )
    await runtime.start({ cwd: base, configDir: join(base, "cfg", "s1"), appendSystemPrompt: "be brief" })
    const { env, pinnedEnv } = contexts[0]!
    expect(readFileSync(env.X_PROMPT_FILE!, "utf8")).toContain("be brief")
    expect(pinnedEnv.has("X_PROMPT_FILE")).toBe(true)
    expect(pinnedEnv.has("X_HOME")).toBe(true)
  })

  it("keeps a real directory the session made where a shared one was missing", async () => {
    const configDir = join(base, "cfg", "s1")
    mkdirSync(join(configDir, "skills"), { recursive: true })
    writeFileSync(join(configDir, "skills", "own.md"), "x")
    await runtimeWith().start({ cwd: base, configDir })
    expect(readFileSync(join(configDir, "skills", "own.md"), "utf8")).toBe("x")
  })
})

describe("stateHome schema", () => {
  const parse = (stateHome: unknown) =>
    agentCliFrontmatterSchema.safeParse({ ...codexLike(), stateHome }).success

  it("accepts the codex declaration", () => {
    expect(parse({ env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"] })).toBe(true)
    expect(
      parse({ env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"], seed: { "config.toml": "project_root_markers = []\n" } }),
    ).toBe(true)
  })

  it("accepts the isolation fields and rejects an unknown isolate value", () => {
    const home = { env: "X_HOME", defaultDir: ".x", shareReadOnly: ["tools"], disposable: ["cache"] }
    const hooks = { prepare: async () => {}, release: async () => {} }
    expect(parse({ ...home, isolate: "always", ...hooks })).toBe(true)
    expect(parse({ ...home, isolate: "never" })).toBe(false)
    expect(parse({ ...home, shareReadOnly: ["../x"] })).toBe(false)
    expect(parse({ ...home, prepare: "x" })).toBe(false)
  })

  it("rejects a home outside $HOME and nested share paths", () => {
    expect(parse({ env: "CODEX_HOME", defaultDir: "../etc" })).toBe(false)
    expect(parse({ env: "CODEX_HOME", defaultDir: "/etc" })).toBe(false)
    expect(parse({ env: "CODEX_HOME", defaultDir: ".codex", share: ["../x"] })).toBe(false)
    expect(parse({ env: "CODEX_HOME", defaultDir: ".codex", seed: { "a/config.toml": "" } })).toBe(false)
    expect(parse({ env: "CODEX_HOME", defaultDir: ".codex", seed: { "..": "" } })).toBe(false)
  })
})
