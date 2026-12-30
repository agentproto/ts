import { describe, expect, it } from "vitest"
import { resolveCodexThreadClaim } from "../codex-caller-claim.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"

const THREAD = "01a2290b-623b-7f92-901f-4c0fe3d1a7ef"
type Row = ReturnType<NonNullable<Parameters<typeof resolveCodexThreadClaim>[1]>["list"]>[number]
const codex: Row = { id: "sess_child", adapterSessionId: THREAD, harness: "codex", status: "running", pid: null }
const sessions = (rows: Row[]) => ({
  list: (opts?: { includeArchived?: boolean }) => rows.filter((r) => opts?.includeArchived || !r.archived),
  get: (id: string) => rows.find((r) => r.id === id),
})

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
  const claimOver = (...rows: Row[]) => resolveCodexThreadClaim(`codex:${THREAD}`, sessions(rows))
  const EXTERNAL = `codex:${THREAD}`
  const a: Row = { ...codex, id: "sess_a", status: "killed", succeededBy: "sess_b" }
  const b: Row = { ...codex, id: "sess_b", status: "exited", resumedFrom: "sess_a", succeededBy: "sess_c" }
  const c: Row = { ...codex, id: "sess_c", resumedFrom: "sess_b" }
  const alive = { pid: process.pid }
  const gone = { pid: 2 ** 30 }

  it("follows a thread through several restarts to the session that holds it now", () => {
    expect(claimOver(a, b, c)).toBe("sess_c")
    expect(claimOver(c, { ...b, ...gone }, { ...a, ...gone })).toBe("sess_c")
    expect(claimOver(a, { ...b, archived: true }, c)).toBe("sess_c")
    // A deleted row, in the middle or first: nothing shows how it ended.
    expect(claimOver(a, c)).toBe(EXTERNAL)
    expect(claimOver(b, c)).toBe(EXTERNAL)
    // The thread started in `b`: what `b` itself came from is another thread.
    expect(claimOver({ ...a, adapterSessionId: "other" }, b, c)).toBe("sess_c")
  })
  it("stays external while a replaced session's process is still there, archived or not", () => {
    expect(claimOver(a, { ...b, ...alive }, c)).toBe(EXTERNAL)
    expect(claimOver(a, { ...b, ...alive, archived: true }, c)).toBe(EXTERNAL)
    expect(claimOver({ ...b, ...alive, archived: true }, c)).toBe(EXTERNAL)
    expect(claimOver({ ...b, ...gone, archived: true }, c)).toBe("sess_c")
  })
  it("stays external when a thread has two successors, live or not", () => {
    const left: Row = { ...codex, id: "sess_left", resumedFrom: "sess_a" }
    const right: Row = { ...codex, id: "sess_right", resumedFrom: "sess_a" }
    const from: Row = { ...a, succeededBy: "sess_right" }
    expect(claimOver(from, left, right)).toBe(EXTERNAL)
    expect(claimOver(from, { ...left, status: "killed" }, right)).toBe(EXTERNAL)
    expect(claimOver(from, { ...left, ...gone, status: "killed", archived: true }, right)).toBe(EXTERNAL)
    // The other branch is deleted, but the source still says it went on there.
    expect(claimOver({ ...from, continuedTo: "sess_left" }, right)).toBe(EXTERNAL)
    // Neither a link elsewhere nor one back to the shared source hides the ended branch.
    for (const succeededBy of ["sess_elsewhere", "sess_a"]) {
      expect(claimOver(from, { ...left, status: "killed", succeededBy }, right)).toBe(EXTERNAL)
    }
  })
  it("stays external when a session resumed the thread without being declared the successor", () => {
    const { succeededBy: _none, ...undeclared } = a
    const next: Row = { ...codex, id: "sess_b", resumedFrom: "sess_a" }
    expect(claimOver(undeclared, next)).toBe(EXTERNAL)
    expect(claimOver({ ...a, succeededBy: "sess_other" }, next)).toBe(EXTERNAL)
    expect(claimOver(a, next)).toBe("sess_b")
  })
  it("stays external when nothing links the rows, or none or both are live", () => {
    const next: Row = { ...codex, id: "sess_next" }
    expect(claimOver({ ...codex, id: "sess_ended", status: "killed" }, next)).toBe(EXTERNAL)
    expect(claimOver({ ...codex, id: "sess_live", succeededBy: "sess_next" }, next)).toBe(EXTERNAL)
    expect(claimOver(a, { ...b, status: "killed" })).toBe(EXTERNAL)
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
