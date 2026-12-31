import { beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  SessionMigrateError,
  assessMigration,
  isRemoteDelivered,
  migrateSandboxSession,
  restoreSnapshotFor,
  summarizeMigration,
  type SessionMigrateDeps,
} from "../lifecycle/migrate.js"
import { runSandboxDelivery, type SandboxDeliveryRecord } from "../sandbox/delivery.js"
import type { SandboxExecOpts, SandboxExecResult } from "@agentproto/sandbox"
import type { SessionDescriptor } from "../sessions/sessions.js"
import { resolveTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { WorkspacesConfig } from "../config/workspaces-config.js"
import { FREE_MODEL } from "./helpers/catalog-models.js"

vi.mock("../spawn/session-spawn.js", async importOriginal => {
  const mod = await importOriginal<typeof import("../spawn/session-spawn.js")>()
  return { ...mod, spawnAgentSession: vi.fn() }
})

import { spawnAgentSession } from "../spawn/session-spawn.js"

const SHA = "a".repeat(40)

const record = (over: Partial<SandboxDeliveryRecord> = {}): SandboxDeliveryRecord => ({
  at: "2026-10-13T10:00:00.000Z",
  branch: "wt/feat",
  baseSha: "b".repeat(40),
  ahead: 1,
  uncommittedFiles: 2,
  mode: "checkpoint",
  push: { status: "pushed" },
  checkpoint: { status: "pushed", ref: "agentproto-checkpoint/wt/feat", sha: SHA },
  key: "k1",
  bundle: { status: "skipped" },
  ...over,
})

// Unique id per call: continue-fresh is memoised per source id.
let prevSeq = 0
const makePrev = (over: Partial<SessionDescriptor> = {}): SessionDescriptor =>
  ({
    id: `sess_old_${++prevSeq}`,
    kind: "agent-cli",
    remote: true,
    workspaceSlug: "repo",
    command: "sandbox:e2b → claude-code",
    pid: 0,
    status: "running",
    startedAt: new Date().toISOString(),
    adapterSlug: "claude-code",
    harness: "claude-code",
    model: "claude-sonnet-5",
    posture: "default",
    contextProfile: "full",
    sandboxId: "box_old",
    sandboxProvider: "e2b",
    sandboxDeliveryTarget: { checkoutDir: "/home/user/repo", branch: "wt/feat", baseSha: "b".repeat(40) },
    sandboxCheckpoint: record(),
    contextContinuity: {
      mode: "auto",
      warnAtPct: 55,
      compactAtPct: 65,
      continueFreshAtPct: 75,
      hardStopAtPct: 90,
      goal: true,
      plan: true,
      decisions: true,
      changedFiles: true,
      gitStatus: true,
      tests: true,
      errors: true,
      risks: true,
      nextStep: true,
      config: true,
      label: "auto",
    },
    ...over,
  }) as SessionDescriptor

const WORKSPACE = { slug: "repo", remote: { url: "https://github.com/acme/repo.git" } }
const workspaces: WorkspacesConfig = {
  workspaces: [{ slug: "repo", path: "/tmp/repo", remote: WORKSPACE.remote }],
} as unknown as WorkspacesConfig

describe("isRemoteDelivered / restoreSnapshotFor", () => {
  it("accepts only a state that reached the remote (a bundle alone is not enough)", () => {
    expect(isRemoteDelivered(record())).toBe(true)
    expect(isRemoteDelivered(record({ unchanged: true }))).toBe(true)
    expect(isRemoteDelivered(record({ unchanged: true, checkpoint: undefined, key: undefined }))).toBe(false)
    expect(isRemoteDelivered(record({ unchanged: true, checkpoint: undefined }))).toBe(false)
    expect(isRemoteDelivered(record({ unchanged: true, checkpoint: undefined, uncommittedFiles: 0 }))).toBe(true)
    expect(isRemoteDelivered(record({ push: { status: "failed" } }))).toBe(false)
    expect(isRemoteDelivered(record({ ahead: 0, push: { status: "skipped" } }))).toBe(true)
    expect(isRemoteDelivered(record({ checkpoint: { status: "failed", ref: "x" } }))).toBe(false)
    expect(isRemoteDelivered(record({ checkpoint: undefined, uncommittedFiles: 2 }))).toBe(false)
    expect(isRemoteDelivered(record({ checkpoint: { status: "skipped", ref: "x" }, uncommittedFiles: 2 }))).toBe(false)
    expect(isRemoteDelivered(record({ key: undefined }))).toBe(false)
    expect(isRemoteDelivered(record({ push: { status: "failed" }, bundle: { status: "saved", path: "/x.bundle" } }))).toBe(
      false,
    )
  })

  it("pins the pushed snapshot sha, 'none' for a clean checkout, 'any' otherwise", () => {
    expect(restoreSnapshotFor(record())).toEqual({ sha: SHA })
    expect(restoreSnapshotFor(record({ unchanged: true }))).toEqual({ sha: SHA })
    expect(restoreSnapshotFor(record({ checkpoint: undefined, uncommittedFiles: 0 }))).toBe("none")
    expect(restoreSnapshotFor(record({ checkpoint: undefined, uncommittedFiles: undefined }))).toBe("any")
    expect(restoreSnapshotFor(record({ unchanged: true, checkpoint: undefined }))).toBe("any")
  })
})

describe("assessMigration", () => {
  const code = (r: ReturnType<typeof assessMigration>) => (r.ok ? "ok" : r.error.code)

  it("plans a live sandbox session with its recorded checkpoint", () => {
    const r = assessMigration(makePrev(), WORKSPACE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan).toMatchObject({ branch: "wt/feat", providerSlug: "e2b", live: true })
    expect(r.plan.recorded?.checkpoint?.sha).toBe(SHA)
  })

  it("refuses a session that is not a sandbox session", () => {
    const r = assessMigration(makePrev({ remote: undefined }), WORKSPACE)
    expect(code(r)).toBe("not_sandbox_session")
    expect(!r.ok && r.error.message).toMatch(/does not run in a sandbox/)
    expect(code(assessMigration(makePrev({ kind: "terminal" } as never), WORKSPACE))).toBe("not_sandbox_session")
  })

  it("refuses device sandboxes", () => {
    expect(code(assessMigration(makePrev({ sandboxProvider: "device:mac" }), WORKSPACE))).toBe("unsupported_sandbox")
    expect(code(assessMigration(makePrev({ hostSessionId: "host_1" }), WORKSPACE))).toBe("unsupported_sandbox")
  })

  it("refuses a box without a work branch", () => {
    expect(code(assessMigration(makePrev({ sandboxDeliveryTarget: undefined }), WORKSPACE))).toBe("no_work_branch")
  })

  it("refuses when the workspace has no remote (or is unknown)", () => {
    const r = assessMigration(makePrev(), { slug: "repo" })
    expect(code(r)).toBe("no_workspace_remote")
    expect(!r.ok && r.error.message).toMatch(/workspace remote set/)
    expect(code(assessMigration(makePrev(), undefined))).toBe("no_workspace_remote")
  })

  it("refuses a dead box with no recorded checkpoint, but allows a live one", () => {
    const base = { sandboxCheckpoint: undefined, sandboxDelivery: undefined }
    expect(code(assessMigration(makePrev({ ...base, status: "exited" }), WORKSPACE))).toBe("no_checkpoint")
    expect(code(assessMigration(makePrev({ ...base, status: "running" }), WORKSPACE))).toBe("ok")
  })

  it("refuses a session without a continuity policy", () => {
    expect(code(assessMigration(makePrev({ contextContinuity: undefined }), WORKSPACE))).toBe("no_context_continuity")
  })

  it("prefers the most recent of the periodic checkpoint and the teardown delivery", () => {
    const newer = record({ at: "2026-10-13T11:00:00.000Z", mode: undefined, checkpoint: undefined, uncommittedFiles: 0 })
    const r = assessMigration(makePrev({ sandboxDelivery: newer }), WORKSPACE)
    expect(r.ok && r.plan.recorded).toBe(newer)
  })
})

describe("migrateSandboxSession", () => {
  let baseDir: string
  let kill: ReturnType<typeof vi.fn>
  let recordSandboxCheckpoint: ReturnType<typeof vi.fn>
  let finalCheckpoint: ReturnType<typeof vi.fn>
  let prevRow: SessionDescriptor

  const deps = (): SessionMigrateDeps =>
    ({
      registry: {
        get: vi.fn(() => prevRow),
        markRetired: vi.fn((id: string, o?: { continuedTo?: string }) => {
          if (o?.continuedTo) prevRow.continuedTo = o.continuedTo
          return prevRow
        }),
        kill,
        recordSandboxCheckpoint,
      },
      resolveAgentAdapter: vi.fn(),
      loadWorkspaces: async () => workspaces,
      loadDefaultsConfig: async () => undefined,
      finalCheckpoint,
    }) as unknown as SessionMigrateDeps

  const spawnOk = () =>
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new", sandboxId: "box_new", sandboxProvider: "e2b" } as SessionDescriptor,
    })

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "migrate-"))
    prevRow = makePrev()
    kill = vi.fn(() => true)
    recordSandboxCheckpoint = vi.fn()
    finalCheckpoint = vi.fn(async () => record({ at: "2026-10-13T12:00:00.000Z" }))
    vi.mocked(spawnAgentSession).mockReset()
    spawnOk()
    return () => rmSync(baseDir, { recursive: true, force: true })
  })

  it("takes a final checkpoint of the live box, boots a new box on the same branch and kills the old one", async () => {
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })

    expect(finalCheckpoint).toHaveBeenCalledOnce()
    expect(finalCheckpoint.mock.calls[0]?.[0]).toMatchObject({ branch: "wt/feat" })
    expect(recordSandboxCheckpoint).toHaveBeenCalledWith(prevRow.id, expect.objectContaining({ key: "k1" }), expect.any(String))

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input).toMatchObject({
      sandbox: "e2b",
      workspaceSlug: "repo",
      worktree: { slug: "feat" },
      adapter: "claude-code",
      model: "claude-sonnet-5",
      sandboxCheckpointRestore: { sha: SHA },
    })
    expect(input.cwd).toBeUndefined()
    expect(input.prompt).toContain("[continued session")
    expect(input.prompt).toContain("Sandbox migrated")
    expect(input.prompt).toContain("agentproto-checkpoint/wt/feat")
    expect(input.turnRetry).toBeUndefined()

    expect(kill).toHaveBeenCalledWith(prevRow.id, "SIGTERM", "restarted")
    expect(result).toMatchObject({ ok: true, migratedFrom: prevRow.id, oldSessionKilled: true })
    expect(result.restore).toMatchObject({ source: "live", snapshot: { sha: SHA }, branch: "wt/feat" })
    expect(prevRow.continuedTo).toBe("sess_new")

    expect(summarizeMigration(result)).toMatchObject({
      migratedFrom: prevRow.id,
      migratedTo: "sess_new",
      sandboxId: "box_new",
      branch: "wt/feat",
      restore: { source: "live", snapshot: SHA },
      oldSessionKilled: true,
    })
  })

  it("carries the turnRetry policy onto the migrated session (as a restart does)", async () => {
    prevRow = makePrev({
      turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit", "upstream-5xx"], action: "migrate", maxMigrations: 3 }),
    })
    await migrateSandboxSession(deps(), prevRow, { baseDir })

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.turnRetry).toEqual(prevRow.turnRetry)
    expect(input.turnRetry).toMatchObject({ on: ["rate-limit", "upstream-5xx"], action: "migrate", maxMigrations: 3 })
  })

  it("re-places a ladder-placed session from rung 1 and drops the top-level sandbox and preflight", async () => {
    const ladder = [
      { sandbox: "e2b", model: "m1", preflight: ["model-answers"] },
      { sandbox: "local", model: "m2" },
    ]
    prevRow = makePrev({
      preflight: ["model-answers"],
      placement: { rung: 1, ladder, attempts: [] },
    })
    await migrateSandboxSession(deps(), prevRow, { baseDir })

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.placement).toEqual({ ladder })
    expect(input.sandbox).toBeUndefined()
    expect(input.preflight).toBeUndefined()
  })

  it("forwards the recorded preflight onto a plain sandbox migration", async () => {
    prevRow = makePrev({ preflight: ["model-answers"] })
    await migrateSandboxSession(deps(), prevRow, { baseDir })

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.sandbox).toBe("e2b")
    expect(input.preflight).toEqual(["model-answers"])
    expect(input.placement).toBeUndefined()
  })

  it("an explicit target sandbox leaves the ladder", async () => {
    prevRow = makePrev({
      placement: { rung: 0, ladder: [{ sandbox: "e2b" }, { sandbox: "local" }], attempts: [] },
    })
    await migrateSandboxSession(deps(), prevRow, { baseDir, sandbox: "daytona" })

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.sandbox).toBe("daytona")
    expect(input.placement).toBeUndefined()
  })

  it("falls back to the recorded checkpoint when the old box is dead", async () => {
    finalCheckpoint.mockRejectedValue(new Error("sandbox gone"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })
    warn.mockRestore()
    expect(result.restore.source).toBe("recorded")
    expect(result.restore.snapshot).toEqual({ sha: SHA })
    expect(vi.mocked(spawnAgentSession).mock.calls[0]![1].sandboxCheckpointRestore).toEqual({ sha: SHA })
  })

  it("does not touch the box of a session that already ended, and does not kill it", async () => {
    prevRow = makePrev({ status: "exited" })
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })
    expect(finalCheckpoint).not.toHaveBeenCalled()
    expect(result.restore.source).toBe("recorded")
    expect(kill).not.toHaveBeenCalled()
    expect(result.oldSessionKilled).toBe(false)
  })

  it("honours skipFinalCheckpoint", async () => {
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir, skipFinalCheckpoint: true })
    expect(finalCheckpoint).not.toHaveBeenCalled()
    expect(result.restore.source).toBe("recorded")
  })

  it("overrides sandbox provider, model and profile for the new box", async () => {
    await migrateSandboxSession(deps(), prevRow, {
      baseDir,
      sandbox: "daytona",
      model: "claude-opus-5-5",
      access: { profileRef: "work" },
    })
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input).toMatchObject({ sandbox: "daytona", model: "claude-opus-5-5", access: { profileRef: "work" } })
  })

  it("session_migrate accepts a slot access override (handed to the spawn, which resolves it)", async () => {
    await migrateSandboxSession(deps(), prevRow, { baseDir, access: { profileRef: "slot:claude-primary" } })
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.access).toEqual({ profileRef: "slot:claude-primary" })
  })

  it("a free preset lands the new box on another configured free account", async () => {
    prevRow = makePrev({
      model: FREE_MODEL,
      accessProfile: { profileRef: "free-a" } as SessionDescriptor["accessProfile"],
      accessSlot: "free-accounts",
    })
    await migrateSandboxSession(
      {
        ...deps(),
        loadAccountSlots: async () => ({ "free-accounts": ["free-a", "free-b"] }),
        // Both members exist and are enabled in the profile store.
        getAuthProfile: async () => ({}),
      } as SessionMigrateDeps,
      prevRow,
      { baseDir },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    // The old box was capped on free-a; the replacement bills free-b, and keeps
    // the slot so a SECOND migration can still iterate its members.
    expect(input.access).toEqual({ profileRef: "free-b" })
    expect((input as { accessSlot?: string }).accessSlot).toBe("free-accounts")
  })

  it("skips a slot member the slot itself could not bill (disabled, model not allowed, exhausted)", async () => {
    prevRow = makePrev({
      model: FREE_MODEL,
      accessProfile: { profileRef: "free-a" } as SessionDescriptor["accessProfile"],
      accessSlot: "free-accounts",
    })
    await migrateSandboxSession(
      {
        ...deps(),
        loadAccountSlots: async () => ({ "free-accounts": ["free-a", "free-disabled", "free-other-model", "free-spent", "free-ok"] }),
        getAuthProfile: async (id: string) =>
          id === "free-disabled"
            ? { disabled: true }
            : id === "free-other-model"
              ? { models: { mode: "allow" as const, ids: ["some-other-model"] } }
              : {},
        accountHealth: {
          get: async (id: string) =>
            id === "free-spent" ? { profileRef: id, state: "exhausted" as const } : undefined,
        },
      } as unknown as SessionMigrateDeps,
      prevRow,
      { baseDir },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    // Only the one member that exists, is enabled, allows the model and is healthy.
    expect(input.access).toEqual({ profileRef: "free-ok" })
  })

  it("reads the free-account fallback overlay, and judges 'free' on the model the migration will run", async () => {
    const resolvable = { ...deps(), getAuthProfile: async () => ({}) } as unknown as SessionMigrateDeps
    prevRow = makePrev({
      model: "claude-sonnet-5",
      accessProfile: { profileRef: "paid-a" } as SessionDescriptor["accessProfile"],
      turnRetry: { action: "migrate", fallback: [{ access: { profileRef: "free-b" } }] } as never,
    })
    await migrateSandboxSession(resolvable, prevRow, { baseDir, model: FREE_MODEL })
    const [, freeInput] = vi.mocked(spawnAgentSession).mock.calls[0]!
    // The OVERRIDE is the free preset, so the fallback free account is chosen.
    expect(freeInput.access).toEqual({ profileRef: "free-b" })

    vi.mocked(spawnAgentSession).mockClear()
    prevRow = makePrev({
      model: FREE_MODEL,
      accessProfile: { profileRef: "free-a" } as SessionDescriptor["accessProfile"],
      turnRetry: { action: "migrate", fallback: [{ access: { profileRef: "free-b" } }] } as never,
    })
    await migrateSandboxSession(resolvable, prevRow, { baseDir, model: "claude-sonnet-5" })
    const [, paidInput] = vi.mocked(spawnAgentSession).mock.calls[0]!
    // A paid override keeps the account the session already bills.
    expect(paidInput.access).toEqual({ profileRef: "free-a" })
  })

  it("an explicit access override wins over the free-account choice", async () => {
    prevRow = makePrev({
      model: FREE_MODEL,
      accessProfile: { profileRef: "free-a" } as SessionDescriptor["accessProfile"],
      accessSlot: "free-accounts",
    })
    await migrateSandboxSession(
      {
        ...deps(),
        loadAccountSlots: async () => ({ "free-accounts": ["free-a", "free-b"] }),
      } as SessionMigrateDeps,
      prevRow,
      { baseDir, access: { profileRef: "work" } },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.access).toEqual({ profileRef: "work" })
  })

  it("a paid model keeps no access override", async () => {
    prevRow = makePrev({
      accessProfile: { profileRef: "paid-a" } as SessionDescriptor["accessProfile"],
      accessSlot: "paid-accounts",
    })
    await migrateSandboxSession(
      {
        ...deps(),
        loadAccountSlots: async () => ({ "paid-accounts": ["paid-a", "paid-b"] }),
      } as SessionMigrateDeps,
      prevRow,
      { baseDir },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    // It stays on the account it was already billing, never the slot's next.
    expect(input.access).toEqual({ profileRef: "paid-a" })
  })

  it("restores 'none' for a clean final checkpoint", async () => {
    finalCheckpoint.mockResolvedValue(record({ checkpoint: undefined, uncommittedFiles: 0 }))
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })
    expect(result.restore.snapshot).toBe("none")
    expect(vi.mocked(spawnAgentSession).mock.calls[0]![1].sandboxCheckpointRestore).toBe("none")
  })

  it("leaves the old session alone when the new box's spawn is refused", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: false,
      code: "sandbox_unavailable",
      message: "no quota",
    } as never)
    await expect(migrateSandboxSession(deps(), prevRow, { baseDir })).rejects.toMatchObject({
      name: "ContinueFreshSpawnError",
    })
    expect(kill).not.toHaveBeenCalled()
    expect(prevRow.continuedTo).toBeUndefined()
  })

  it("fails with checkpoint_not_delivered (and spawns nothing) when the push never reached the remote", async () => {
    const bad = record({
      push: { status: "failed", detail: "auth" },
      bundle: { status: "saved", path: "/tmp/x.bundle" },
    })
    finalCheckpoint.mockResolvedValue(bad)
    prevRow = makePrev({ sandboxCheckpoint: bad })
    const err = await migrateSandboxSession(deps(), prevRow, { baseDir }).catch(e => e)
    expect(err).toBeInstanceOf(SessionMigrateError)
    expect(err.code).toBe("checkpoint_not_delivered")
    expect(err.message).toContain("/tmp/x.bundle")
    expect(spawnAgentSession).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it("uses the recorded checkpoint when the final one cannot be pushed", async () => {
    finalCheckpoint.mockResolvedValue(record({ push: { status: "failed" } }))
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })
    expect(result.restore.source).toBe("recorded")
  })

  it("refuses when the latest checkpoint reports uncommitted files not delivered, names them and keeps the old box", async () => {
    const bad = record({
      checkpoint: {
        status: "skipped",
        ref: "agentproto-checkpoint/wt/feat",
        detail: "checkpoint-push-withheld: repository visibility is public; the snapshot was not pushed to the remote",
      },
      uncommittedFiles: 2,
      uncommittedPaths: ["src/a.ts", "notes.md"],
      bundle: { status: "skipped", detail: "provider cannot download files from the box" },
      patch: {
        status: "skipped",
        detail: "provider cannot download files from the box; no private patch was saved on the host",
      },
    })
    finalCheckpoint.mockResolvedValue(bad)
    prevRow = makePrev({ sandboxCheckpoint: bad })
    const err = await migrateSandboxSession(deps(), prevRow, { baseDir }).catch(e => e)
    expect(err).toBeInstanceOf(SessionMigrateError)
    expect(err.code).toBe("uncommitted_not_delivered")
    expect(err.message).toContain("src/a.ts")
    expect(err.message).toContain("notes.md")
    expect(err.message).toContain("--discard-uncommitted")
    expect(err.message).toContain("No private copy")
    expect(err.details).toMatchObject({ uncommittedFiles: 2, files: ["src/a.ts", "notes.md"] })
    expect(spawnAgentSession).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it("migrates from an unchanged checkpoint that retained a pushed snapshot", async () => {
    prevRow = makePrev({ status: "exited", sandboxCheckpoint: record({ unchanged: true }) })
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir })
    expect(result.restore).toMatchObject({ source: "recorded", snapshot: { sha: SHA } })
  })

  it("refuses a recorded unchanged checkpoint that retained a withheld snapshot, even with a host patch", async () => {
    const target = { checkoutDir: "/home/user/repo", branch: "wt/feat", baseSha: "b".repeat(40) }
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) {
        return {
          exitCode: 0,
          stdout:
            `ahead=1\nuncommitted=2\nuncommitted-file=src/a.ts\nuncommitted-file=notes.md\n` +
            `head=${"c".repeat(40)}\nsnapshot=${"d".repeat(40)}\ntree=${"e".repeat(40)}\n`,
          stderr: "",
          durationMs: 1,
        }
      }
      if (o.command.includes("refs/agentproto/checkpoint:")) {
        return { exitCode: 0, stdout: "checkpoint-push-withheld: repository visibility is public\n", stderr: "", durationMs: 1 }
      }
      if (o.command.includes(" push ")) return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 }
      if (o.command.includes("diff --binary")) return { exitCode: 0, stdout: "12\n", stderr: "", durationMs: 1 }
      if (o.command.includes("bundle create")) return { exitCode: 0, stdout: "12\n", stderr: "", durationMs: 1 }
      return { exitCode: 1, stdout: "", stderr: "unexpected command", durationMs: 1 }
    }
    const delivery = {
      exec,
      readFile: async () => new Uint8Array(12),
      target,
      outDir: baseDir,
      mode: "checkpoint" as const,
      checkpointPush: "always" as const,
    }
    const first = await runSandboxDelivery(delivery)
    expect(first.checkpoint?.status).toBe("skipped")
    expect(first.patch?.status).toBe("saved")
    const patchPath = first.patch?.path
    expect(patchPath).toBeTruthy()
    const unchanged = await runSandboxDelivery({ ...delivery, previousKey: first.key, previousRecord: first })
    expect(unchanged).toMatchObject({ unchanged: true, uncommittedFiles: 2 })
    expect(unchanged.checkpoint?.status).toBe("skipped")

    prevRow = makePrev({ status: "exited", sandboxDelivery: undefined, sandboxCheckpoint: unchanged })
    const err = await migrateSandboxSession(deps(), prevRow, { baseDir }).catch(e => e)
    expect(err).toBeInstanceOf(SessionMigrateError)
    expect(err.code).toBe("uncommitted_not_delivered")
    expect(err.message).toContain("src/a.ts")
    expect(err.message).toContain(patchPath)
    expect(err.details).toMatchObject({
      uncommittedFiles: 2,
      files: ["src/a.ts", "notes.md"],
      patch: patchPath,
    })
    expect(spawnAgentSession).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it("does not fall back to an older delivered checkpoint while newer uncommitted work was not delivered", async () => {
    const older = record({ at: "2026-10-13T10:00:00.000Z" })
    const newer = record({
      at: "2026-10-13T12:00:00.000Z",
      checkpoint: { status: "skipped", ref: "agentproto-checkpoint/wt/feat" },
      uncommittedFiles: 1,
      uncommittedPaths: ["lost.txt"],
      patch: { status: "saved", path: "/tmp/private/lost.patch", bytes: 12 },
    })
    prevRow = makePrev({ sandboxCheckpoint: older })
    finalCheckpoint.mockResolvedValue(newer)
    const err = await migrateSandboxSession(deps(), prevRow, { baseDir }).catch(e => e)
    expect(err.code).toBe("uncommitted_not_delivered")
    expect(err.message).toContain("lost.txt")
    expect(err.message).toContain("/tmp/private/lost.patch")
    expect(err.details).toMatchObject({ patch: "/tmp/private/lost.patch" })
    expect(spawnAgentSession).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it("migrates without the uncommitted work when discardUncommitted is set, and kills the old box only after spawn", async () => {
    const bad = record({
      checkpoint: { status: "skipped", ref: "agentproto-checkpoint/wt/feat" },
      uncommittedFiles: 2,
      uncommittedPaths: ["src/a.ts", "notes.md"],
      patch: { status: "saved", path: "/tmp/private/p.patch", bytes: 9 },
    })
    finalCheckpoint.mockResolvedValue(bad)
    prevRow = makePrev({ sandboxCheckpoint: bad })
    const result = await migrateSandboxSession(deps(), prevRow, { baseDir, discardUncommitted: true })
    expect(result.restore).toMatchObject({ source: "live", snapshot: "none" })
    expect(vi.mocked(spawnAgentSession).mock.calls[0]![1].sandboxCheckpointRestore).toBe("none")
    expect(summarizeMigration(result).restore).toMatchObject({ snapshot: "none", uncommittedFiles: 0 })
    expect(kill).toHaveBeenCalledWith(prevRow.id, "SIGTERM", "restarted")
  })

  it("discardUncommitted still refuses when the commits themselves never reached the remote", async () => {
    const bad = record({
      push: { status: "failed", detail: "denied" },
      checkpoint: { status: "skipped", ref: "agentproto-checkpoint/wt/feat" },
      uncommittedFiles: 1,
      uncommittedPaths: ["a.txt"],
    })
    finalCheckpoint.mockResolvedValue(bad)
    prevRow = makePrev({ sandboxCheckpoint: bad })
    const err = await migrateSandboxSession(deps(), prevRow, { baseDir, discardUncommitted: true }).catch(e => e)
    expect(err.code).toBe("checkpoint_not_delivered")
    expect(spawnAgentSession).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it("fails with no_checkpoint when a live box cannot checkpoint and nothing was recorded", async () => {
    prevRow = makePrev({ sandboxCheckpoint: undefined })
    finalCheckpoint.mockResolvedValue(undefined)
    await expect(migrateSandboxSession(deps(), prevRow, { baseDir })).rejects.toMatchObject({ code: "no_checkpoint" })
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })

  it("surfaces pre-flight errors before any side effect", async () => {
    await expect(
      migrateSandboxSession(deps(), makePrev({ remote: undefined }), { baseDir }),
    ).rejects.toMatchObject({ code: "not_sandbox_session" })
    const noRemote = { ...deps(), loadWorkspaces: async () => ({ workspaces: [{ slug: "repo", path: "/tmp/repo" }] }) as never }
    await expect(migrateSandboxSession(noRemote, prevRow, { baseDir })).rejects.toMatchObject({
      code: "no_workspace_remote",
    })
    expect(finalCheckpoint).not.toHaveBeenCalled()
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })
})
