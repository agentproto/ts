/**
 * App routines: an installed app's APP.md `routines:` are registered by the
 * routine registrar as the app's own routines (host id `<appId>/<id>`),
 * disabled until a person enables them, and removed with the app. A workspace
 * pass never prunes them and an app pass never prunes the workspace's.
 */

import { describe, it, expect, afterEach, vi } from "vitest"
import { join } from "node:path"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { createAppRegistry } from "../apps/registry.js"
import { scanDaemonWorkflows } from "../workflows/sources.js"
import { performInstall } from "../apps/tools.js"
import type { CronScheduler, CronJob } from "../automation/cron-scheduler.js"
import { createRoutineRegistrar, routineTargetToToolCall, type AppRoutineSource } from "../automation/routine-registrar.js"

function makeFakeCronScheduler(): CronScheduler {
  const jobs = new Map<string, CronJob>()
  let counter = 0
  return {
    async create({ label, schedule, timezone, recurring = true, action, createdBy }) {
      const id = `fake_cron_${++counter}`
      const job: CronJob = {
        id,
        ...(label ? { label } : {}),
        schedule,
        ...(timezone ? { timezone } : {}),
        recurring,
        action,
        createdAt: new Date().toISOString(),
        active: true,
        ...(createdBy ? { createdBy } : {}),
      }
      jobs.set(id, job)
      return job
    },
    list() {
      return Array.from(jobs.values())
    },
    get(id) {
      return jobs.get(id)
    },
    runState: () => ({ running: false }),
    rearmSessionTarget() {
      return []
    },
    async update(id, patch) {
      const job = jobs.get(id)
      if (!job) throw new Error(`cron job not found: ${id}`)
      Object.assign(job, patch)
      return job
    },
    runs() {
      return { runs: [] }
    },
    delete(id) {
      if (!jobs.has(id)) throw new Error(`cron job not found: ${id}`)
      jobs.delete(id)
    },
    async run(id) {
      const job = jobs.get(id)
      if (!job) throw new Error(`cron job not found: ${id}`)
      return { fired: true, ...(job.lastResult ? { result: job.lastResult } : {}) }
    },
    shutdown() {},
  }
}


const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

const cronRoutine = (id: string, target: string, extra = ""): string =>
  ["schema: routine/v1", `id: ${id}`, "description: test", "schedule:", "  kind: cron", '  cron: "0 4 * * *"', "target:", target, extra]
    .filter(Boolean)
    .join("\n")

function appFixture(opts: { routineYaml?: string; entryId?: string } = {}) {
  const appDir = mkdtempSync(join(tmpdir(), "app-routines-app-"))
  const workspace = mkdtempSync(join(tmpdir(), "app-routines-ws-"))
  roots.push(appDir, workspace)
  const routineDir = join(appDir, ".agentproto", "routines", "nightly")
  mkdirSync(routineDir, { recursive: true })
  const file = join(routineDir, "ROUTINE.md")
  writeFileSync(
    file,
    `---\n${opts.routineYaml ?? cronRoutine("nightly", "  workflow:\n    ref: nightly-report")}\n---\n\n# nightly\n`,
  )
  const wfPath = join(appDir, ".agentproto", "workflows", "nightly-report", "WORKFLOW.md")
  const source: AppRoutineSource = {
    appId: "@acme/batch-runner",
    id: opts.entryId ?? "nightly",
    file,
    appDir,
    workflows: [{ id: "nightly-report", path: wfPath }],
  }
  return { appDir, workspace, file, wfPath, source }
}

describe("app routines in the routine registrar", () => {
  it("registers an app routine disabled, even when its file says enabled", async () => {
    const f = appFixture({ routineYaml: cronRoutine("nightly", "  workflow:\n    ref: nightly-report", "enabled: true") })
    const cron = makeFakeCronScheduler()
    const registrar = createRoutineRegistrar({ workspace: f.workspace, cronScheduler: cron, dispatchTool: async () => ({}), appRoutines: () => [f.source] })
    const r = await registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(cron.list()).toEqual([])
    expect(r.skipped).toEqual([{ id: "@acme/batch-runner/nightly", reason: "app routine, registered disabled" }])
    expect(registrar.list().map(x => x.id)).toEqual(["@acme/batch-runner/nightly"])
  })

  it("once a person enables it, runs the app's own workflow, and a workspace pass does not prune it", async () => {
    const f = appFixture()
    const cron = makeFakeCronScheduler()
    mkdirSync(join(f.workspace, ".routines", "ws-gc"), { recursive: true })
    writeFileSync(join(f.workspace, ".routines", "ws-gc", "ROUTINE.md"), `---\n${cronRoutine("ws-gc", "  tool: worktree_gc")}\n---\n`)
    const registrar = createRoutineRegistrar({
      workspace: f.workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      appRoutines: () => [f.source],
      appRoutineEnabled: id => id === "@acme/batch-runner/nightly",
    })
    await registrar.reconcile()
    await registrar.reconcile()
    const labels = cron.list().map(j => j.label).sort()
    expect(labels).toEqual(["routine:@acme/batch-runner/nightly", "routine:ws-gc"])
    const job = cron.list().find(j => j.label === "routine:@acme/batch-runner/nightly")!
    expect(job.action).toEqual({
      kind: "tool",
      tool: "workflow_run_file",
      inputs: { path: f.wfPath, input: { repoRoot: f.appDir }, cwd: f.appDir },
    })
  })

  it("setAppRoutineEnabled schedules and unschedules the cron job, and the choice survives other passes", async () => {
    const f = appFixture()
    const cron = makeFakeCronScheduler()
    const state = new Map<string, boolean>()
    const registrar = createRoutineRegistrar({
      workspace: f.workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      appRoutines: () => [f.source],
      appRoutineEnabled: id => state.get(id) === true,
      persistAppRoutineEnabled: (id, on) => (state.set(id, on), true),
    })
    await registrar.reconcile()
    expect(cron.list()).toEqual([])
    await registrar.setAppRoutineEnabled("@acme/batch-runner/nightly", true)
    expect(cron.list().map(j => j.label)).toEqual(["routine:@acme/batch-runner/nightly"])
    await registrar.reconcile()
    await registrar.reconcile()
    expect(cron.list()).toHaveLength(1)
    await registrar.setAppRoutineEnabled("@acme/batch-runner/nightly", false)
    expect(cron.list()).toEqual([])
    await expect(registrar.setAppRoutineEnabled("@acme/other/x", true)).rejects.toThrow(/not found/)
  })

  it.each(["report", "app:@acme/batch-runner/report"])("binds the scoped app registry ref %s and refuses cross-app access", async targetRef => {
    const f = appFixture({ routineYaml: cronRoutine("nightly", `  workflow:\n    ref: ${targetRef}`) })
    const writeWorkflow = (description: string) => {
      mkdirSync(join(f.wfPath, ".."), { recursive: true })
      writeFileSync(f.wfPath, `---\nname: Report\nid: report\ndescription: ${description}\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: report\n    kind: tool\n    tool: noop\n---\n`)
    }
    writeWorkflow("Original")
    const source = f.source
    const cron = makeFakeCronScheduler()
    const enabled = new Map<string, boolean>()
    const registrar = createRoutineRegistrar({
      workspace: f.workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      appRoutines: () => [source, { ...source, appId: "@acme/other-app" }],
      appRoutineEnabled: id => enabled.get(id) === true,
      persistAppRoutineEnabled: (id, on) => (enabled.set(id, on), true),
      workflowRegistry: () => scanDaemonWorkflows({
        apps: () => [{ appId: source.appId, workflows: source.workflows }],
        workspaces: () => [],
        homeDir: () => join(f.workspace, "home"),
      }),
    })
    await registrar.reconcile()
    const ref = `${source.appId}/nightly`
    const fingerprint = registrar.list().find(r => r.id === ref)!.fingerprint!
    expect(fingerprint).toMatch(/:[a-f0-9]{64}$/)
    await expect(registrar.setAppRoutineEnabled("@acme/other-app/nightly", true)).rejects.toMatchObject({ code: "ROUTINE_UNRESOLVED" })
    await registrar.setAppRoutineEnabled(ref, true, { fingerprint })
    expect(cron.list()[0]?.action).toMatchObject({ inputs: { path: f.wfPath } })
    writeWorkflow("Edited")
    await registrar.reconcile()
    expect(cron.list()).toEqual([])
    await expect(registrar.setAppRoutineEnabled(ref, true, { fingerprint })).rejects.toMatchObject({ code: "ROUTINE_FINGERPRINT_MISMATCH" })
  })

  it("an event-scheduled app routine stays inactive and warns once", async () => {
    const f = appFixture({
      routineYaml: ["schema: routine/v1", "id: nightly", "description: t", "schedule:", "  kind: event", "  on: agentproto:session-completed", "target:", "  tool: worktree_gc"].join("\n"),
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const registrar = createRoutineRegistrar({
        workspace: f.workspace,
        cronScheduler: makeFakeCronScheduler(),
        dispatchTool: async () => ({}),
        appRoutines: () => [f.source],
        appRoutineEnabled: () => true,
      })
      const r = await registrar.reconcile()
      await registrar.reconcile()
      expect(r.skipped[0]?.reason).toMatch(/event schedule is not registered yet/)
      expect(warn.mock.calls.filter(c => String(c[0]).includes("event schedule"))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it("removes the app's jobs when the app goes away, and leaves the workspace's alone", async () => {
    const f = appFixture()
    const cron = makeFakeCronScheduler()
    mkdirSync(join(f.workspace, ".routines", "ws-gc"), { recursive: true })
    writeFileSync(join(f.workspace, ".routines", "ws-gc", "ROUTINE.md"), `---\n${cronRoutine("ws-gc", "  tool: worktree_gc")}\n---\n`)
    let installed: AppRoutineSource[] = [f.source]
    const registrar = createRoutineRegistrar({
      workspace: f.workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      appRoutines: () => installed,
      appRoutineEnabled: () => true,
    })
    await registrar.reconcile()
    expect(cron.list()).toHaveLength(2)
    installed = []
    await registrar.reconcile()
    expect(cron.list().map(j => j.label)).toEqual(["routine:ws-gc"])
  })

  it("refuses a routine file whose id differs from its APP.md entry, and an unbundled workflow ref", async () => {
    const mismatch = appFixture({ entryId: "other" })
    const cron = makeFakeCronScheduler()
    const r1 = await createRoutineRegistrar({ workspace: mismatch.workspace, cronScheduler: cron, dispatchTool: async () => ({}), appRoutines: () => [mismatch.source] }).reconcile()
    expect(r1.errors[0]?.error).toMatch(/must equal the APP.md entry id/)

    const bad = appFixture({ routineYaml: cronRoutine("nightly", "  workflow:\n    ref: not-bundled") })
    const r2 = await createRoutineRegistrar({
      workspace: bad.workspace,
      cronScheduler: makeFakeCronScheduler(),
      dispatchTool: async () => ({}),
      appRoutines: () => [bad.source],
      appRoutineEnabled: () => true,
    }).reconcile()
    expect(r2.skipped[0]?.reason).toMatch(/routine_ref_unresolvable/)
  })

  it("trigger() fires an app routine by its host id", async () => {
    const f = appFixture()
    const calls: Array<[string, Record<string, unknown>]> = []
    const registrar = createRoutineRegistrar({
      workspace: f.workspace,
      cronScheduler: makeFakeCronScheduler(),
      dispatchTool: async (name, inputs) => {
        calls.push([name, inputs])
        return { content: [{ text: "ok" }] }
      },
      appRoutines: () => [f.source],
      appRoutineEnabled: () => true,
    })
    expect((await registrar.trigger("@acme/batch-runner/nightly")).ok).toBe(true)
    expect(calls[0]?.[0]).toBe("workflow_run_file")
  })
})

describe("workflow ref resolution (AIP-41 target resolution)", () => {
  it("a ./ ref is a path relative to the routine's folder", () => {
    const call = routineTargetToToolCall({ workflow: { ref: "./flow/WORKFLOW.md" } }, "r", { routineDir: "/ws/.routines/r" })
    expect(call.inputs.path).toBe("/ws/.routines/r/flow/WORKFLOW.md")
  })

  it("an unresolvable ref is routine_ref_unresolvable, never 'unsupported'", () => {
    expect(() => routineTargetToToolCall({ workflow: { ref: "@acme/workflows/x" } }, "r")).toThrow(/routine_ref_unresolvable/)
  })
})

describe("APP.md routines reach the installed record", () => {
  it("performInstall keeps each routine with an absolute path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-routines-install-"))
    roots.push(dir)
    await defineApp({
      id: "@acme/batch-runner",
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." }],
      routines: [{ id: "nightly", path: ".agentproto/routines/nightly/ROUTINE.md" }],
    }).emit(dir)
    const registry = createAppRegistry()
    const out = await performInstall(dir, registry, async () => [], async () => ({
      startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
      commandPreview: "mock",
    }))
    expect(out.ok).toBe(true)
    expect(registry.getApp("@acme/batch-runner")?.routines).toEqual([
      { id: "nightly", path: join(dir, ".agentproto/routines/nightly/ROUTINE.md") },
    ])
  })
})

describe("app routine state lives with the installed app record", () => {
  it("survives a reinstall of the same app, and is dropped for a routine the app no longer declares", async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-routines-state-"))
    roots.push(dir)
    const emit = (ids: string[]) =>
      defineApp({
        id: "@acme/batch-runner",
        agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." }],
        routines: ids.map(id => ({ id, path: `.agentproto/routines/${id}/ROUTINE.md` })),
      }).emit(dir)
    const adapter = async () => ({
      startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
      commandPreview: "mock",
    })
    const registry = createAppRegistry()
    await emit(["nightly", "weekly"])
    await performInstall(dir, registry, async () => [], adapter)
    const rec = registry.getApp("@acme/batch-runner")!
    registry.upsertApp({ ...rec, routineState: { nightly: { enabled: true }, weekly: { enabled: true } } })
    await emit(["nightly"])
    await performInstall(dir, registry, async () => [], adapter)
    expect(registry.getApp("@acme/batch-runner")?.routineState).toEqual({ nightly: { enabled: true } })
  })
})
