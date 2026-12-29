/**
 * `app_run` on an agent that imposes nothing (`model: auto`): which harness it
 * lands on, what the spawn is told, and what stays untouched when something
 * is imposed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import type { AuthProfile } from "@agentproto/auth"
import { registerAppTools } from "../tools.js"
import { initDataRoot } from "../data-markers.js"
import { appRunChoosesHarness, listPresentAgents, runOnPresentAgent, type PresentAgentDeps } from "../present-agent.js"
import type { DiscoveredCredential } from "../../accounts/credential-discovery.js"
import type { HarnessPreset } from "../../harness-preset-store.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"

const CLAUDE_LOGIN: DiscoveredCredential = { endpoint: "anthropic", method: "oauth-bearer", origin: "claude-code", hint: "login" }
const CODEX_LOGIN: DiscoveredCredential = { endpoint: "openai", method: "oauth-bearer", origin: "codex", hint: "login" }
const envKey = (endpoint: string): DiscoveredCredential => ({ endpoint, method: "api-key", origin: "env", hint: "env" })
const preset = (harnessSlug: string, over: Partial<HarnessPreset> = {}): HarnessPreset => ({
  id: `${harnessSlug}-mine`, harnessSlug, name: "Mine", isDefault: true, ...over,
})

function machine(over: {
  presets?: HarnessPreset[]
  profiles?: AuthProfile[]
  found?: DiscoveredCredential[]
  keys?: string[]
  configured?: string[]
} = {}): PresentAgentDeps {
  return {
    listPresets: async () => over.presets ?? [],
    listProfiles: async () => over.profiles ?? [],
    discover: () => over.found ?? [],
    hasProviderKey: async provider => (over.keys ?? []).includes(provider),
    configuredHarnesses: async () => over.configured ?? [],
  }
}

const harnesses = async (deps: PresentAgentDeps) => (await listPresentAgents(deps)).map(a => a.harness)

describe("listPresentAgents", () => {
  it("nothing connected: no candidate", async () => {
    expect(await listPresentAgents(machine())).toEqual([])
  })

  it("Claude Code alone, told to use its own login", async () => {
    expect(await listPresentAgents(machine({ found: [CLAUDE_LOGIN] }))).toEqual([
      { harness: "claude-code", reason: "signed in to Claude Code", auth: { mode: "subscription", source: "claude-code-oauth" } },
    ])
  })

  it("Codex alone", async () => {
    expect(await listPresentAgents(machine({ found: [CODEX_LOGIN] }))).toEqual([
      { harness: "codex", reason: "signed in to Codex", auth: { mode: "subscription" } },
    ])
  })

  it("a Codex profile wins over the login found in the daemon's own home", async () => {
    const profile: AuthProfile = { id: "codex-mac", endpoint: "openai", method: "oauth-bearer", source: "codex", codexHome: "/somewhere/.codex" }
    expect(await listPresentAgents(machine({ found: [CODEX_LOGIN], profiles: [profile] }))).toEqual([
      { harness: "codex", reason: 'signed in with auth profile "codex-mac"', access: { profileRef: "codex-mac" } },
    ])
  })

  it("logins come before API keys, whatever the discovery order", async () => {
    expect(await harnesses(machine({ found: [envKey("anthropic"), CODEX_LOGIN, CLAUDE_LOGIN], keys: ["anthropic"] }))).toEqual([
      "claude-code", "codex", "claude-sdk",
    ])
  })

  it("a signed-in harness has no API-key fallback of its own", async () => {
    const claude = (await listPresentAgents(machine({ found: [CLAUDE_LOGIN], keys: ["anthropic"] }))).filter(a => a.harness === "claude-code")
    expect(claude).toHaveLength(1)
    expect(claude[0]!.auth?.mode).toBe("subscription")
  })

  it("an API key alone: stored key, profile, environment", async () => {
    expect((await listPresentAgents(machine({ keys: ["anthropic"] })))[0]).toEqual({
      harness: "claude-code", reason: "stored anthropic API key", auth: { mode: "api-key" },
    })
    const profile: AuthProfile = { id: "console", endpoint: "anthropic", method: "api-key", credentialRef: "x" }
    expect((await listPresentAgents(machine({ profiles: [profile] })))[0]).toMatchObject({
      harness: "claude-code", access: { profileRef: "console" },
    })
    // Claude Code never bills an environment key by itself.
    expect(await harnesses(machine({ found: [envKey("anthropic")] }))).toEqual(["claude-sdk"])
    expect(await harnesses(machine({ found: [envKey("openai")] }))).toEqual(["codex"])
  })

  it("a disabled profile is not a connection", async () => {
    const profile: AuthProfile = { id: "off", endpoint: "anthropic", method: "api-key", credentialRef: "x", disabled: true }
    expect(await listPresentAgents(machine({ profiles: [profile] }))).toEqual([])
  })

  it("the user's default preset comes first; a non-default one does not count", async () => {
    const deps = machine({ found: [CLAUDE_LOGIN, CODEX_LOGIN], presets: [preset("claude-code", { isDefault: false }), preset("codex")] })
    const agents = await listPresentAgents(deps)
    expect(agents.map(a => a.harness)).toEqual(["codex", "claude-code"])
    expect(agents[0]).toMatchObject({ auth: { mode: "subscription" }, reason: 'your default preset "codex-mine" (signed in to Codex)' })
  })

  it("a preset with a profile is left to the spawn to apply", async () => {
    const [first] = await listPresentAgents(machine({ found: [CLAUDE_LOGIN], presets: [preset("claude-code", { profileRef: "team" })] }))
    expect(first).toEqual({ harness: "claude-code", preset: { profileRef: "team" }, reason: 'your default preset "claude-code-mine"' })
  })

  it("a preset without a profile keeps its model and retry when a profile connects the harness", async () => {
    const profile: AuthProfile = { id: "console", endpoint: "anthropic", method: "api-key", credentialRef: "x" }
    const mine = preset("claude-code", { defaultModel: "claude-sonnet-5", turnRetry: { on: ["rate-limit"], maxRetries: 2 } })
    const [first] = await listPresentAgents(machine({ profiles: [profile], presets: [mine] }))
    expect(first).toMatchObject({ access: { profileRef: "console" }, model: "claude-sonnet-5", turnRetry: { maxRetries: 2 } })
  })

  it("several default presets: fixed order, then file order", async () => {
    expect(await harnesses(machine({ presets: [preset("hermes"), preset("pi"), preset("codex"), preset("claude-code")] }))).toEqual([
      "claude-code", "codex", "hermes", "pi",
    ])
  })

  it("credentials the user configured are used as they are", async () => {
    const [first] = await listPresentAgents(machine({ configured: ["claude-code"], found: [CLAUDE_LOGIN] }))
    expect(first).toEqual({ harness: "claude-code", reason: "its credentials are set in defaults.harnesses.claude-code.auth" })
  })
})

describe("runOnPresentAgent: which refusals move on", () => {
  const deps = machine({ found: [CLAUDE_LOGIN, CODEX_LOGIN] })
  const installed = (async () => ({ startSession: async () => { throw new Error("unused") } })) as AgentAdapterResolver
  const attempt = async (code: string) => {
    const tried: string[] = []
    const ran = await runOnPresentAgent("a", installed, deps, async agent => {
      tried.push(agent.harness)
      return agent.harness === "codex" ? { ok: true, sessionId: "s" } : { ok: false, code, message: "refused: why" }
    })
    return { ran, tried }
  }

  it.each(["agent_spawn_failed", "app_boundary_unenforceable", "app_harness_unsupported", "auth_source_unresolved", "native_tools_unenforceable"])("%s tries the next harness", async code => {
    const { ran, tried } = await attempt(code)
    expect(tried).toEqual(["claude-code", "codex"])
    expect(ran).toMatchObject({ ok: true, harness: "codex" })
  })

  it("any other refusal stops, with its own message first", async () => {
    const { ran, tried } = await attempt("harness_preset_profile_unavailable")
    expect(tried).toEqual(["claude-code"])
    expect(ran).toEqual({ ok: false, error: "refused: why (claude-code was chosen: signed in to Claude Code)" })
  })
})

describe("appRunChoosesHarness", () => {
  const free = { handle: { model: "auto" } }
  it("only when nothing at all is imposed", () => {
    expect(appRunChoosesHarness({}, free)).toBe(true)
    for (const call of [{ harness: "codex" }, { adapter: "codex" }, { model: "gpt-5" }, { access: { profileRef: "p" } }]) {
      expect(appRunChoosesHarness(call, free)).toBe(false)
    }
    expect(appRunChoosesHarness({}, { handle: { model: "claude-sonnet-5" } })).toBe(false)
    expect(appRunChoosesHarness({}, { handle: { model: "role:unset" } })).toBe(false)
    expect(appRunChoosesHarness({}, { ...free, metadata: { harness: "hermes" } })).toBe(false)
  })
})

describe("app_run on an agent that imposes nothing", () => {
  let dir: string
  let client: Client
  let server: McpServer
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "present-agent-"))
    initDataRoot(join(homedir(), ".agentproto", "app-data"))
  })
  afterEach(async () => {
    await client.close()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function run(opts: {
    deps: PresentAgentDeps
    /** Installed harnesses; a string is the error its start fails with. */
    installed: Record<string, true | string>
    model?: string
    authDescriptor?: NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>["authDescriptor"]
    args?: Record<string, unknown>
  }) {
    await defineApp({
      id: "@acme/audit",
      name: "Audit",
      agents: [{
        agent: defineAgent({ schema: "agent/v1", id: "auditor", description: "Audits.", model: opts.model ?? "auto" }),
        body: "You audit.",
      }],
    }).emit(dir)
    const started: string[] = []
    const startOpts: Record<string, unknown>[] = []
    const resolveAgentAdapter: AgentAdapterResolver = async slug => {
      const state = opts.installed[slug]
      if (state === undefined) return null
      return {
        commandPreview: slug,
        ...(opts.authDescriptor ? { authDescriptor: opts.authDescriptor } : {}),
        startSession: vi.fn(async (o: Record<string, unknown>) => {
          started.push(slug)
          if (state !== true) throw new Error(state)
          startOpts.push(o)
          return { sessionId: `s-${slug}`, send: async function* () {}, cancel: async () => {}, close: async () => {} }
        }),
      }
    }
    const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    server = new McpServer({ name: "t", version: "0.0.0" })
    registerAppTools(server, {
      registry, resolveAgentAdapter, listRegisteredToolIds: async () => [], presentAgentDeps: opts.deps,
    } as Parameters<typeof registerAppTools>[1])
    const [a, b] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: "c", version: "0.0.0" })
    await Promise.all([server.connect(a), client.connect(b)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
      return JSON.parse(res.content[0]!.text)
    }
    await call("app_install", { dir })
    const ran = await call("app_run", { appId: "@acme/audit", ...opts.args })
    return { ran, started, startOpts, call, registry }
  }

  it("Claude Code alone: runs on it, without the word `auto` as a model, and says why", async () => {
    const { ran, startOpts, call } = await run({ deps: machine({ found: [CLAUDE_LOGIN] }), installed: { "claude-code": true } })
    expect(ran.errors).toBeUndefined()
    expect(ran.harness).toBe("claude-code")
    expect(ran.sessions[0]).toMatchObject({ agentId: "auditor", harness: "claude-code", harnessReason: "signed in to Claude Code" })
    expect(startOpts[0]!.model).toBeUndefined()
    const status = await call("app_status", { appRunId: ran.appRunId })
    expect(status.sessions[0]).toMatchObject({ harness: "claude-code", harnessReason: "signed in to Claude Code" })
    expect(status.sessions[0].descriptor).toBeUndefined()
  })

  it("Codex alone", async () => {
    const { ran } = await run({ deps: machine({ found: [CODEX_LOGIN] }), installed: { "claude-code": true, codex: true } })
    expect(ran.sessions[0].harness).toBe("codex")
  })

  it("an API key alone", async () => {
    const { ran } = await run({ deps: machine({ keys: ["anthropic"] }), installed: { "claude-code": true } })
    expect(ran.sessions[0]).toMatchObject({ harness: "claude-code", harnessReason: "stored anthropic API key" })
  })

  it("a preferred harness that cannot start for an app is skipped, and the result says so", async () => {
    const { ran, started } = await run({
      deps: machine({ presets: [preset("opencode")], found: [CLAUDE_LOGIN] }),
      installed: { opencode: "Operation not permitted", "claude-code": true },
    })
    expect(started).toEqual(["opencode", "claude-code"])
    expect(ran.harness).toBe("claude-code")
    expect(ran.sessions).toHaveLength(1)
    expect(ran.sessions[0].harnessReason).toMatch(/^signed in to Claude Code; skipped opencode: did not start: .*Operation not permitted/)
  })

  it("Hermes as the default preset is skipped without being started, and the result says why", async () => {
    const { ran, started } = await run({
      deps: machine({ presets: [preset("hermes")], found: [CLAUDE_LOGIN] }),
      installed: { hermes: true, "claude-code": true },
    })
    expect(started).toEqual(["claude-code"])
    expect(ran.sessions[0]).toMatchObject({ harness: "claude-code" })
    expect(ran.sessions[0].harnessReason).toMatch(/^signed in to Claude Code; skipped hermes: .*app sessions do not run on harness "hermes"/)
  })

  it("Hermes named by the call is refused with what to do, and no other harness is used", async () => {
    const { ran, started } = await run({
      deps: machine({ found: [CLAUDE_LOGIN] }), installed: { hermes: true, "claude-code": true }, args: { harness: "hermes" },
    })
    expect(started).toEqual([])
    expect(ran.sessions).toEqual([])
    expect(ran.errors[0].error).toMatch(/app sessions do not run on harness "hermes".*Choose another agent/)
  })

  it("the default agent without its installed package is skipped, and the result says how to install it", async () => {
    const missing = "agent-cli 'claude-code': an app's session runs the installed @acme/agent@1.0.0, which is not installed on this machine. Run `agentproto install claude-code`, then start the app again."
    const { ran, started } = await run({
      deps: machine({ found: [CLAUDE_LOGIN, CODEX_LOGIN], presets: [preset("claude-code")] }),
      installed: { "claude-code": missing, codex: true },
    })
    expect(started.at(-1)).toBe("codex")
    expect(ran.harness).toBe("codex")
    expect(ran.sessions[0].harnessReason).toContain("agentproto install claude-code")
  })

  it("a default preset on a missing profile stops the run instead of using another account", async () => {
    await writeFile(
      join(homedir(), ".agentproto", "harness-presets.json"),
      JSON.stringify({ version: 1, presets: [preset("codex", { profileRef: "gone" })] }),
    )
    const { ran, started } = await run({
      deps: machine({ presets: [preset("codex", { profileRef: "gone" })], found: [CLAUDE_LOGIN] }),
      installed: { codex: true, "claude-code": true },
    })
    expect(started).toEqual([])
    expect(ran.errors[0].error).toMatch(/profile "gone" which is missing.*codex was chosen/)
  })

  it("a preset's model and retry reach the session when a profile connects the harness", async () => {
    // A Codex profile with its own login home: checked for real, no keychain involved.
    const codexHome = join(homedir(), "codex-work")
    await mkdir(codexHome, { recursive: true })
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "test", account_id: "acct" } }))
    const profile: AuthProfile = { id: "work", endpoint: "openai", method: "oauth-bearer", source: "codex", codexHome }
    await writeFile(join(homedir(), ".agentproto", "auth-profiles.json"), JSON.stringify({ version: 1, profiles: { work: { ...profile, vendor: "openai" } } }))
    const { ran, startOpts, registry } = await run({
      deps: machine({
        profiles: [profile],
        presets: [preset("codex", { defaultModel: "gpt-5.5", turnRetry: { on: ["rate-limit"], maxRetries: 2 } })],
      }),
      installed: { codex: true },
      authDescriptor: { provider: "openai", authSubscription: { external: true } },
    })
    expect(ran.errors).toBeUndefined()
    expect(startOpts[0]!.model).toBe("gpt-5.5")
    const session = registry.get(ran.sessions[0].sessionId)!
    expect(session.accessProfile?.profileRef).toBe("work")
    expect(session.turnRetry).toMatchObject({ on: ["rate-limit"], maxRetries: 2 })
  })

  it("nothing available: a failed run whose error says what to connect", async () => {
    const { ran } = await run({ deps: machine({ found: [CODEX_LOGIN] }), installed: {} })
    expect(ran).toMatchObject({ status: "failed", sessions: [] })
    expect(ran.errors[0].error).toMatch(/sign in to Claude Code.*codex login.*auth provider set anthropic.*Tried: codex: not installed/)
  })

  it("a harness named by the call is used as is, with no choice made", async () => {
    const deps = machine({ found: [CLAUDE_LOGIN] })
    const discover = vi.spyOn(deps as Required<PresentAgentDeps>, "discover")
    const { ran, startOpts } = await run({ deps, installed: { "claude-code": true, codex: true }, args: { harness: "codex" } })
    expect(discover).not.toHaveBeenCalled()
    expect(ran.harness).toBe("codex")
    expect(ran.sessions[0].harnessReason).toBeUndefined()
    expect(startOpts[0]!.model).toBeUndefined()
  })

  it("an imposed model with no route still fails as before", async () => {
    const { ran, started } = await run({ deps: machine({ found: [CLAUDE_LOGIN] }), installed: { "claude-code": true }, model: "acme/unknown" })
    expect(started).toEqual([])
    expect(ran.errors[0].error).toMatch(/has no harness/)
  })
})
