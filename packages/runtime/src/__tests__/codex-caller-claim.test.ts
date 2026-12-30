import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { resolveCodexThreadClaim } from "../codex-caller-claim.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

const THREAD = "01a2290b-623b-7f92-901f-4c0fe3d1a7ef"
const EXTERNAL = `codex:${THREAD}`
/** No process has this pid; the test's own process has the other one. */
const DEAD = 2 ** 30
const ALIVE = process.pid

type Row = ReturnType<NonNullable<Parameters<typeof resolveCodexThreadClaim>[1]>["recordedRows"]>["hot"][number]
const codex: Row = { id: "sess_child", adapterSessionId: THREAD, harness: "codex", status: "running", pid: DEAD }
const held = (hot: Row[], cold: Row[] = []) => ({ recordedRows: () => ({ hot, cold }) })
const claimOver = (...rows: Row[]) => resolveCodexThreadClaim(EXTERNAL, held(rows))

describe("resolveCodexThreadClaim", () => {
  it("maps a codex thread claim to the daemon session that owns the thread", () => {
    expect(claimOver(codex)).toBe("sess_child")
  })
  it("maps to the only session of the thread whatever its own state", () => {
    expect(claimOver({ ...codex, status: "exited" })).toBe("sess_child")
    expect(claimOver({ ...codex, pid: ALIVE })).toBe("sess_child")
    expect(claimOver({ ...codex, pid: null })).toBe("sess_child")
  })
  it("leaves an unknown thread, or one with no visible session, as an external claim", () => {
    expect(resolveCodexThreadClaim("codex:other", held([codex]))).toBe("codex:other")
    expect(claimOver({ ...codex, archived: true })).toBe(EXTERNAL)
    expect(resolveCodexThreadClaim(EXTERNAL, held([], [codex]))).toBe(EXTERNAL)
  })
  it("ignores a non-codex session that happens to share the thread id", () => {
    expect(claimOver({ ...codex, harness: "claude-code" })).toBe(EXTERNAL)
    expect(claimOver({ ...codex, harness: "claude-code", adapterSlug: "codex" })).toBe(EXTERNAL)
  })
  it("stays external when the thread is ambiguous", () => {
    expect(claimOver(codex, { ...codex, id: "sess_twin" })).toBe(EXTERNAL)
  })
  it("passes other claims through", () => {
    expect(resolveCodexThreadClaim("sess_x", held([codex]))).toBe("sess_x")
    expect(resolveCodexThreadClaim(undefined, held([codex]))).toBeUndefined()
    expect(resolveCodexThreadClaim(EXTERNAL, undefined)).toBe(EXTERNAL)
  })

  // `a`, restarted as `b`, restarted as `c`.
  const restartOf = (id: string) => ({ resumedFrom: id, restartOf: id })
  const a: Row = { ...codex, id: "sess_a", status: "killed", continuedTo: "sess_b" }
  const b: Row = { ...codex, id: "sess_b", status: "exited", continuedTo: "sess_c", ...restartOf("sess_a") }
  const c: Row = { ...codex, id: "sess_c", ...restartOf("sess_b") }

  it("follows a thread through several restarts to the session that holds it now", () => {
    expect(claimOver(a, b, c)).toBe("sess_c")
    expect(claimOver(c, b, a)).toBe("sess_c")
    expect(claimOver(a, b, { ...c, pid: ALIVE })).toBe("sess_c")
    expect(claimOver(a, { ...b, archived: true }, c)).toBe("sess_c")
    expect(resolveCodexThreadClaim(EXTERNAL, held([b, c], [a]))).toBe("sess_c")
    // `b` restarted `a` with a new conversation: the thread starts at `b`.
    expect(claimOver({ ...a, adapterSessionId: "other" }, b, c)).toBe("sess_c")
  })
  it("stays external when a row in the middle or the first one is no longer held", () => {
    expect(claimOver(a, c)).toBe(EXTERNAL)
    expect(claimOver(b, c)).toBe(EXTERNAL)
  })
  it("stays external unless every replaced process is known to be gone", () => {
    for (const pid of [ALIVE, null, 0, -DEAD]) {
      expect(claimOver(a, { ...b, pid }, c)).toBe(EXTERNAL)
      expect(claimOver(a, { ...b, pid, archived: true }, c)).toBe(EXTERNAL)
      expect(claimOver({ ...a, archived: true, continuedTo: "sess_c", pid }, { ...c, ...restartOf("sess_a") })).toBe(EXTERNAL)
    }
  })
  it("does not take another process that reuses the pid for the replaced one", () => {
    const reused = { pid: ALIVE, pidIdentity: { uptimeSec: Number.MAX_SAFE_INTEGER } }
    expect(claimOver(a, { ...b, ...reused }, c)).toBe("sess_c")
  })
  it("stays external when a thread has two successors, live, ended or archived", () => {
    const left: Row = { ...codex, id: "sess_left", ...restartOf("sess_a") }
    const right: Row = { ...codex, id: "sess_right", ...restartOf("sess_a") }
    for (const continuedTo of ["sess_left", "sess_right"]) {
      const from = { ...a, continuedTo }
      expect(claimOver(from, left, right)).toBe(EXTERNAL)
      expect(claimOver(from, { ...left, status: "killed" }, right)).toBe(EXTERNAL)
      expect(claimOver(from, { ...left, status: "killed", archived: true }, right)).toBe(EXTERNAL)
    }
  })
  it("stays external when a session resumed the thread without being its restart", () => {
    const { restartOf: _none, ...resumed } = c
    expect(claimOver({ ...a, continuedTo: "sess_c" }, { ...resumed, resumedFrom: "sess_a" })).toBe(EXTERNAL)
    expect(claimOver(a, b, resumed)).toBe(EXTERNAL)
    expect(claimOver(a, { ...codex, id: "sess_next" })).toBe(EXTERNAL)
    // Hiding the row it resumed proves nothing more.
    expect(claimOver({ ...b, archived: true }, resumed)).toBe(EXTERNAL)
  })
  it("stays external when the line does not hold every row, or its own links disagree", () => {
    const other: Row = { ...codex, id: "sess_other", status: "killed" }
    // The thread starts at `b`, which restarted another conversation.
    expect(claimOver({ ...a, adapterSessionId: "other" }, b, c, other)).toBe(EXTERNAL)
    expect(claimOver(a, b, { ...c, resumedFrom: "sess_a" })).toBe(EXTERNAL)
  })
  it("stays external when no row or several rows are live", () => {
    expect(claimOver(a, { ...b, continuedTo: undefined })).toBe(EXTERNAL)
    expect(claimOver({ ...a, status: "running" }, { ...b, status: "running" })).toBe(EXTERNAL)
    expect(claimOver(c, { ...b, status: "running" }, a)).toBe(EXTERNAL)
  })
  it("stays external, and returns, when the links form a loop", { timeout: 2_000 }, () => {
    const first: Row = { ...a, ...restartOf("sess_c") }
    expect(claimOver(first, b, { ...c, continuedTo: "sess_a" })).toBe(EXTERNAL)
  })
})

describe("resolveCodexThreadClaim over a real registry", () => {
  const HOUR = 60 * 60_000
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  })

  const agent = (pid: number | null): AgentSessionLike => ({
    sessionId: THREAD,
    ...(pid === null ? {} : { pid }),
    async *send() {
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  })

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "codex-claim-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // 200 newer finished rows fill the hot budget, so any older ended row can go cold.
    const newer = Array.from({ length: 200 }, (_, i) => ({
      id: `sess_newer${i}`, kind: "agent-cli", status: "exited", workspaceSlug: "default", cwd: dir, pid: DEAD,
      startedAt: "2099-01-01T00:00:00.000Z", endedAt: "2099-01-01T00:00:00.000Z",
    }))
    const persistPath = join(dir, "sessions.json")
    writeFileSync(persistPath, JSON.stringify({ sessions: newer }))
    const reg: SessionsRegistry = createSessionsRegistry({ persistPath, transcriptDir: dir, terminalRowSweepMs: 0 })
    cleanups.push(() => reg.shutdown())
    /** A session on the thread. With `from`, an ordinary resume of it, or what a restart of it writes. */
    const start = (pid: number | null, from?: string, how: "restart" | "resume" | "prepared resume" = "resume") => {
      if (from && how === "prepared resume") {
        // A start that prepares a worktree first: the resumed row is only named once the agent answers.
        const pending = reg.spawnAgentPending({ workspaceSlug: "default", cwd: dir, adapterSlug: "codex" })
        pending.resumedFrom = from
        reg.settlePendingAgent(pending.id, { ok: true, agentSession: agent(pid), cwd: dir })
        return pending.id
      }
      return reg.spawnAgent({
        workspaceSlug: "default",
        cwd: dir,
        agentSession: agent(pid),
        adapterSlug: "codex",
        ...(from ? { resumedFrom: from } : {}),
        ...(from && how === "restart" ? { replaces: from } : {}),
      }).id
    }
    const restart = async (id: string, pid: number | null = DEAD) => {
      const { desc } = await restartAgentSession(
        reg,
        async () => ({ commandPreview: "codex", resumable: true, startSession: async () => agent(pid) }) as never,
        reg.get(id)!,
        { forceAgentResume: true },
      )
      expect(desc.id).not.toBe(id)
      return desc.id
    }
    /** The sweep, an hour later: these ended rows go to the cold history. */
    const cool = (...ids: string[]) => {
      expect(reg.compactTerminalRows({ nowMs: Date.now() + HOUR }).demoted).toEqual(expect.arrayContaining(ids))
      for (const id of ids) expect(reg.get(id)).toMatchObject({ cold: true, pid: null })
    }
    const claim = () => resolveCodexThreadClaim(EXTERNAL, reg)
    return { reg, start, restart, cool, claim }
  }

  it("maps the claim to the new session after a restart, and still does once the old row is cold", async () => {
    const { reg, start, restart, cool, claim } = setup()
    const a = start(DEAD)
    expect(claim()).toBe(a)
    reg.kill(a)
    const c = await restart(a)
    expect(reg.get(c)?.restartOf).toBe(a)
    expect(claim()).toBe(c)
    cool(a)
    expect(claim()).toBe(c)
  })
  it.each([["a live", ALIVE], ["no recorded", null]])("stays external while the replaced row has %s process, hot or cold", async (_name, pid) => {
    const { reg, start, restart, cool, claim } = setup()
    const a = start(pid)
    reg.kill(a)
    await restart(a)
    expect(claim()).toBe(EXTERNAL)
    cool(a)
    expect(claim()).toBe(EXTERNAL)
  })
  it("maps the claim to the restart of a row that was already cold", async () => {
    const { reg, start, restart, cool, claim } = setup()
    const a = start(DEAD)
    reg.kill(a)
    cool(a)
    const c = await restart(a)
    expect(reg.get(c)?.restartOf).toBe(a)
    expect(claim()).toBe(c)
  })
  it("reads a cold row that carries only its adapter", async () => {
    const { reg, start, restart, cool, claim } = setup()
    const a = start(ALIVE)
    reg.kill(a)
    await restart(a)
    cool(a)
    delete reg.recordedRows().cold.find((r) => r.id === a)!.harness
    expect(claim()).toBe(EXTERNAL)
  })

  const branches = ["restart", "resume", "prepared resume"] as const
  it.each(branches)("stays external over a cold branch made by a %s whose process is live", async (how) => {
    const { reg, start, restart, cool, claim } = setup()
    const a = start(DEAD)
    reg.kill(a)
    const c = await restart(a)
    const b = start(ALIVE, a, how)
    reg.kill(b)
    cool(a, b)
    expect(reg.get(c)?.status).toBe("running")
    expect(claim()).toBe(EXTERNAL)
  })
  for (const how of branches) {
    for (const when of ["before", "after"] as const) {
      for (const first of ["listed", "archived", "cold"] as const) {
        it(`stays external after a branch made by a ${how} ${when} the live session is deleted, the first row being ${first}`, async () => {
          const { reg, start, restart, cool, claim } = setup()
          const a = start(DEAD)
          reg.kill(a)
          const branch = () => {
            const b = start(ALIVE, a, how)
            reg.kill(b)
            expect(reg.forgetSession(b)).toBe("forgotten")
          }
          // A cold first row is already cold when the branch is made.
          if (when === "before") {
            if (first === "cold") cool(a)
            branch()
          }
          await restart(a)
          if (first === "cold") cool(a)
          if (when === "after") branch()
          if (first === "archived") reg.archiveSession(a)
          expect(claim()).toBe(EXTERNAL)
        })
      }
    }
  }
  it("stays external when the restarted session was not the first one of the thread", async () => {
    const { reg, start, restart, cool, claim } = setup()
    const original = start(DEAD)
    reg.kill(original)
    // Resumed from the bare thread: nothing links it to the first session.
    const root = start(DEAD)
    reg.kill(root)
    await restart(root)
    cool(original)
    expect(claim()).toBe(EXTERNAL)
  })
})
