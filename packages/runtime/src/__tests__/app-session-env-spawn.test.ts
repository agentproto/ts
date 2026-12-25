/**
 * The daemon's variables an app's agent receives, from the daemon's own spawn
 * down to the child process, with the real adapters. The machine has no OS sandbox: the zones cannot be
 * enforced there, and the variables are closed all the same.
 */
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const spawns: Array<Record<string, string>> = []

/** Enough of an ACP server for the handshake and a turn. */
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
      const { id, method, params } = JSON.parse(line) as { id?: number; method?: string; params?: { prompt?: Array<{ text?: string }> } }
      if (id === undefined || !method) continue
      const model = method === "session/prompt" ? /^\/model (\S+)/.exec(params?.prompt?.[0]?.text ?? "")?.[1] : undefined
      if (model) {
        const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Model switched to: ${model}` } }
        stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } }) + "\n")
      }
      const result =
        method === "initialize" ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        : method === "session/prompt" ? { stopReason: "end_turn" }
        : { sessionId: "s1", configOptions: [] }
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
    spawn: vi.fn((bin: string, args: string[], opts: { env?: Record<string, string> }) => {
      if (opts?.env?.AGENTPROTO_SESSION_ID === undefined) return actual.spawn(bin, args, opts as never)
      spawns.push(opts.env)
      return fakeAcpChild()
    }),
  }
})
vi.mock("@agentproto/command-sandbox", async importOriginal => ({
  ...(await importOriginal<typeof import("@agentproto/command-sandbox")>()),
  resolveCommandSandbox: () => null,
}))

const { createAgentCliRuntime } = await import("@agentproto/harness")
const { hermes } = await import("../../../../adapters/hermes/src/index.js")
/** The Hermes adapter and its menu, under a name of its own: the daemon starts no app session on Hermes itself. */
const manyProviders: typeof hermes = { ...hermes, id: "many-providers" }
const { pi } = await import("../../../../adapters/pi/src/index.js")
const { appSessionEnv } = await import("../../../harness/src/app-session-env.js")
const { buildAppBoundary } = await import("../apps/boundary.js")
const { createSessionsRegistry } = await import("../sessions/sessions.js")
const { spawnAgentSession } = await import("../spawn/session-spawn.js")

const KEYS = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MOONSHOT_API_KEY", "HF_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"]
let root: string
let app: string
beforeEach(() => {
  spawns.length = 0
  root = realpathSync(mkdtempSync(join(tmpdir(), "app-session-env-")))
  app = join(root, "app")
  mkdirSync(app)
  for (const name of KEYS) vi.stubEnv(name, "not-a-key")
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/** The names of `KEYS` the child received. */
async function received(definition: typeof hermes, model: string | undefined, forApp = true): Promise<string[]> {
  const runtime = createAgentCliRuntime(definition)
  const result = await spawnAgentSession(
    {
      registry: createSessionsRegistry({ persist: false }),
      resolveAgentAdapter: async () => ({
        startSession: ({ model, ...rest }: { model?: string }) =>
          runtime.start({ ...rest, ...(model ? { config: { options: { model } } } : {}) } as never),
        commandPreview: definition.id,
        supportsFsZones: true,
        defaultModel: definition.models?.default,
        provider: definition.provider,
        routeSelection: definition.routeSelection,
        authDescriptor: {
          authSubscription: definition.authSubscription,
          modelDerivedApiKey: definition.modelDerivedApiKey,
          modelProviders: Object.fromEntries((definition.models?.allowed ?? []).flatMap(m => (typeof m === "string" ? [] : [[m.id, m.provider]]))),
        },
      }),
      loadDefaultsConfig: async () => undefined,
    } as never,
    {
      adapter: definition.id, cwd: app, ...(model ? { model } : {}),
      ...(forApp ? { appBoundary: buildAppBoundary({ app: { appId: "@acme/app", dir: app, dataDir: join(root, "data") } }) } : {}),
    } as never,
  )
  expect(result, JSON.stringify(result).slice(0, 500)).toMatchObject({ ok: true })
  expect(spawns).toHaveLength(1)
  return KEYS.filter(name => spawns[0]![name] !== undefined)
}

const listed = (definition: typeof hermes, provider: string, id: RegExp): string => {
  const entry = (definition.models?.allowed ?? []).find(m => typeof m !== "string" && m.provider === provider && id.test(m.id))
  if (entry === undefined || typeof entry === "string") throw new Error(`no ${provider} model in ${definition.id}'s menu`)
  return entry.id
}

describe("an app's agent on a machine with no OS sandbox", () => {
  it("receives the key of its model's provider and no other variable of the daemon, whoever made the model", async () => {
    expect(await received(manyProviders, listed(hermes, "openrouter", /^z-ai\//))).toEqual(["OPENROUTER_API_KEY"])
  })

  it("receives the key of the route the launch names, when two serve the same model", async () => {
    const menu = (hermes.models?.allowed ?? []).flatMap(m => (typeof m === "string" ? [] : [m.id]))
    const direct = menu.find(id => menu.includes(`${id}@openrouter`))!
    expect(await received(manyProviders, `${direct}@openrouter`)).toEqual(["OPENROUTER_API_KEY"])
    spawns.length = 0
    expect(await received(manyProviders, direct)).toEqual(["OPENAI_API_KEY"])
  })

  it("receives that key for the default model", async () => {
    expect(await received(manyProviders, undefined)).toEqual(["OPENROUTER_API_KEY"])
  })

  it("receives the key of a provider the CLI spells in another way", () => {
    // Pi's driver is loaded by package name, which is not a dependency here.
    const kept = (model: string) => Object.keys(appSessionEnv(pi, { env: { MOONSHOT_API_KEY: "k", ANTHROPIC_API_KEY: "k" }, model, accountChosen: false }))
    expect(kept(listed(pi, "moonshot", /^moonshotai\//))).toEqual(["MOONSHOT_API_KEY"])
    expect(kept(listed(pi, "anthropic", /./))).toEqual(["ANTHROPIC_API_KEY"])
  })

  it("runs git without the user's global settings, which a session of the user keeps", async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/acme/gitconfig")
    await received(manyProviders, undefined)
    expect(spawns[0]!.GIT_CONFIG_GLOBAL).toBe(devNull)
    spawns.length = 0
    await received(manyProviders, undefined, false)
    expect(spawns[0]!.GIT_CONFIG_GLOBAL).toBe("/acme/gitconfig")
  })

  it("while a session of the user keeps them all", async () => {
    expect(await received(manyProviders, undefined, false)).toEqual(KEYS)
  })
})
