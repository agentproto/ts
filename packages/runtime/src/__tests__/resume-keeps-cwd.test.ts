/**
 * A resume (`agent_start { resumeSessionId }`) that names no `cwd` starts in
 * the folder of the session it resumes, not in the active workspace. An
 * explicit `cwd` still wins, and a folder that is gone is refused by name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../sessions/sessions.js"
import { spawnAgentSession, type SpawnAgentSessionDeps, type SpawnAgentSessionInput } from "../spawn/session-spawn.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

let tmp: string
let active: string
let origin: string
let starts: Array<{ cwd?: string; resumeSessionId?: string }>
let registry: SessionsRegistry
let counter = 0

const fakeSession = (): AgentSessionLike => ({
  sessionId: `native_${counter++}`,
  async *send(): AsyncIterable<AgentStreamEvent> {
    return
  },
  async cancel() {},
  async close() {},
})

const resolveAgentAdapter: AgentAdapterResolver = async () => ({
  commandPreview: "mock-adapter",
  async startSession(opts) {
    starts.push(opts)
    return fakeSession()
  },
})

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "resume-cwd-")))
  active = join(tmp, "active")
  origin = join(tmp, "origin")
  const home = join(tmp, "home")
  for (const dir of [active, origin, home]) mkdirSync(dir)
  vi.stubEnv("HOME", tmp)
  vi.stubEnv("AGENTPROTO_HOME", home)
  writeFileSync(
    join(home, "workspaces.json"),
    JSON.stringify({ version: 1, active: "active", workspaces: [{ slug: "active", path: active, addedAt: "2026-01-01T00:00:00.000Z" }] }),
  )
  starts = []
  registry = createSessionsRegistry({ persist: false })
})
afterEach(() => {
  registry.shutdown()
  vi.unstubAllEnvs()
  rmSync(tmp, { recursive: true, force: true })
})

function endedSession(extra: { adapterSlug?: string } = {}) {
  const prev = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: origin,
    agentSession: fakeSession(),
    adapterSlug: "mock-adapter",
    ...extra,
  })
  registry.kill(prev.id)
  return prev
}

const resume = (input: Partial<SpawnAgentSessionInput>, deps: Partial<SpawnAgentSessionDeps> = {}) =>
  spawnAgentSession({ registry, resolveAgentAdapter, ...deps }, { adapter: "mock-adapter", ...input } as SpawnAgentSessionInput)

describe("resumeSessionId without cwd", () => {
  it.each(["session id", "adapter conversation id"])("keeps the original folder, resumed by %s", async kind => {
    const prev = endedSession()
    const result = await resume({ resumeSessionId: kind === "session id" ? prev.id : prev.adapterSessionId! })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: origin, continuedFrom: prev.id } })
    expect(starts).toMatchObject([{ cwd: origin, resumeSessionId: prev.adapterSessionId }])
  })

  it("keeps the original folder after a daemon restart", async () => {
    const persistPath = join(tmp, "sessions.json")
    registry.shutdown()
    registry = createSessionsRegistry({ persistPath })
    const prev = endedSession()
    registry.shutdown()
    registry = createSessionsRegistry({ persistPath })
    const result = await resume({ resumeSessionId: prev.adapterSessionId! })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: origin, continuedFrom: prev.id } })
  })

  it("keeps the original folder when only a workspaceSlug is given", async () => {
    const prev = endedSession()
    const result = await resume({ resumeSessionId: prev.id, workspaceSlug: "active" })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: origin } })
  })

  it("lets an explicit cwd win", async () => {
    const prev = endedSession()
    const elsewhere = join(tmp, "elsewhere")
    mkdirSync(elsewhere)
    const result = await resume({ resumeSessionId: prev.id, cwd: elsewhere })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: elsewhere } })
  })

  it("refuses, naming the folder, when the original folder is gone", async () => {
    const prev = endedSession()
    rmSync(origin, { recursive: true })
    const result = await resume({ resumeSessionId: prev.id })
    expect(result).toMatchObject({ ok: false, code: "resume_cwd_missing", details: { cwd: origin, sessionId: prev.id } })
    if (!result.ok) expect(result.message).toContain(origin)
    expect(starts).toEqual([])

    // The way out the message names.
    expect(await resume({ resumeSessionId: prev.id, cwd: active })).toMatchObject({ ok: true, descriptor: { cwd: active } })
  })

  it("still uses the active workspace when no session on this daemon matches", async () => {
    endedSession({ adapterSlug: "other-adapter" }).adapterSessionId = "shared-id"
    const result = await resume({ resumeSessionId: "shared-id" })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: active } })
  })

  it("finds an archived session by its adapter conversation id", async () => {
    const prev = endedSession()
    registry.archiveSession(prev.id)
    const result = await resume({ resumeSessionId: prev.adapterSessionId! })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: origin, resumedFrom: prev.id } })
  })

  it("finds a session moved to cold history by its adapter conversation id", async () => {
    registry.shutdown()
    registry = createSessionsRegistry({ persistPath: join(tmp, "sessions.json"), terminalRowSweepMs: 0 })
    const prev = endedSession()
    registry.get(prev.id)!.startedAt = "2026-01-01T00:00:00.000Z"
    // Newer finished rows fill the hot budget (200), so the sweep parks `prev`.
    for (let i = 0; i < 200; i++) endedSession()
    registry.compactTerminalRows({ nowMs: Date.now() + 24 * 60 * 60_000 })
    expect(registry.get(prev.id)?.cold).toBe(true)
    const result = await resume({ resumeSessionId: prev.adapterSessionId! })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: origin, resumedFrom: prev.id } })
  })

  it.each([
    ["belongs to another adapter", { adapterSlug: "other-adapter" }],
    ["has no recorded conversation", { adapterSessionId: undefined }],
  ])("ignores the folder of a session that %s, even when it is gone", async (_why, patch) => {
    const prev = endedSession()
    Object.assign(registry.get(prev.id)!, patch)
    rmSync(origin, { recursive: true })
    const result = await resume({ resumeSessionId: prev.id })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: active } })
    expect(starts[0]?.resumeSessionId).toBeUndefined()
  })

  // Root reads through any mode, so there is nothing to observe there.
  it.skipIf(process.getuid?.() === 0)("refuses a folder that cannot be read (EACCES)", async () => {
    const prev = endedSession()
    const closed = join(tmp, "closed")
    mkdirSync(join(closed, "sub"), { recursive: true })
    registry.get(prev.id)!.cwd = join(closed, "sub")
    chmodSync(closed, 0o000)
    try {
      const result = await resume({ resumeSessionId: prev.id })
      expect(result).toMatchObject({ ok: false, code: "resume_cwd_missing" })
    } finally {
      chmodSync(closed, 0o700)
    }
  })

  it.each([
    ["on request", { worktree: true }, "on-request"],
    ["by policy", {}, "always"],
  ] as const)("cuts no worktree %s when neither cwd nor workspaceSlug is given", async (_how, input, mode) => {
    const prev = endedSession()
    const provisionWorktree = vi.fn()
    const result = await resume({ resumeSessionId: prev.id, ...input }, { resolveWorktreeIsolation: async () => mode, provisionWorktree })
    expect(result).toMatchObject({ ok: false, code: "worktree_requires_explicit_repo" })
    expect(provisionWorktree).not.toHaveBeenCalled()
  })

  it("cuts the worktree from the original folder when only a workspaceSlug is given", async () => {
    const prev = endedSession()
    const provisionWorktree = vi.fn(async () => ({ isolated: false as const, reason: "not-a-git-repo" as const }))
    await resume(
      { resumeSessionId: prev.id, workspaceSlug: "active", worktree: { async: false } },
      { resolveWorktreeIsolation: async () => "on-request", provisionWorktree },
    )
    expect(provisionWorktree).toHaveBeenCalledWith(expect.objectContaining({ cwd: origin }))
  })

  it("does not read the in-box folder of a sandbox session as a host folder", async () => {
    const prev = endedSession()
    Object.assign(registry.get(prev.id)!, { remote: true, cwd: "/home/box/repo" })
    const result = await resume({ resumeSessionId: prev.id })
    expect(result).toMatchObject({ ok: true, descriptor: { cwd: active } })
  })
})
