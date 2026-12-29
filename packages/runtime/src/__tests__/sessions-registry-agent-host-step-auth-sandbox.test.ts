/**
 * A sandboxed step hands `spawnAgentSession` the host-chosen login only when it
 * names one: the empty `auth` of a host choice means "the configured defaults"
 * to the host's own resolution, but a spawn would read it as an explicit
 * credential (and so skip the configured-wallet path).
 */

import { describe, it, expect, vi } from "vitest"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const spawned = vi.hoisted(() => ({ inputs: [] as Array<Record<string, unknown>> }))
vi.mock("../spawn/session-spawn.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../spawn/session-spawn.js")>()
  return {
    ...actual,
    spawnAgentSession: vi.fn(async (_deps: unknown, input: Record<string, unknown>) => {
      spawned.inputs.push(input)
      return { ok: false as const, code: "captured", message: "stop here" }
    }),
  }
})

function host() {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const resolveAgentAdapter: AgentAdapterResolver = async () => null
  return new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)
}

describe("SessionsRegistryAgentHost.spawn — host-chosen auth on a sandboxed step", () => {
  it("does not forward an empty auth, and forwards a named one", async () => {
    spawned.inputs.length = 0
    const sandbox = { provider: "e2b", config: {}, env: { passthrough: [] } }
    await expect(host().spawn("claude-code", { cwd: "/tmp", sandbox, auth: {} })).rejects.toThrow(/captured/)
    await expect(
      host().spawn("claude-code", { cwd: "/tmp", sandbox, auth: { mode: "subscription", source: "claude-code-oauth" } }),
    ).rejects.toThrow(/captured/)
    expect(spawned.inputs[0]?.auth).toBeUndefined()
    expect(spawned.inputs[1]?.auth).toEqual({ mode: "subscription", source: "claude-code-oauth" })
  })
})
