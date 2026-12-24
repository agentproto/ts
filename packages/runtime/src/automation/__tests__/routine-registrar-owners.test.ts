import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"

import { createRoutineRegistrar, type AppRoutineSource } from "../routine-registrar.js"
import type { CronScheduler, CronJob } from "../cron-scheduler.js"

const dirs: string[] = []
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "routine-owners-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function routineMd(id: string, cron = "0 4 * * *"): string {
  return [
    "---",
    "schema: routine/v1",
    `id: "${id}"`,
    "description: test",
    "schedule:",
    "  kind: cron",
    `  cron: "${cron}"`,
    "target:",
    "  tool: worktree_gc",
    "---",
    "",
  ].join("\n")
}

function writeWorkspaceRoutine(ws: string, id: string, cron?: string): void {
  const dir = join(ws, ".routines", id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "ROUTINE.md"), routineMd(id, cron))
}

function appSource(root: string, appId: string, id: string, cron?: string): AppRoutineSource {
  const dir = join(root, appId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id.replace(/\//g, "-")}.md`)
  writeFileSync(file, routineMd(id, cron))
  return { appId, id, file, appDir: dir, workflows: [] }
}

function fakeScheduler(): CronScheduler & { created: string[] } {
  const jobs = new Map<string, CronJob>()
  const created: string[] = []
  let counter = 0
  return {
    created,
    async create({ label, schedule, timezone, recurring = true, action, createdBy }) {
      await Promise.resolve()
      const id = `fake_cron_${++counter}`
      created.push(label ?? id)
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
    list: () => Array.from(jobs.values()),
    get: id => jobs.get(id),
    runState: () => ({ running: false }),
    rearmSessionTarget: () => [],
    async update(id, patch) {
      const job = jobs.get(id)
      if (!job) throw new Error(`cron job not found: ${id}`)
      Object.assign(job, patch)
      return job
    },
    runs: () => ({ runs: [] }),
    delete(id) {
      if (!jobs.has(id)) throw new Error(`cron job not found: ${id}`)
      jobs.delete(id)
    },
    async run() {
      return { fired: true }
    },
    shutdown() {},
  }
}

const labels = (s: CronScheduler): string[] => s.list().map(j => j.label ?? "").sort()

describe("routine registrar: cleanup per owner", () => {
  it("re-reading one owner neither deletes nor modifies another owner's cron", async () => {
    const ws = tmp()
    const apps = tmp()
    const scheduler = fakeScheduler()
    let appList: AppRoutineSource[] = [appSource(apps, "coach", "digest")]
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: scheduler,
      dispatchTool: async () => ({}),
      appRoutines: () => appList,
      appRoutineEnabled: () => true,
    })
    writeWorkspaceRoutine(ws, "nightly")
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/digest", "routine:nightly"])
    const appJobId = scheduler.list().find(j => j.label === "routine:coach/digest")?.id

    // The workspace routine goes away: only its cron goes.
    rmSync(join(ws, ".routines", "nightly"), { recursive: true })
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/digest"])
    expect(scheduler.list()[0]?.id).toBe(appJobId)

    // The app is uninstalled: its cron goes, the workspace one added later stays.
    writeWorkspaceRoutine(ws, "weekly")
    appList = []
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:weekly"])
  })

  it("keeps the crons of a source that could not be read", async () => {
    const ws = tmp()
    const apps = tmp()
    const scheduler = fakeScheduler()
    const source = appSource(apps, "coach", "digest")
    let appsThrow = false
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: scheduler,
      dispatchTool: async () => ({}),
      appRoutines: () => {
        if (appsThrow) throw new Error("registry unavailable")
        return [source]
      },
      appRoutineEnabled: () => true,
    })
    writeWorkspaceRoutine(ws, "nightly")
    await registrar.reconcile()

    // The app list cannot be read: its cron stays; the workspace is still cleaned.
    appsThrow = true
    rmSync(join(ws, ".routines", "nightly"), { recursive: true })
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/digest"])

    // One app routine file cannot be read: same.
    appsThrow = false
    unlinkSync(source.file)
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/digest"])
  })

  it("an invalid entry in a readable source loses its cron", async () => {
    const ws = tmp()
    const scheduler = fakeScheduler()
    const registrar = createRoutineRegistrar({ workspace: ws, cronScheduler: scheduler, dispatchTool: async () => ({}) })
    writeWorkspaceRoutine(ws, "nightly")
    await registrar.reconcile()
    writeFileSync(join(ws, ".routines", "nightly", "ROUTINE.md"), "not a routine")
    const result = await registrar.reconcile()
    expect(result.errors).toHaveLength(1)
    expect(labels(scheduler)).toEqual([])
  })

  it("records the owner of each cron separately from its name", async () => {
    const ws = tmp()
    const apps = tmp()
    const statePath = join(tmp(), "routine-jobs.json")
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: fakeScheduler(),
      dispatchTool: async () => ({}),
      appRoutines: () => [appSource(apps, "coach", "digest")],
      appRoutineEnabled: () => true,
      statePath,
    })
    writeWorkspaceRoutine(ws, "nightly")
    await registrar.reconcile()
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { registered: string[]; owners: Record<string, string> }
    expect(state.registered).toEqual(["coach/digest", "nightly"])
    expect(state.owners).toEqual({ "coach/digest": "app:coach", nightly: "workspace" })
  })

  it("reads a state file written before owners existed without loss", async () => {
    const ws = tmp()
    const apps = tmp()
    const statePath = join(tmp(), "routine-jobs.json")
    writeFileSync(statePath, JSON.stringify({ registered: ["coach/digest", "nightly", "ghost"], updatedAt: "2026-01-01T00:00:00Z" }))
    const scheduler = fakeScheduler()
    // The jobs exist already (daemon restarted with its persisted crons).
    for (const id of ["coach/digest", "nightly", "ghost"]) {
      await scheduler.create({
        label: `routine:${id}`,
        schedule: "0 4 * * *",
        recurring: true,
        action: { kind: "tool", tool: "worktree_gc", inputs: {} },
        createdBy: { kind: "system" },
      })
    }
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: scheduler,
      dispatchTool: async () => ({}),
      appRoutines: () => [appSource(apps, "coach", "digest")],
      appRoutineEnabled: () => true,
      statePath,
    })
    writeWorkspaceRoutine(ws, "nightly")
    const before = scheduler.created.length
    const result = await registrar.reconcile()
    // Declared jobs are attached to their source and untouched; the undeclared one is deleted as before.
    expect(scheduler.created.length).toBe(before)
    expect(result.reRegistered).toBeUndefined()
    expect(labels(scheduler)).toEqual(["routine:coach/digest", "routine:nightly"])
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { owners: Record<string, string> }
    expect(state.owners).toEqual({ "coach/digest": "app:coach", nightly: "workspace" })
  })

  it("attaches a routine whose own id contains a slash to the right owner", async () => {
    const ws = tmp()
    const apps = tmp()
    const statePath = join(tmp(), "routine-jobs.json")
    const scheduler = fakeScheduler()
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: scheduler,
      dispatchTool: async () => ({}),
      // host id `coach/daily/digest`: a split at the last `/` would give the owner `coach/daily`
      appRoutines: () => [appSource(apps, "coach", "daily/digest")],
      appRoutineEnabled: () => true,
      statePath,
    })
    const dir = join(ws, ".routines", "digest")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "ROUTINE.md"), routineMd("@acme/digest"))
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:@acme/digest", "routine:coach/daily/digest"])
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { owners: Record<string, string> }
    expect(state.owners).toEqual({ "@acme/digest": "workspace", "coach/daily/digest": "app:coach" })

    // The workspace file goes away: only the workspace cron is removed.
    rmSync(dir, { recursive: true })
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/daily/digest"])
  })

  it("deletes an old-format orphan when only one app routine file is unreadable", async () => {
    const ws = tmp()
    const apps = tmp()
    const statePath = join(tmp(), "routine-jobs.json")
    writeFileSync(statePath, JSON.stringify({ registered: ["coach/digest", "ghost"] }))
    const scheduler = fakeScheduler()
    for (const id of ["coach/digest", "ghost"]) {
      await scheduler.create({
        label: `routine:${id}`,
        schedule: "0 4 * * *",
        recurring: true,
        action: { kind: "tool", tool: "worktree_gc", inputs: {} },
        createdBy: { kind: "system" },
      })
    }
    const source = appSource(apps, "coach", "digest")
    unlinkSync(source.file)
    const registrar = createRoutineRegistrar({
      workspace: ws,
      cronScheduler: scheduler,
      dispatchTool: async () => ({}),
      appRoutines: () => [source],
      appRoutineEnabled: () => true,
      statePath,
    })
    await registrar.reconcile()
    expect(labels(scheduler)).toEqual(["routine:coach/digest"])
  })

  it("two reconciles launched at the same time create one cron per routine", async () => {
    const ws = tmp()
    const scheduler = fakeScheduler()
    const registrar = createRoutineRegistrar({ workspace: ws, cronScheduler: scheduler, dispatchTool: async () => ({}) })
    writeWorkspaceRoutine(ws, "nightly")
    writeWorkspaceRoutine(ws, "weekly")
    const [a, b, c] = await Promise.all([registrar.reconcile(), registrar.reconcile(), registrar.reconcile()])
    expect(scheduler.created.sort()).toEqual(["routine:nightly", "routine:weekly"])
    expect(labels(scheduler)).toEqual(["routine:nightly", "routine:weekly"])
    // The two requests that arrived during the first pass share one replay.
    expect(b).toBe(c)
    expect(a).not.toBe(b)
  })
})
