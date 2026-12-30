/**
 * The road a fresh machine takes: `auth discover` + `auth profile import` of
 * the Claude Code login, then sessions started on that profile. Such a session
 * must use the CLI's own login (`nativeLogin`), which is what makes the driver
 * run the user's own program, and the descriptor records which one ran.
 */

import { describe, expect, it, vi } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { planCredentialImport } from "../accounts/credential-discovery.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"

const state = vi.hoisted(() => ({ profiles: {} as Record<string, unknown> }))
vi.mock("../config/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../config/config.js")>()
  return { ...actual, loadConfig: vi.fn(async () => actual.loadConfig("/nonexistent/agentproto-config.json")) }
})
vi.mock("../accounts/claude-code-oauth-source.js", () => ({
  resolveClaudeCodeOauthToken: async () => "FAKE-TOKEN",
  verifyLocalLoginPresent: async () => {},
}))
vi.mock("@agentproto/auth", async importOriginal => ({
  ...(await importOriginal<typeof import("@agentproto/auth")>()),
  getAuthProfile: vi.fn(async (id: string) => state.profiles[id]),
}))

const NATIVE = { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" } }
const DESCRIPTOR: AdapterAuthDescriptor = {
  provider: "anthropic",
  authEnforce: "always",
  authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN", conflictEnv: ["ANTHROPIC_AUTH_TOKEN"], nativeLogin: NATIVE },
}

describe("a session on the imported Claude Code login", () => {
  it("uses the CLI's own login, and records the program that ran", async () => {
    state.profiles.imported = { id: "imported", ...planCredentialImport("claude-code", "anthropic") } as AuthProfile
    const program = { source: "user", path: "/home/u/.local/bin/claude", version: "2.1.355" } as const
    const session: AgentSessionLike = {
      sessionId: "acp_1",
      program,
      async *send(): AsyncIterable<AgentStreamEvent> {
        return
      },
      async cancel() {},
      async close() {},
    }
    const startSession = vi.fn(async (_opts: Record<string, unknown>) => session)
    const resolveAgentAdapter: AgentAdapterResolver = async () =>
      ({ startSession, commandPreview: "mock-adapter", authDescriptor: DESCRIPTOR }) as never
    const out = await spawnAgentSession(
      {
        registry: createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false }),
        resolveAgentAdapter,
        resolveAgentsMd: async () => ({ mode: "absent", contractLine: "x" }),
        resolveWorkspaceRules: async () => ({}),
      } as never,
      { adapter: "claude-code", cwd: "/tmp", access: { profileRef: "imported" } },
    )
    if (!out.ok) throw new Error(out.message)
    expect(startSession.mock.calls[0]?.[0]?.auth).toMatchObject({ mode: "subscription", nativeLogin: NATIVE })
    expect(out.descriptor.program).toEqual(program)
    expect(out.descriptor.auth?.mode).toBe("subscription")
    expect(out.descriptor.accessProfile?.ownLogin).toBe(true)
  })
})
