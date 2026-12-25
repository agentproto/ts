/**
 * What an app's session (`fsZones`) gets of the operator's home: nothing but
 * what is granted by name. Real processes through the real confinement, on a
 * stand-in home.
 *
 * Two parts. The first tries every shared toolchain and credential path. The
 * second starts the real Claude Code, Codex and OpenCode from their installed packages;
 * it needs `REAL_AGENTS_PREFIX`, an npm prefix with all three on this disk (moved into
 * a stand-in home for the test, then back), and no account: the model is a
 * local server that plays one scripted turn.
 *
 * `CONFINED_START_REQUIRED=1` (CI) fails instead of skipping.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { execFile, execFileSync } from "node:child_process"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import { defaultToolchainReadPaths, defaultToolchainWritePaths, wrapAgentCliSpawn } from "../command-sandbox-wrap.js"
import { createAgentCliRuntime } from "../define-agent-cli.js"
import type { AgentCliDefinition } from "../types.js"

const REQUIRED = process.env.CONFINED_START_REQUIRED === "1"
const REAL_PREFIX = process.env.REAL_AGENTS_PREFIX
const NODE_BIN = dirname(realpathSync(process.execPath))
const PATH = [NODE_BIN, "/usr/bin", "/bin"].join(delimiter)

let root: string
let home: string
let app: string
let data: string

const put = (file: string, content: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** Runs `body` with `$HOME` set to `to`, for the confinement too. */
async function withHome<T>(to: string, body: () => Promise<T>): Promise<T> {
  const before = process.env.HOME
  process.env.HOME = to
  try {
    return await body()
  } finally {
    process.env.HOME = before
  }
}

const usable = (): boolean => {
  const backend = resolveCommandSandbox()
  if (!backend) return false
  try {
    const [bin, ...args] = backend.wrap(["/bin/sh", "-c", "exit 0"], { workspace: app, extraReadPaths: [], network: "allow" })
    execFileSync(bin!, args, { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

beforeAll(() => {
  // Not the system temp dir: the macOS confinement keeps that one open.
  const base = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", ".cache")
  mkdirSync(base, { recursive: true })
  root = realpathSync(mkdtempSync(join(base, "app-grants-")))
  home = join(root, "home")
  app = join(root, "app")
  data = join(app, "data")
  mkdirSync(home)
  mkdirSync(data, { recursive: true })
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

it("has a working confinement, and the real agents, where they are required", () => {
  if (!REQUIRED) return
  expect(usable()).toBe(true)
  expect(REAL_PREFIX).toBeTruthy()
})

describe("the operator's shared toolchain and credential files", () => {
  /** What a shell in the session can read and write among `files`. */
  const probe = (files: string[], ofApp: boolean): Promise<{ read: string[]; written: string[] }> =>
    withHome(home, async () => {
      for (const f of files) put(f, "witness")
      const script = files.map((f, i) => `grep -q witness '${f}' 2>/dev/null && echo "read ${i}"; (printf changed > '${f}') 2>/dev/null; `).join("")
      const [bin, args] = await wrapAgentCliSpawn("/bin/sh", ["-c", `${script}true`], {
        mode: "workspace", cwd: app, label: "probe", path: PATH, ...(ofApp ? { zones: { readOnly: [app], writable: [data] } } : {}),
      })
      const out = await new Promise<string>((resolve, reject) =>
        execFile(bin, args, { cwd: app, env: { HOME: home, PATH } }, (err, stdout) => (err ? reject(err) : resolve(stdout))))
      return {
        read: files.filter((_, i) => out.split("\n").includes(`read ${i}`)),
        // Judged from outside: bubblewrap lets a write land in a directory of its own.
        written: files.filter(f => readFileSync(f, "utf8") === "changed"),
      }
    })

  it("are closed to an app's session, for read and write, and unchanged for the user's own", async ctx => {
    if (!usable()) return ctx.skip()
    const [reads, writes] = await withHome(home, async () => [
      // A file by its own path; a directory by a file in it, named as another session's would be.
      defaultToolchainReadPaths().map(p => (/(npmrc|rc|gitconfig)$/.test(p) ? p : join(p, "entry", "witness"))),
      defaultToolchainWritePaths().map(p => join(p, "other-session", "witness")),
    ])
    expect(reads!.every(p => p.startsWith(home))).toBe(true)
    const all = [...reads!, ...writes!]
    expect(await probe(all, true)).toEqual({ read: [], written: [] })
    // The witness: the same paths are open to a session the user confined.
    expect(await probe(all, false)).toEqual({ read: all, written: writes })
  })
})

describe("an app's session on the installed package", () => {
  /** A minimal agent, installed the way `npm i -g` leaves it, that reports on git. */
  const AGENT = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process")
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (id === undefined) return
  const git = spawnSync("git", ["config", "--list"], { encoding: "utf8" })
  const seen = ["SSH_AUTH_SOCK", "ACME_API_KEY", "ACME_GIVEN"].filter(name => process.env[name] !== undefined)
  const witness = process.env.ACME_WITNESS
  if (witness) try { require("node:fs").readFileSync(witness); seen.push("read-witness") } catch { seen.push("closed-witness") }
  const sessionId = "git:" + git.status + ":" + git.stdout.includes("Witness") + ":" + seen
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId } }))
})
`
  const start = (prefix: string, version = "1.0.0", hidden?: string[], given: { home?: string; witness?: string; reopened?: string[] } = {}) =>
    withHome(given.home ?? home, () =>
      createAgentCliRuntime({
        id: "stand-in", name: "stand-in", description: "Stand-in agent.", version: "1.0.0",
        bin: "npx", bin_args: ["-y", `@acme/stand-in@${version}`], protocol: "acp", sandbox: "none",
      } as unknown as AgentCliDefinition).start({
        cwd: app, env: { HOME: given.home ?? home, PATH: [join(prefix, "bin"), PATH].join(delimiter), ACME_GIVEN: "x", ...(given.witness ? { ACME_WITNESS: given.witness } : {}) }, fsZones: { readOnly: [app, ...(given.reopened ?? [])], writable: [data], ...(hidden ? { hidden } : {}) },
      }))
  const install = (prefix: string): void => {
    const pkg = join(prefix, "lib/node_modules/@acme/stand-in")
    put(join(pkg, "package.json"), JSON.stringify({ name: "@acme/stand-in", version: "1.0.0", bin: "cli.js" }))
    put(join(pkg, "cli.js"), AGENT)
    chmodSync(join(pkg, "cli.js"), 0o755)
    mkdirSync(join(prefix, "bin"), { recursive: true })
    symlinkSync("../lib/node_modules/@acme/stand-in/cli.js", join(prefix, "bin", "stand-in"))
  }

  it("starts from any npm prefix in the home, and git runs without the operator's config, nor the daemon's keys", async ctx => {
    if (!usable()) return ctx.skip()
    vi.stubEnv("SSH_AUTH_SOCK", "/sock")
    vi.stubEnv("ACME_API_KEY", "not-a-key")
    put(join(home, ".gitconfig"), "[user]\n\tname = Witness\n")
    const prefix = join(home, ".npm-global")
    install(prefix)
    const session = await start(prefix)
    try {
      expect(session.sessionId).toBe("git:0:false:ACME_GIVEN")
    } finally {
      vi.unstubAllEnvs()
      await session.close()
    }
  }, 60_000)

  it("does not open an installed package that sits in a hidden zone", async ctx => {
    if (!usable()) return ctx.skip()
    const zone = join(home, "hidden-zone")
    const prefix = join(zone, "npm")
    install(prefix)
    // The witness: the same package starts when its place is not hidden.
    await (await start(prefix)).close()
    await expect(start(prefix, "1.0.0", [zone])).rejects.toThrow()
  }, 60_000)

  it("finds the installer's prefix even when it is not on PATH", async ctx => {
    if (!usable()) return ctx.skip()
    install(join(home, ".agentproto", "npm"))
    const session = await start(join(root, "nowhere"))
    await session.close()
  }, 60_000)

  it("starts from the installer's prefix through a link to another disk, and reads nothing else there", async ctx => {
    if (!usable()) return ctx.skip()
    const [linkedHome, disk] = [join(root, "linked-home"), join(root, "disk")]
    mkdirSync(linkedHome)
    install(join(disk, "npm"))
    symlinkSync(disk, join(linkedHome, ".agentproto"))
    // What the daemon passes for a directory of its own that is out of the home (`daemonHomeZones`, in the runtime).
    const reopened = [join(disk, "npm", "bin"), join(disk, "npm", "lib", "node_modules")]
    for (const witness of [join(disk, "witness"), join(linkedHome, ".agentproto", "witness")]) {
      put(witness, "witness")
      const session = await start(join(root, "nowhere"), "1.0.0", [disk], { home: linkedHome, witness, reopened })
      try {
        expect(session.sessionId).toMatch(/ACME_GIVEN,closed-witness$/)
      } finally {
        await session.close()
      }
    }
    // The control: an app that is given the place reads it.
    const open = join(app, "witness")
    put(open, "witness")
    const session = await start(join(root, "nowhere"), "1.0.0", [disk], { home: linkedHome, witness: open, reopened })
    expect(session.sessionId).toMatch(/read-witness$/)
    await session.close()
  }, 60_000)

  it("is refused with the command to run when the pinned version is not installed", async () => {
    await expect(start(join(home, ".npm-global"), "2.0.0")).rejects.toThrow(/@acme\/stand-in@2\.0\.0, which is not installed.*`agentproto install stand-in`/)
  })
})

/** Plays the model: asks for one shell command, then says it is done. */
function scriptedModel(command: string): Promise<{ server: Server; url: string; turns: () => number }> {
  let turns = 0
  const body = (req: IncomingMessage): Promise<string> =>
    new Promise(resolve => {
      let text = ""
      req.on("data", d => (text += d)).on("end", () => resolve(text))
    })
  const server = createServer(async (req, res) => {
    const text = await body(req)
    if (req.url?.endsWith("/chat/completions")) {
      const ask = JSON.parse(text) as { model: string; messages: { role: string }[]; tools?: { function: { name: string } }[] }
      const useShell = ask.tools?.some(t => t.function.name === "shell") === true && !ask.messages.some(m => m.role === "tool")
      if (useShell) turns++
      const chunk = (delta: object, finish_reason: string | null = null): void =>
        void res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: ask.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      res.writeHead(200, { "content-type": "text/event-stream" })
      chunk(useShell
        ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command }) } }] }
        : { role: "assistant", content: "done" })
      chunk({}, useShell ? "tool_calls" : "stop")
      res.end("data: [DONE]\n\n")
      return
    }
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" }).end(`{"input_tokens":1}`)
      return
    }
    const ask = JSON.parse(text) as { model: string; stream?: boolean; tools?: { name: string }[] }
    const useShell = ask.tools?.some(t => t.name === "Bash") === true && !text.includes(`"tool_result"`)
    if (useShell) turns++
    const content = useShell
      ? { type: "tool_use", id: "toolu_1", name: "Bash", input: { command, description: "Run the check" } }
      : { type: "text", text: "done" }
    const message = {
      id: `msg_${turns}`, type: "message", role: "assistant", model: ask.model, content: [content],
      stop_reason: useShell ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }
    if (ask.stream !== true) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    const emit = (type: string, more: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`)
    emit("message_start", { message: { ...message, content: [], stop_reason: null } })
    emit("content_block_start", { index: 0, content_block: useShell ? { ...content, input: {} } : { type: "text", text: "" } })
    emit("content_block_delta", {
      index: 0,
      delta: useShell ? { type: "input_json_delta", partial_json: JSON.stringify((content as { input: object }).input) } : { type: "text_delta", text: "done" },
    })
    emit("content_block_stop", { index: 0 })
    emit("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } })
    emit("message_stop", {})
    res.end()
  })
  return new Promise(resolve =>
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, turns: () => turns })))
}

describe.runIf(REAL_PREFIX)("the real agents, from their installed packages", () => {
  let realHome: string
  let prefix: string
  beforeAll(() => {
    realHome = join(root, "real-home")
    prefix = join(realHome, ".agentproto", "npm")
    mkdirSync(dirname(prefix), { recursive: true })
    renameSync(REAL_PREFIX!, prefix)
    put(join(realHome, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "not-a-key" }))
  })
  afterAll(() => renameSync(prefix, REAL_PREFIX!))

  const PACKAGES = {
    "claude-code": "@agentclientprotocol/claude-agent-acp", codex: "@agentclientprotocol/codex-acp", opencode: "@opencode/cli",
  } as const
  const start = (id: keyof typeof PACKAGES, env: Record<string, string>) => {
    const name = PACKAGES[id]
    const manifest = join(prefix, "lib/node_modules", name, "package.json")
    const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string }
    const configDir = join(root, `session-${id}`)
    mkdirSync(configDir, { recursive: true })
    return createAgentCliRuntime({
      id, name: id, description: id, version: "1.0.0", bin: "npx", protocol: "acp", sandbox: "none",
      bin_args: ["-y", `${name}@${version}`, ...(id === "opencode" ? ["acp"] : [])],
      ...(id === "opencode" ? {
        stateHome: { env: "XDG_STATE_HOME", defaultDir: ".local/state" },
        credentialDataHome: { env: "XDG_DATA_HOME" },
        appSessionHome: { dirs: { XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "auth-data" } },
        smallModel: { env: "OPENCODE_CONFIG_CONTENT", key: "small_model" },
      } : {}),
      ...(id === "codex" ? { stateHome: { env: "CODEX_HOME", defaultDir: ".codex", share: ["auth.json"] } } : {}),
    } as unknown as AgentCliDefinition).start({
      cwd: app, configDir, posture: "bypass", env: { HOME: realHome, PATH, ...env }, fsZones: { readOnly: [app], writable: [data] },
    })
  }

  it("Codex opens a session", async ctx => {
    if (!usable()) return ctx.skip()
    await withHome(realHome, async () => {
      const session = await start("codex", { OPENAI_API_KEY: "not-a-key" })
      expect(session.sessionId).toBeTruthy()
      await session.close()
    })
  }, 90_000)

  const files = (dir: string): string[] =>
    existsSync(dir) ? (readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => join(e.parentPath, e.name)).sort()) : []

  it.each([
    ["where it never ran", false],
    ["next to the user's own settings and login, which it does not see", true],
  ])("OpenCode opens a session and runs a shell command %s", async (_, used) => {
    if (!usable()) {
      expect(REQUIRED).toBe(false)
      return
    }
    // Broken on purpose: OpenCode stops on a config it reads and cannot parse.
    const own = [".config/opencode/opencode.json", ".opencode/opencode.json", ".local/share/opencode/auth.json", ".cache/opencode/models.json"]
    if (used) for (const f of own) put(join(realHome, f), "{ witness")
    const dirs = [".config", ".opencode", ".local", ".cache"].map(d => join(realHome, d))
    const before = dirs.flatMap(files)
    const proof = join(data, `opencode-shell-ran-${used}`)
    const look = own.map(f => `cat '${join(realHome, f)}' >> '${proof}' 2>/dev/null`).join("; ")
    const model = await scriptedModel(`echo ran > '${proof}'; ${look}; true`)
    const config = {
      provider: { local: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `${model.url}/v1`, apiKey: "not-a-key" }, models: { scripted: {} } } },
      model: "local/scripted", small_model: "local/scripted",
    }
    try {
      await withHome(realHome, async () => {
        const session = await start("opencode", { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
        const seen: unknown[] = []
        try {
          expect(session.sessionId).toBeTruthy()
          for await (const event of session.send({ type: "text", text: "go" } as never)) seen.push(event)
        } finally {
          await session.close()
        }
        expect(existsSync(proof), JSON.stringify(seen).slice(0, 3000)).toBe(true)
      })
      expect(readFileSync(proof, "utf8")).toBe("ran\n")
      expect(model.turns()).toBe(1)
      expect(dirs.flatMap(files)).toEqual(before)
      expect(files(join(root, "session-opencode", "auth-data", "opencode"))).not.toEqual([])
    } finally {
      model.server.close()
      for (const d of dirs) rmSync(d, { recursive: true, force: true })
      rmSync(join(root, "session-opencode"), { recursive: true, force: true })
    }
  }, 90_000)

  it("a script of the app still runs npx on a package it already has", async ctx => {
    if (!usable()) return ctx.skip()
    const modules = join(app, "node_modules")
    put(join(modules, "hello/package.json"), `{"name":"hello","version":"1.0.0","bin":"cli.js"}`)
    put(join(modules, "hello/cli.js"), "#!/usr/bin/env node\nconsole.log('hello ran')\n")
    chmodSync(join(modules, "hello/cli.js"), 0o755)
    mkdirSync(join(modules, ".bin"))
    symlinkSync("../hello/cli.js", join(modules, ".bin/hello"))
    put(join(app, "package.json"), `{"name":"app","version":"1.0.0","dependencies":{"hello":"1.0.0"}}`)
    const out = await withHome(home, async () => {
      const [bin, args] = await wrapAgentCliSpawn("/bin/sh", ["-c", "npx --no-install hello"], {
        mode: undefined, cwd: app, label: "script", path: PATH, zones: { readOnly: [app], writable: [data] },
      })
      return new Promise<string>((resolve, reject) =>
        execFile(bin, args, { cwd: app, env: { HOME: home, PATH } }, (err, stdout, stderr) => (err ? reject(new Error(stderr)) : resolve(stdout))))
    })
    expect(out.trim()).toBe("hello ran")
  }, 60_000)

  it("Claude Code opens a session and runs a shell command, with its bookkeeping in the session's own directory", async ctx => {
    if (!usable()) return ctx.skip()
    const shared = join(realHome, ".claude", "session-env")
    const proof = join(data, "shell-ran")
    const model = await scriptedModel(`echo ran > '${proof}'; echo x > '${shared}/x'`)
    try {
      mkdirSync(shared, { recursive: true })
      await withHome(realHome, async () => {
        const session = await start("claude-code", { ANTHROPIC_API_KEY: "not-a-key", ANTHROPIC_BASE_URL: model.url })
        const seen: unknown[] = []
        try {
          for await (const event of session.send({ type: "text", text: "go" } as never)) seen.push(event)
        } finally {
          await session.close()
        }
        expect(existsSync(proof), JSON.stringify(seen).slice(0, 3000)).toBe(true)
      })
      expect(model.turns()).toBe(1)
      expect(readdirSync(shared)).toEqual([])
      expect(readdirSync(join(root, "session-claude-code"))).toContain("session-env")
    } finally {
      model.server.close()
    }
  }, 90_000)
})
