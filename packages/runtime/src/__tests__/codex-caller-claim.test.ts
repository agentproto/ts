import { describe, expect, it } from "vitest"
import { resolveCodexThreadClaim } from "../codex-caller-claim.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"

const THREAD = "01a2290b-623b-7f92-901f-4c0fe3d1a7ef"
type Row = ReturnType<NonNullable<Parameters<typeof resolveCodexThreadClaim>[1]>["list"]>[number]
const codex: Row = { id: "sess_child", adapterSessionId: THREAD, harness: "codex", status: "running" }
const sessions = (rows: Row[]) => ({ list: () => rows })

describe("resolveCodexThreadClaim", () => {
  it("maps a codex thread claim to the daemon session that owns the thread", () => {
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([codex]))).toBe("sess_child")
  })
  it("leaves an unknown thread as an external claim", () => {
    expect(resolveCodexThreadClaim("codex:other", sessions([codex]))).toBe("codex:other")
  })
  it("ignores a non-codex session that happens to share the thread id", () => {
    const cc = { ...codex, harness: "claude-code" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([cc]))).toBe(`codex:${THREAD}`)
  })
  it("stays external when the thread is ambiguous", () => {
    const twin = { ...codex, id: "sess_twin" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([codex, twin]))).toBe(`codex:${THREAD}`)
  })
  it("follows a thread through several restarts to the session that holds it now", () => {
    const a: Row = { ...codex, id: "sess_a", status: "killed", succeededBy: "sess_b" }
    const b: Row = { ...codex, id: "sess_b", status: "exited", resumedFrom: "sess_a" }
    const c: Row = { ...codex, id: "sess_c", resumedFrom: "sess_b" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([a, b, c]))).toBe("sess_c")
    // The middle row is gone: its predecessor still says it was replaced.
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([a, c]))).toBe("sess_c")
  })
  it("stays external when an ended session was not replaced, or a replaced one is still live", () => {
    const next: Row = { ...codex, id: "sess_next" }
    const ended: Row = { ...codex, id: "sess_ended", status: "killed" }
    const live: Row = { ...codex, id: "sess_live", succeededBy: "sess_next" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([ended, next]))).toBe(`codex:${THREAD}`)
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([live, next]))).toBe(`codex:${THREAD}`)
  })
  it("maps the claim to the new session after a real restart", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const agent = (): AgentSessionLike => ({
      sessionId: THREAD,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: agent(),
      adapterSlug: "codex",
    })
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, registry)).toBe(prev.id)
    registry.kill(prev.id)
    const { desc } = await restartAgentSession(
      registry,
      async () => ({ commandPreview: "codex", resumable: true, startSession: async () => agent() }) as never,
      registry.get(prev.id)!,
      { forceAgentResume: true },
    )
    expect(desc.id).not.toBe(prev.id)
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, registry)).toBe(desc.id)
    registry.shutdown()
  })
  it("passes other claims through", () => {
    expect(resolveCodexThreadClaim("sess_x", sessions([codex]))).toBe("sess_x")
    expect(resolveCodexThreadClaim(undefined, sessions([codex]))).toBeUndefined()
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, undefined)).toBe(`codex:${THREAD}`)
  })
})
