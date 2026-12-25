/**
 * An app's OpenCode session, from the daemon's own spawn down to the child
 * process: the auth is resolved for real, never written by hand. The host
 * resolves an "external" auth for OpenCode even when nobody chose an account,
 * and that must not read as "the user chose OpenCode's own login".
 *
 * The adapter and the driver are the real ones. Only the child process is
 * faked, and the OS sandbox on a machine that has none.
 */
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MARKER = "stand-in-opencode"
const spawns: Array<Record<string, string>> = []

/** Enough of an ACP server for the handshake. */
function fakeAcpChild(): ChildProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), killed: false, kill: vi.fn() })
  let buf = ""
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString()
    const lines = buf.split("\n")
    buf = lines.pop()!
    for (const line of lines.filter(l => l.trim())) {
      const { id, method } = JSON.parse(line) as { id?: number; method?: string }
      if (id === undefined || !method) continue
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } : { sessionId: "s1", configOptions: [] }
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    }
  })
  queueMicrotask(() => child.emit("spawn"))
  return child as unknown as ChildProcess
}

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], opts: { env: Record<string, string> }) => {
      if (![bin, ...args].some(a => a.includes(MARKER))) return actual.spawn(bin, args, opts)
      spawns.push(opts.env)
      return fakeAcpChild()
    }),
  }
})
vi.mock("@agentproto/command-sandbox", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/command-sandbox")>()
  return { ...actual, resolveCommandSandbox: () => actual.resolveCommandSandbox() ?? { id: "bwrap", wrap: (argv: string[]) => argv } }
})

const { createAgentCliRuntime } = await import("@agentproto/harness")
const { opencode } = await import("../../../../adapters/opencode/src/index.js")
const { buildAppBoundary } = await import("../apps/boundary.js")
const { createSessionsRegistry } = await import("../sessions/sessions.js")
const { spawnAgentSession } = await import("../spawn/session-spawn.js")

let root: string
let app: string
const put = (file: string, content: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

beforeEach(() => {
  spawns.length = 0
  root = realpathSync(mkdtempSync(join(tmpdir(), "app-opencode-")))
  app = join(root, "app")
  mkdirSync(app)
  // The pinned package as `npm i -g` leaves it, under a path the fake recognises.
  const [, name, version] = /^(@?[^@]+)@(.+)$/.exec(opencode.bin_args![1]!)!
  const prefix = join(root, MARKER)
  const pkg = join(prefix, "lib/node_modules", name!)
  put(join(pkg, "package.json"), JSON.stringify({ name, version, bin: { opencode: "cli.js" } }))
  put(join(pkg, "cli.js"), "")
  mkdirSync(join(prefix, "bin"))
  symlinkSync(join(pkg, "cli.js"), join(prefix, "bin/opencode"))
  vi.stubEnv("PATH", [join(prefix, "bin"), process.env.PATH].join(delimiter))
  for (const key of new Set(Object.values(opencode.models?.env ?? {}))) vi.stubEnv(key, undefined)
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) vi.stubEnv(key, undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/** Starts the session as the daemon does for an app: the adapter is described as `agentproto serve` describes it. */
const start = (input: { model?: string; defaults?: Record<string, unknown> } = {}) => {
  const runtime = createAgentCliRuntime(opencode)
  return spawnAgentSession(
    {
      registry: createSessionsRegistry({ persist: false }),
      resolveAgentAdapter: async () => ({
        startSession: ({ model, ...rest }: { model?: string }) =>
          runtime.start({ ...rest, ...(model ? { config: { options: { model } } } : {}) } as never),
        commandPreview: "opencode",
        supportsFsZones: true,
        defaultModel: opencode.models?.default,
        routeSelection: opencode.routeSelection,
        authDescriptor: {
          authSubscription: opencode.authSubscription,
          modelDerivedApiKey: opencode.modelDerivedApiKey,
          modelProviders: Object.fromEntries((opencode.models?.allowed ?? []).flatMap(m => (typeof m === "string" ? [] : [[m.id, m.provider]]))),
        },
      }),
      loadDefaultsConfig: async () => input.defaults,
    } as never,
    {
      adapter: "opencode", cwd: app, ...(input.model ? { model: input.model } : {}),
      appBoundary: buildAppBoundary({ app: { appId: "@acme/app", dir: app, dataDir: join(root, "data") } }),
    } as never,
  )
}

describe.skipIf(process.platform === "win32")("an app's OpenCode session, started by the daemon", () => {
  it("starts with the provider's key in the daemon's environment, account or not", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key")
    for (const model of ["anthropic/claude-sonnet-5", undefined]) {
      expect(await start({ ...(model ? { model } : {}) })).toMatchObject({ ok: true })
    }
    expect(spawns.map(env => env.ANTHROPIC_API_KEY)).toEqual(["not-a-key", "not-a-key"])
  })

  it("starts on a free model, with no key at all", async () => {
    expect(await start({ model: "opencode/small-free" })).toMatchObject({ ok: true })
  })

  it("starts on a provider the app declares in its own opencode.json", async () => {
    put(join(app, "opencode.json"), `{"model":"local/m","provider":{"local":{}}}`)
    for (const model of ["local/m", undefined]) expect(await start({ ...(model ? { model } : {}) })).toMatchObject({ ok: true })
  })

  it("is refused when the user chose OpenCode's own login, even beside a key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key")
    put(join(process.env.HOME!, ".local/share/opencode/auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: 9_999_999_999_999 } }))
    const result = await start({ model: "anthropic/claude-sonnet-5", defaults: { harnesses: { opencode: { auth: { mode: "subscription" } } } } })
    expect(result).toMatchObject({ ok: false })
    expect(JSON.stringify(result)).toContain("auth.mode api-key")
    expect(spawns).toEqual([])
  })

  it("is refused with the command to run when there is nothing to run on", async () => {
    for (const model of ["anthropic/claude-sonnet-5", undefined]) {
      const result = await start({ ...(model ? { model } : {}) })
      expect(result).toMatchObject({ ok: false })
      expect(JSON.stringify(result)).toContain("agentproto auth provider set anthropic <api-key> --harness opencode")
    }
    expect(spawns).toEqual([])
  })
})
