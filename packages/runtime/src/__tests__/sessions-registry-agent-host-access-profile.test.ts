/**
 * A workflow step whose agent ref carries `access.profileRef` (the profile a
 * `model: auto` choice came from) starts its session on THAT profile's
 * credential, or the spawn fails loudly: never ambient auth, never another
 * account.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import type { AuthProfile } from "@agentproto/auth"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const state = vi.hoisted(() => ({ profiles: {} as Record<string, AuthProfile>, token: "", defaults: {} as Record<string, unknown> }))
vi.mock("../config/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../config/config.js")>()
  return { ...actual, loadConfig: vi.fn(async () => ({ ...(await actual.loadConfig("/nonexistent/agentproto-config.json")), defaults: state.defaults })) }
})
vi.mock("../accounts/claude-code-oauth-source.js", () => ({
  resolveClaudeCodeOauthToken: async () => state.token,
  verifyLocalLoginPresent: async () => {},
}))
vi.mock("@agentproto/auth", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/auth")>()
  return { ...actual, getAuthProfile: vi.fn(async (id: string) => state.profiles[id]) }
})

const DESCRIPTOR: AdapterAuthDescriptor = {
  provider: "anthropic",
  authEnforce: "always",
  authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN", conflictEnv: ["ANTHROPIC_AUTH_TOKEN"] },
}

function fixture(descriptor: AdapterAuthDescriptor = DESCRIPTOR) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const session: AgentSessionLike = {
    sessionId: "acp_profile",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
  const startSession = vi.fn(async (_opts: Record<string, unknown>) => session)
  const resolveAgentAdapter: AgentAdapterResolver = async () =>
    ({ startSession, commandPreview: "mock-adapter", authDescriptor: descriptor }) as never
  return { host: new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter), startSession, registry }
}

describe("SessionsRegistryAgentHost.spawn — access.profileRef", () => {
  beforeEach(() => {
    state.profiles = {
      "work-claude": { id: "work-claude", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" } as AuthProfile,
    }
    state.token = "sk-ant-oat01-of-the-work-profile"
    state.defaults = {}
  })

  it("starts the session on the credential of the named profile", async () => {
    const { host, startSession } = fixture()
    await host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", access: { profileRef: "work-claude" } })
    expect(startSession).toHaveBeenCalledTimes(1)
    // The resolved auth spec is what the adapter starts with; it carries the named profile's credential.
    expect(JSON.stringify(startSession.mock.calls[0]?.[0]?.auth)).toContain("sk-ant-oat01-of-the-work-profile")
  })

  it("fails loudly, starting nothing, when the profile cannot be applied", async () => {
    const { host, startSession } = fixture()
    await expect(
      host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", access: { profileRef: "missing" } }),
    ).rejects.toThrow(/agent step access profile failed/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("hands the session the same credential as `app_run`'s spawn does, for the same choice (profile, and login alone)", async () => {
    const received = async (via: "app_run" | "step", choice: { access?: { profileRef: string }; auth?: { mode?: "subscription"; source?: string } }) => {
      const f = fixture()
      if (via === "step") {
        await f.host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", ...choice })
      } else {
        const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
        const resolveAgentAdapter: AgentAdapterResolver = async () =>
          ({ startSession: f.startSession, commandPreview: "mock-adapter", authDescriptor: DESCRIPTOR }) as never
        const out = await spawnAgentSession(
          { registry, resolveAgentAdapter, resolveAgentsMd: async () => ({ mode: "absent", contractLine: "x" }), resolveWorkspaceRules: async () => ({}) } as never,
          { adapter: "claude-code", cwd: "/tmp", ...choice },
        )
        expect(out.ok).toBe(true)
      }
      expect(f.startSession).toHaveBeenCalledTimes(1)
      return JSON.stringify(f.startSession.mock.calls[0]?.[0]?.auth)
    }
    for (const choice of [
      { access: { profileRef: "work-claude" } },
      { auth: { mode: "subscription" as const, source: "claude-code-oauth" } },
    ]) {
      const viaStep = await received("step", choice)
      expect(viaStep).toContain("sk-ant-oat01-of-the-work-profile")
      expect(viaStep).toBe(await received("app_run", choice))
    }
  })

  it("refuses a step whose chosen login cannot be resolved, starting nothing", async () => {
    const { host, startSession } = fixture()
    state.token = ""
    await expect(
      host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", auth: { mode: "subscription", source: "no-such-source" } }),
    ).rejects.toThrow(/agent step auth failed/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("a harness whose credentials the user configured gets them on a step, as on `app_run`", async () => {
    state.defaults = { harnesses: { "claude-code": { auth: { mode: "subscription", source: "claude-code-oauth" } } } }
    const via = async (run: "step" | "app_run") => {
      const f = fixture()
      if (run === "step") {
        await f.host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", auth: {} })
      } else {
        const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
        const resolveAgentAdapter: AgentAdapterResolver = async () =>
          ({ startSession: f.startSession, commandPreview: "mock-adapter", authDescriptor: DESCRIPTOR }) as never
        const out = await spawnAgentSession(
          { registry, resolveAgentAdapter, resolveAgentsMd: async () => ({ mode: "absent", contractLine: "x" }), resolveWorkspaceRules: async () => ({}) } as never,
          { adapter: "claude-code", cwd: "/tmp" },
        )
        expect(out.ok).toBe(true)
      }
      return JSON.stringify(f.startSession.mock.calls[0]?.[0]?.auth)
    }
    const step = await via("step")
    expect(step).toContain("sk-ant-oat01-of-the-work-profile")
    expect(step).toBe(await via("app_run"))
  })

  it("keeps the gateway a preset model routes through on the step's session, and on its credential", async () => {
    state.defaults = { harnesses: { "claude-code": { auth: { mode: "api-key", apiKey: "sk-gateway-key" } } } }
    const { host, startSession, registry } = fixture({ ...DESCRIPTOR, modelProviders: { "kimi-k2.7-code": "moonshot" } })
    const id = await host.spawn("claude-code", { cwd: "/tmp", stepId: "s1", auth: {}, harness: { model: "kimi-k2.7-code" } })
    expect(registry.get(id)?.route).toEqual({ gateway: "moonshot" })
    expect(JSON.stringify(startSession.mock.calls[0]?.[0]?.auth)).toContain("sk-gateway-key")
  })
})
