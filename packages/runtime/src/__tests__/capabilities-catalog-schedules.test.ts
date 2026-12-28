/**
 * E4 catalogue schedules: read-only routine inspection (effectiveEnabled,
 * event/interval/invalid), cron jobs (orphan, legacy workflow link), routine
 * ↔ job links, workflow ↔ planning links, declared unwired triggers, workflow
 * last runs/last error, workflow paused status derived from triggers, and
 * `GET /capabilities/catalog` creating/modifying nothing.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"
import { createRoutineRegistrar, type AppRoutineSource, type RoutineRegistrar } from "../automation/routine-registrar.js"
import type { CronJob, CronScheduler } from "../automation/cron-scheduler.js"
import { buildCapabilitiesCatalog, buildCatalogSnapshot } from "../catalog/builder.js"
import type { CatalogDeps } from "../catalog/types.js"
import type { WorkflowSourcesDeps } from "../workflows/sources.js"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const doc = (id: string, extra = "") =>
  [
    "---",
    `name: ${id} name`,
    `id: ${id}`,
    `description: ${id} description.`,
    "version: 0.1.0",
    "inputs: {}",
    "outputs: {}",
    "steps:",
    "  - id: first",
    "    kind: tool",
    "    tool: noop",
    extra,
    "---",
    "",
    "## Overview",
    "",
    "Body.",
  ].join("\n")

let ws: string
let sources: WorkflowSourcesDeps
let calls: { create: number; delete: number; update: number }
let jobs: CronJob[]
let scheduler: CronScheduler
let registrar: ReturnType<typeof createRoutineRegistrar>
let appEnabled: boolean
let runs: Array<Record<string, unknown>>
let routineFile: string
let appRoutineFile: string
let appEventFile: string

const write = (file: string, content: string): string => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, content)
  return file
}

const writeRoutine = (dir: string, id: string, lines: string[]) => {
  const file = join(dir, id, "ROUTINE.md")
  write(file, `---\n${lines.join("\n")}\n---\n\n# routine ${id}\n`)
  return file
}

const makeJob = (id: string, extra: Partial<CronJob> = {}): CronJob => ({
  id,
  schedule: "0 4 * * *",
  recurring: true,
  action: { kind: "tool", tool: "workflow_list", inputs: {} },
  createdAt: "2026-01-01T00:00:00Z",
  active: true,
  ...extra,
})

function setup() {
  calls = { create: 0, delete: 0, update: 0 }
  jobs = [
    makeJob("job-nightly", {
      label: "routine:nightly",
      action: { kind: "tool", tool: "workflow_run_file", inputs: { path: ".workflows/review/WORKFLOW.md" } },
      lastResult: { ok: true, summary: "ok" },
    }),
    makeJob("job-legacy", {
      label: "legacy",
      action: { kind: "tool", tool: "workflow_run_file", inputs: { path: ".workflows/review/WORKFLOW.md" } },
    }),
    makeJob("orphan-1", { label: "routine:ghost" }),
  ]
  scheduler = {
    list: () => jobs,
    get: (id: string) => jobs.find(j => j.id === id),
    create: async () => {
      calls.create++
      throw new Error("capabilities catalog must not create cron jobs")
    },
    update: async () => {
      calls.update++
      throw new Error("capabilities catalog must not update cron jobs")
    },
    delete: () => {
      calls.delete++
      throw new Error("capabilities catalog must not delete cron jobs")
    },
  } as unknown as CronScheduler
  appEnabled = false
  runs = [
    {
      runId: "run-old",
      workflowId: "review",
      status: "failed",
      startedAt: "2026-12-27T10:00:00Z",
      endedAt: "2026-12-27T10:01:00Z",
      error: "boom",
      stages: [],
      path: join(ws, ".workflows/review/WORKFLOW.md"),
    },
    {
      runId: "run-new",
      workflowId: "review",
      status: "done",
      startedAt: "2026-12-28T10:00:00Z",
      endedAt: "2026-12-28T10:05:00Z",
      stages: [],
      path: join(ws, ".workflows/review/WORKFLOW.md"),
    },
  ]
  const app: AppRoutineSource = {
    appId: "@acme/runner",
    id: "app-nightly",
    file: appRoutineFile,
    appDir: join(ws, "appdir"),
    workflows: [],
  }
  const appEvent: AppRoutineSource = {
    appId: "@acme/runner",
    id: "app-event",
    file: appEventFile,
    appDir: join(ws, "appdir"),
    workflows: [],
  }
  registrar = createRoutineRegistrar({
    workspace: ws,
    cronScheduler: scheduler,
    dispatchTool: async () => ({}),
    appRoutines: () => [app, appEvent],
    appRoutineEnabled: id => appEnabled && id.startsWith("@acme/runner/"),
  })
}

function deps(extra: Partial<CatalogDeps> = {}): CatalogDeps {
  return {
    routineRegistrar: registrar,
    cronScheduler: scheduler,
    workflowRunner: { list: () => runs as never },
    workflowDefinitionSources: sources,
    workspace: ws,
    listRegisteredToolIds: async () => [],
    loadImportedMcps: async () => ({ version: 1, imports: [] }),
    discoverMcps: async () => [],
    loadConfig: async () => ({}) as never,
    loadBundles: async () => ({ version: 1, bundles: [] }),
    now: () => new Date("2026-12-28T12:00:00.000Z"),
    ...extra,
  }
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "cap-catalog-schedules-"))
  write(
    join(ws, ".workflows/review/WORKFLOW.md"),
    doc(
      "review",
      [
        "routines:",
        '  - ref: "@acme/routines-standard/nightly"',
        "triggers:",
        "  - kind: schedule",
        '    cron: "0 9 * * MON"',
      ].join("\n"),
    ),
  )
  write(join(ws, ".workflows/other/WORKFLOW.md"), doc("other"))
  sources = {
    apps: () => [],
    workspaces: () => [{ slug: "main", path: ws }],
    homeDir: () => join(ws, "home"),
  }
  const workspaceRoutines = join(ws, ".routines")
  writeRoutine(workspaceRoutines, "nightly", [
    "schema: routine/v1",
    "id: nightly",
    "description: nightly review",
    "schedule:",
    "  kind: cron",
    '  cron: "0 4 * * *"',
    "target:",
    "  workflow:",
    "    file: .workflows/review/WORKFLOW.md",
  ])
  writeRoutine(workspaceRoutines, "eventy", [
    "schema: routine/v1",
    "id: eventy",
    "description: event routine",
    "schedule:",
    "  kind: event",
    "  on: session:turn-end",
    "target:",
    "  tool: workflow_list",
  ])
  writeRoutine(workspaceRoutines, "intervaly", [
    "schema: routine/v1",
    "id: intervaly",
    "description: interval routine",
    "schedule:",
    "  kind: interval",
    "  every: 5m",
    "target:",
    "  tool: workflow_list",
  ])
  writeRoutine(workspaceRoutines, "paused-wf", [
    "schema: routine/v1",
    "id: paused-wf",
    "description: paused workflow route",
    "enabled: false",
    "schedule:",
    "  kind: cron",
    '  cron: "0 5 * * *"',
    "target:",
    "  workflow:",
    "    file: .workflows/other/WORKFLOW.md",
  ])
  writeRoutine(workspaceRoutines, "disabled-action", [
    "schema: routine/v1",
    "id: disabled-action",
    "description: disabled with an unresolvable target",
    "enabled: false",
    "schedule:",
    "  kind: cron",
    '  cron: "0 7 * * *"',
    "target:",
    "  action: aip39:some-action",
  ])
  routineFile = write(join(workspaceRoutines, "broken/ROUTINE.md"), "not a manifest")
  appRoutineFile = writeRoutine(join(ws, "appdir/.agentproto/routines"), "app-nightly", [
    "schema: routine/v1",
    "id: app-nightly",
    "description: app nightly",
    "schedule:",
    "  kind: cron",
    '  cron: "0 6 * * *"',
    "target:",
    "  tool: workflow_list",
  ])
  appEventFile = writeRoutine(join(ws, "appdir/.agentproto/routines"), "app-event", [
    "schema: routine/v1",
    "id: app-event",
    "description: app event routine",
    "schedule:",
    "  kind: event",
    "  on: session:turn-end",
    "target:",
    "  tool: workflow_list",
  ])
  setup()
})

afterEach(() => rmSync(ws, { recursive: true, force: true }))

describe("capabilities catalogue — schedules and runs", () => {
  it("lists routines, crons, links, declared triggers, runs and derived paused status without side effects", async () => {
    const routineBefore = readFileSync(routineFile, "utf8")
    const appBefore = readFileSync(appRoutineFile, "utf8")

    const snapshot = await buildCatalogSnapshot(deps())
    const catalog = snapshot.catalog
    const byKey = new Map(catalog.items.map(item => [item.key, item]))
    const reviewKey = "workflow:ws%3Amain%2Freview"
    const otherKey = "workflow:ws%3Amain%2Fother"
    const review = byKey.get(reviewKey)!
    const other = byKey.get(otherKey)!

    // Workflow review: active (attached triggers active), declared triggers unwired, runs joined by path/id.
    expect(review.status.state).toBe("active")
    expect(review.details.declaredTriggers).toEqual([
      { kind: "routine", id: "@acme/routines-standard/nightly", status: "unwired" },
      { kind: "trigger", id: "0 9 * * MON", status: "unwired" },
    ])
    expect(review.relations.filter(r => r.type === "declared-trigger")).toHaveLength(2)
    expect(review.relations.filter(r => r.type === "scheduled-by").map(r => r.key).sort()).toEqual(
      ["cron:job-legacy", "cron:job-nightly", "routine:nightly"].sort(),
    )
    expect(review.details.lastRun).toMatchObject({ runId: "run-new", status: "done" })
    expect(review.details.lastError).toMatchObject({ runId: "run-old", status: "failed", error: "boom" })
    expect((review.details.recentRuns as Array<{ runId: string }>).map(r => r.runId)).toEqual(["run-new", "run-old"])

    // Routine nightly ↔ job job-nightly, targets review.
    const nightly = byKey.get("routine:nightly")!
    expect(nightly).toMatchObject({
      kind: "routine",
      status: { state: "active" },
      details: { effectiveEnabled: true, jobKey: "cron:job-nightly", jobId: "job-nightly", jobState: "active" },
    })
    expect(nightly.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "targets-workflow", key: reviewKey }),
        expect.objectContaining({ type: "linked-job", key: "cron:job-nightly" }),
      ]),
    )
    const jobNightly = byKey.get("cron:job-nightly")!
    expect(jobNightly).toMatchObject({ kind: "cron", status: { state: "active", healthy: true } })
    expect(jobNightly.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "linked-job", key: "routine:nightly" }),
        expect.objectContaining({ type: "targets-workflow", key: reviewKey }),
      ]),
    )

    // Cron legacy linked to review by relative workflow_run_file path.
    const legacy = byKey.get("cron:job-legacy")!
    expect(legacy.details.workflowKey).toBe(reviewKey)
    expect(legacy.relations).toEqual(expect.arrayContaining([expect.objectContaining({ type: "targets-workflow", key: reviewKey })]))

    // Orphan cron stays visible with a warning.
    const orphan = byKey.get("cron:orphan-1")!
    expect(orphan.details.orphan).toBe(true)
    expect(orphan.details.warning).toContain("ghost")
    expect(orphan.relations.some(r => r.type === "linked-job")).toBe(false)

    // Routine event is active; interval is unsupported; broken file is an error item + block errors.
    expect(byKey.get("routine:eventy")).toMatchObject({ status: { state: "active" }, details: { scheduleKind: "event" } })
    expect(byKey.get("routine:intervaly")).toMatchObject({ status: { state: "error" } })
    expect(String(byKey.get("routine:intervaly")!.status.reason)).toContain("not supported")
    expect(byKey.get("routine:broken")).toMatchObject({ status: { state: "error" } })
    expect(catalog.blocks.schedules.errors?.some(e => e.id === "broken")).toBe(true)

    // App routine enabled:true in its file without routineState is paused; activated it becomes active.
    const appKey = `routine:${encodeURIComponent("@acme/runner/app-nightly")}`
    expect(byKey.get(appKey)).toMatchObject({
      status: { state: "paused", reason: "app routine is not switched on" },
      details: { effectiveEnabled: false, appId: "@acme/runner" },
    })
    appEnabled = true
    const inspected = await registrar.inspect?.()
    expect(inspected?.routines.find(r => r.id === "@acme/runner/app-nightly")?.effectiveEnabled).toBe(true)
    // inspect() is read-only: it does not record owners in the reconciler's lookup memory.
    expect(registrar.appsOfRoutine("@acme/runner/app-nightly")).toEqual([])
    const catalogActive = await buildCapabilitiesCatalog(deps())
    expect(catalogActive.items.find(i => i.key === appKey)).toMatchObject({
      status: { state: "active" },
      details: { effectiveEnabled: true },
    })
    // An app routine with an event schedule is skipped by reconcile(): paused, never active.
    const appEventKey = `routine:${encodeURIComponent("@acme/runner/app-event")}`
    expect(catalogActive.items.find(i => i.key === appEventKey)).toMatchObject({
      status: { state: "paused", reason: "app routine with an event schedule is not registered yet (cron only)" },
      details: { effectiveEnabled: true },
    })
    expect(snapshot.inventory.mcp.imported).toEqual([])

    // Enablement is judged first: a disabled routine with an unresolvable target stays paused, not error.
    expect(byKey.get("routine:disabled-action")).toMatchObject({ status: { state: "paused" } })
    expect(byKey.get("routine:disabled-action")!.status.reason).toBe("enabled: false in its file")

    // Workflow whose only attached trigger is paused derives paused.
    expect(byKey.get("routine:paused-wf")).toMatchObject({ status: { state: "paused" } })
    expect(other.status.state).toBe("paused")
    expect(other.status.reason).toBe("all attached triggers are paused")
    expect(other.relations).toEqual(expect.arrayContaining([expect.objectContaining({ type: "scheduled-by", key: "routine:paused-wf" })]))

    // Counts include the scheduled kinds.
    expect(catalog.counts.routine).toBeGreaterThanOrEqual(5)
    expect(catalog.counts.cron).toBe(3)

    // Read-only: no job mutation, no file change.
    expect(calls).toEqual({ create: 0, delete: 0, update: 0 })
    expect(readFileSync(routineFile, "utf8")).toBe(routineBefore)
    expect(readFileSync(appRoutineFile, "utf8")).toBe(appBefore)
    expect(catalog.blocks.schedules.error).toBeUndefined()
  })

  it("redacts absolute paths in schedule errors/reasons unless full and ignores pseudo-path global errors as items", async () => {
    const secretPath = join(ws, ".routines", "secret", "ROUTINE.md")
    const fakeRegistrar = {
      inspect: async () => ({
        routines: [
          {
            schema: "routine/v1",
            id: "bad-target",
            description: "d",
            version: "1.0.0",
            schedule: { kind: "cron", cron: "0 0 * * *" },
            target: { tool: "workflow_list" },
            enabled: true,
            effectiveEnabled: true,
            owner: "workspace",
            source: "workspace",
            file: secretPath,
            targetError: `ENOENT: no such file or directory, open '${secretPath}'`,
          },
        ],
        errors: [
          { file: "apps", error: "app routines not readable: ENOENT /tmp/apps-abs" },
          { file: secretPath, error: `ENOENT: no such file or directory, open '${secretPath}'` },
        ],
      }),
    } as unknown as Pick<RoutineRegistrar, "inspect">
    const hidden = await buildCapabilitiesCatalog({ ...deps(), routineRegistrar: fakeRegistrar })
    const json = JSON.stringify(hidden)
    expect(json).not.toContain(secretPath)
    expect(hidden.items.some(i => i.key === "routine:apps" || i.key === "routine:.")).toBe(false)
    const bad = hidden.items.find(i => i.key === "routine:bad-target")
    expect(bad).toMatchObject({ status: { state: "error" } })
    expect(String(bad?.status.reason)).toContain("<path>")
    expect(hidden.blocks.schedules.errors).toHaveLength(2)
    expect(hidden.blocks.schedules.errors?.[0]?.error).toContain("<path>")
    expect(hidden.blocks.schedules.errors?.[0]).not.toHaveProperty("path")

    const shown = await buildCapabilitiesCatalog({ ...deps(), routineRegistrar: fakeRegistrar, full: true })
    expect(JSON.stringify(shown)).toContain(secretPath)
    expect(shown.blocks.schedules.errors?.[1]).toMatchObject({ path: secretPath })
  })

  it("attaches a pathless run to at most one definition when two workflows share an id", async () => {
    const ws2 = mkdtempSync(join(tmpdir(), "cap-catalog-schedules-2-"))
    try {
      write(join(ws, ".workflows/dup/WORKFLOW.md"), doc("dup"))
      write(join(ws2, ".workflows/dup/WORKFLOW.md"), doc("dup"))
      const sourcesAmb = {
        apps: () => [],
        workspaces: () => [{ slug: "one", path: ws }, { slug: "two", path: ws2 }],
        homeDir: () => join(ws, "home"),
      }
      const run = { runId: "run-dup", workflowId: "dup", status: "done", startedAt: "2026-12-28T10:00:00Z", stages: [] }
      const catalog = await buildCapabilitiesCatalog({
        ...deps(),
        workflowDefinitionSources: sourcesAmb,
        workflowRunner: { list: () => [run] as never },
      })
      const dups = catalog.items.filter(i => i.kind === "workflow" && i.details.id === "dup")
      expect(dups).toHaveLength(2)
      for (const dup of dups) expect(dup.details.lastRun).toBeUndefined()

      const withPath = { ...run, runId: "run-dup-path", path: join(ws2, ".workflows/dup/WORKFLOW.md") }
      const catalogPath = await buildCapabilitiesCatalog({
        ...deps(),
        workflowDefinitionSources: sourcesAmb,
        workflowRunner: { list: () => [withPath] as never },
      })
      const dupsPath = catalogPath.items.filter(i => i.kind === "workflow" && i.details.id === "dup")
      expect(dupsPath.filter(d => (d.details.lastRun as { runId?: string } | undefined)?.runId === "run-dup-path")).toHaveLength(1)
      expect(dupsPath.find(d => d.source.ownerId === "two")?.details.lastRun).toMatchObject({ runId: "run-dup-path" })
      expect(dupsPath.find(d => d.source.ownerId === "one")?.details.lastRun).toBeUndefined()
    } finally {
      rmSync(ws2, { recursive: true, force: true })
    }
  })

  it("keeps schedules errors isolated from workflows and creates/deletes nothing over GET /capabilities/catalog", async () => {
    const failing = await buildCapabilitiesCatalog({
      ...deps(),
      routineRegistrar: { inspect: async () => { throw new Error("routine inspect exploded") } },
      cronScheduler: { list: () => { throw new Error("cron list exploded") } },
    })
    expect(failing.blocks.schedules.error).toContain("routine inspect exploded")
    expect(failing.blocks.schedules.error).toContain("cron list exploded")
    expect(failing.blocks.workflows.error).toBeUndefined()
    expect(failing.counts.workflow).toBe(2)

    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: ws, registered: [] },
      routineRegistrar: registrar,
      cronScheduler: scheduler,
      workflowRunner: { list: () => runs as never } as never,
      workflowDefinitionSources: sources,
      listRegisteredToolIds: async () => [],
    })
    try {
      const before = readFileSync(appRoutineFile, "utf8")
      const res = await fetch(`http://127.0.0.1:${port}/capabilities/catalog`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { items: Array<{ kind: string }>; blocks: { schedules: Record<string, unknown> } }
      expect(body.items.some(i => i.kind === "routine")).toBe(true)
      expect(body.items.some(i => i.kind === "cron")).toBe(true)
      expect(body.blocks.schedules.error).toBeUndefined()
      expect(calls).toEqual({ create: 0, delete: 0, update: 0 })
      expect(jobs).toHaveLength(3)
      expect(readFileSync(appRoutineFile, "utf8")).toBe(before)
    } finally {
      await http.stop()
    }
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv: Server = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}
