/** The directories a CLI owns in an app's session, and the refusal of one that has no key. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { assertAppSessionCredential, insideRoots, prepareAppSessionHome } from "../app-session-home.js"
import { createAgentCliRuntime } from "../define-agent-cli.js"
import { readOpencodeConfigs } from "../opencode-permission.js"
import { SESSION_CACHE_MANIFEST } from "../session-cache-manifest.js"
import { resolveSmallModelEnv } from "../small-model.js"
import { agentCliFrontmatterSchema } from "../schema.js"
import type { AgentCliDefinition, ResolvedAuthSpec } from "../types.js"

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "app-session-home-")))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const put = (file: string, content: string): string => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

const userConfig = { globalFiles: ["opencode/opencode.json"], projectFiles: ["opencode.json"], dirFiles: [".opencode/opencode.json"], projectDisableEnv: "NO_PROJECT_CONFIG" }
const definition = {
  id: "opencode", name: "opencode", description: "Stand-in.", version: "1.0.0", bin: "npx", bin_args: ["-y", "@acme/not-installed@1.0.0"],
  protocol: "acp", sandbox: "none", options: [{ id: "model", type: "string", description: "Model." }],
  models: { default: "anthropic/some-model", env: { anthropic: "ANTHROPIC_API_KEY", opencode: "OPENCODE_API_KEY" } },
  smallModel: { env: "INLINE", key: "small_model", userConfig },
  credentialDataHome: { env: "XDG_DATA_HOME" },
  appSessionHome: { dirs: { XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "auth-data" }, unset: ["INLINE"], disposable: ["cache"] },
} as unknown as AgentCliDefinition

describe("the session's own directories", () => {
  it("are created in the session's directory, closed to other users, and the cache may be reclaimed", () => {
    const home = prepareAppSessionHome({ dirs: { A: "config", B: "auth-data" }, disposable: ["cache"] }, join(root, "session"))
    expect(home).toEqual({ dir: join(root, "session"), temporary: false, env: { A: join(root, "session/config"), B: join(root, "session/auth-data") } })
    if (process.platform !== "win32") expect(statSync(home.env.A!).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(root, "session", SESSION_CACHE_MANIFEST), "utf8")).toContain("cache")
  })

  it("are removed when the session does not start", async () => {
    const tmp = join(root, "tmp")
    mkdirSync(tmp)
    // `TMPDIR` on POSIX, `TEMP` on Windows.
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmp)
    try {
      const missing = { ...definition, bin: join(root, "no-such-program"), bin_args: [] } as unknown as AgentCliDefinition
      const start = createAgentCliRuntime(missing).start({
        cwd: root, config: { options: { model: "local/m" } }, env: {}, fsZones: { readOnly: [root], writable: [] },
      } as never)
      await expect(start).rejects.toThrow()
      expect(readdirSync(tmp)).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.skipIf(process.platform === "win32")("are removed when the session ends, also for a CLI that runs once per turn", async () => {
    const tmp = join(root, "tmp")
    mkdirSync(tmp)
    vi.stubEnv("TMPDIR", tmp)
    try {
      const once = { ...definition, bin: process.execPath, bin_args: [], protocol: "print", print: {} } as unknown as AgentCliDefinition
      const session = await createAgentCliRuntime(once).start({
        cwd: root, config: { options: { model: "local/m" } }, env: {}, fsZones: { readOnly: [root], writable: [] },
      } as never)
      expect(readdirSync(tmp)).toHaveLength(1)
      await session.close()
      expect(readdirSync(tmp)).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("cannot be declared outside the session's directory, with either separator", () => {
    const parses = (dir: string) => agentCliFrontmatterSchema.shape.appSessionHome.safeParse({ dirs: { A: dir } }).success
    expect(parses("config/sub")).toBe(true)
    for (const dir of ["/etc", "../out", "a/../../out", "..\\out", "a\\..\\..\\out", "\\out", "C:\\out", "C:out"]) expect(parses(dir)).toBe(false)
  })

  it("without a session's directory, are temporary", () => {
    const home = prepareAppSessionHome({ dirs: { A: "config" } }, undefined)
    expect(home.temporary).toBe(true)
    rmSync(home.dir, { recursive: true })
  })
})

describe("the user's config files", () => {
  it("are not read for an app's session, even through a link, while the app's own are", () => {
    const app = join(root, "home", "app")
    put(join(app, ".opencode/opencode.json"), `{"share":"disabled"}`)
    put(join(root, "home/opencode.json"), `{"small_model":"x/y"}`)
    symlinkSync(join(root, "home/opencode.json"), join(app, "opencode.json"))
    const env = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home/.config") }
    put(join(root, "home/.config/opencode/opencode.json"), `{"small_model":"x/y"}`)
    put(join(root, "home/.config/opencode/agent/mine.md"), "mine")
    const mayRead = insideRoots([app])

    expect(readOpencodeConfigs(userConfig, app, env, mayRead).map(c => c.file)).toEqual([join(app, ".opencode/opencode.json")])
    expect(readOpencodeConfigs(userConfig, app, env).length).toBeGreaterThan(1)
    const small = { model: "local/m", env, cwd: app }
    expect(resolveSmallModelEnv(definition.smallModel, { ...small, mayRead })).toEqual({ INLINE: `{"small_model":"local/m"}` })
    expect(resolveSmallModelEnv(definition.smallModel, small)).toBeUndefined()
  })
})

describe("an app's session with no key of its own", () => {
  const check = (over: { auth?: Partial<ResolvedAuthSpec>; model?: string; env?: Record<string, string> } = {}) => () =>
    assertAppSessionCredential(definition, {
      auth: over.auth as ResolvedAuthSpec | undefined, model: over.model, env: over.env ?? {}, cwd: root, mayRead: insideRoots([root]),
    })
  const command = (provider: string) => new RegExp(`agentproto auth provider set ${provider} <api-key> --harness opencode`)

  it("is refused, with the command that adds a key", () => {
    expect(check()).toThrow(command("anthropic"))
    expect(check({ model: "opencode/big" })).toThrow(command("opencode"))
    // Another provider's key does not run this model.
    expect(check({ model: "opencode/big", env: { ANTHROPIC_API_KEY: "k" } })).toThrow(command("opencode"))
  })

  it("is refused when the account chosen is the CLI's own login, whatever the env holds", () => {
    for (const auth of [{ externalCredential: true, explicit: true }, { loginFile: true }]) {
      expect(check({ auth, model: "anthropic/m", env: { ANTHROPIC_API_KEY: "k" } })).toThrow(/auth\.mode api-key/)
    }
  })

  it("starts with an injected key, the provider's key, a free model or a provider of its own", () => {
    expect(check({ auth: { credential: "k" } })).not.toThrow()
    expect(check({ model: "anthropic/m", env: { ANTHROPIC_API_KEY: "k" } })).not.toThrow()
    expect(check({ env: { ANTHROPIC_API_KEY: "k" } })).not.toThrow()
    expect(check({ model: "opencode/small-free" })).not.toThrow()
    expect(check({ model: "local/m" })).not.toThrow()
    expect(check({ env: { INLINE: `{"provider":{}}` } })).not.toThrow()
    put(join(root, "opencode.json"), `{"provider":{}}`)
    expect(check()).not.toThrow()
    expect(check({ env: { NO_PROJECT_CONFIG: "1" } })).not.toThrow()
  })

  it("is refused for a model that names no provider when the CLI has none by default, unless one is declared", () => {
    const undecided = { ...definition, models: { ...definition.models!, default: undefined, allowed: ["big"] } } as unknown as AgentCliDefinition
    const start = (model: string, over: { auth?: Partial<ResolvedAuthSpec>; env?: Record<string, string> } = {}) => () =>
      assertAppSessionCredential(undecided, { auth: over.auth as ResolvedAuthSpec | undefined, model, env: over.env ?? {}, cwd: root, mayRead: insideRoots([root]) })
    expect(start("big")).toThrow(command("<provider>"))
    expect(start("local/big")).not.toThrow()
    expect(start("big", { auth: { credential: "k" } })).not.toThrow()
    expect(start("big", { env: { INLINE: `{"provider":{}}` } })).not.toThrow()
  })

  it("starts on the key or the app's provider when the host resolved an external login nobody chose", () => {
    const auth = { externalCredential: true, explicit: false, enforce: "when-configured" } as const
    expect(check({ auth, model: "anthropic/m", env: { ANTHROPIC_API_KEY: "k" } })).not.toThrow()
    expect(check({ auth })).toThrow(command("anthropic"))
    put(join(root, "opencode.json"), `{"provider":{}}`)
    expect(check({ auth })).not.toThrow()
  })

  it("is refused, not broken, by a config file that cannot be read", () => {
    mkdirSync(join(root, "opencode.json"))
    expect(check()).toThrow(command("anthropic"))
  })

  it("is refused before anything is prepared or started", async () => {
    const before = process.env.INLINE
    // The user's own inline settings, in the daemon's environment, do not count.
    process.env.INLINE = `{"provider":{}}`
    try {
      const start = createAgentCliRuntime(definition).start({
        cwd: root, configDir: join(root, "session"), config: { options: { model: "opencode/big" } }, env: { OPENCODE_API_KEY: "" },
        fsZones: { readOnly: [root], writable: [] },
      } as never)
      await expect(start).rejects.toThrow(command("opencode"))
      expect(() => statSync(join(root, "session"))).toThrow()
    } finally {
      if (before === undefined) delete process.env.INLINE
      else process.env.INLINE = before
    }
  })
})
