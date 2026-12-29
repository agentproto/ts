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
import type { AgentAdapterResolver } from "../http/http-server.js"

const state = vi.hoisted(() => ({ profiles: {} as Record<string, AuthProfile>, token: "" }))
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

function fixture() {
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
    ({ startSession, commandPreview: "mock-adapter", authDescriptor: DESCRIPTOR }) as never
  return { host: new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter), startSession }
}

describe("SessionsRegistryAgentHost.spawn — access.profileRef", () => {
  beforeEach(() => {
    state.profiles = {
      "work-claude": { id: "work-claude", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" } as AuthProfile,
    }
    state.token = "sk-ant-oat01-of-the-work-profile"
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
})
