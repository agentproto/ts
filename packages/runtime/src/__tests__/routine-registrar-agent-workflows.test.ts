/**
 * Workflows a card declares: each entry is resolved at reconcile, a routine of the card
 * targets one by its id, and no entry ever creates a cron.
 */

import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import type { CronJob, CronScheduler } from "../automation/cron-scheduler.js"
import { createRoutineRegistrar } from "../automation/routine-registrar.js"
import { createAgentRoutineReader } from "../routines/agent-routine-source.js"
import { scanDaemonWorkflows } from "../workflows/sources.js"
import type { WorkflowRegistry } from "@agentproto/workflow/registry"
import { resolveWorkflowRef } from "../routines/workflow-ref.js"

function fakeCron(): CronScheduler {
  const jobs = new Map<string, CronJob>()
  let n = 0
  return {
    async create({ label, schedule, timezone, recurring = true, action, createdBy }) {
      const id = `c${++n}`
      const job = { id, ...(label ? { label } : {}), schedule, ...(timezone ? { timezone } : {}), recurring, action, ...(createdBy ? { createdBy } : {}), createdAt: "", active: true } as CronJob
      jobs.set(id, job)
      return job
    },
    list: () => [...jobs.values()],
    get: id => jobs.get(id),
    runState: () => ({ running: false }),
    rearmSessionTarget: () => [],
    async update(id) {
      return jobs.get(id)!
    },
    runs: () => ({ runs: [] }),
    delete: id => void jobs.delete(id),
    async run() {
      return { fired: true }
    },
    shutdown() {},
  }
}

const dirs: string[] = []
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "agent-wf-")))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function write(path: string, frontmatter: unknown): string {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `---\n${JSON.stringify(frontmatter)}\n---\n\nbody\n`)
  return path
}

const wfFile = (path: string, id: string) => write(path, { schema: "workflow/v1", id, description: `workflow ${id}` })
const routine = (id: string, ref: string) => ({
  schema: "routine/v1",
  id,
  description: `routine ${id}`,
  schedule: { kind: "cron", cron: "0 4 * * *" },
  target: { workflow: { ref } },
})

function setup(opts: { workflows?: unknown[]; routines?: unknown[]; registry?: (workspace: string) => WorkflowRegistry }) {
  const workspace = tmp()
  const cardPath = join(workspace, ".agents", "coach", "AGENT.md")
  const writeCard = (o: { workflows?: unknown[]; routines?: unknown[] }) =>
    write(cardPath, { schema: "agent/v1", id: "coach", description: "agent coach", model: "m", workflows: o.workflows ?? [], routines: o.routines ?? [] })
  writeCard(opts)
  const cron = fakeCron()
  const registrar = createRoutineRegistrar({
    workspace,
    cronScheduler: cron,
    dispatchTool: async () => ({}),
    agentRoutines: createAgentRoutineReader({ workspace }),
    workflowRegistry: () => opts.registry?.(workspace) ?? scanDaemonWorkflows({
      apps: () => [],
      workspaces: () => [{ slug: "here", path: workspace }],
      homeDir: () => join(workspace, "home"),
    }),
    statePath: join(workspace, "state.json"),
    agentConsentPath: join(workspace, "consent.json"),
  })
  return { workspace, cardPath, cardDir: join(cardPath, ".."), cron, registrar, writeCard }
}

const NAME = "agent:coach/daily"

describe("workflows declared on an agent card", () => {
  it("lets a routine of the card target a card workflow by id, resolved to its file", async () => {
    const f = setup({ workflows: ["./workflows/digest"], routines: [{ inline: routine("daily", "digest") }] })
    const file = wfFile(join(f.cardDir, "workflows/digest/WORKFLOW.md"), "digest")
    expect((await f.registrar.reconcile()).errors).toEqual([])
    const r = await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(r.errors).toEqual([])
    expect(f.cron.list()).toHaveLength(1)
    expect(f.cron.list()[0]!.action).toMatchObject({ kind: "tool", tool: "workflow_run_file", inputs: { path: file } })
  })

  it("consents to a registry-only workflow from the card's workspace", async () => {
    const f = setup({ routines: [{ inline: routine("daily", "ws:here\/digest") }] })
    const file = write(join(f.workspace, ".workflows\/digest/WORKFLOW.md"), {
      name: "Digest", id: "digest", description: "Digest", version: "0.1.0",
      inputs: {}, outputs: {}, steps: [{ id: "first", kind: "tool", tool: "noop" }],
    })
    await f.registrar.reconcile()
    const fingerprint = f.registrar.list()[0]!.fingerprint!
    expect(fingerprint).toMatch(/:[a-f0-9]{64}$/)
    await f.registrar.setAppRoutineEnabled(NAME, true, { fingerprint })
    expect(f.cron.list()[0]?.action).toMatchObject({ inputs: { path: file } })
  })

  it("refuses an ambiguous bare ref and reports the eligible owners", async () => {
    const f = setup({
      routines: [{ inline: routine("daily", "digest") }],
      registry: workspace => ({
        definitions: ["here", "alias"].map((owner, i) => ({
          id: "digest", ref: `ws:${owner}/digest`, owner, scope: "workspace",
          addressable: true, status: "ok", shadowed: [],
          path: join(workspace, i === 0 ? ".workflows" : ".agentproto/workflows", "digest", "WORKFLOW.md"),
        })),
      }),
    })
    await expect(f.registrar.setAppRoutineEnabled(NAME, true)).rejects.toMatchObject({
      code: "ROUTINE_UNRESOLVED",
      message: expect.stringMatching(/ambiguous.*ws:here\/digest.*ws:alias\/digest/),
    })
    expect(f.cron.list()).toEqual([])
  })

  it("takes a file entry, an object entry and a path from the workspace root", async () => {
    const f = setup({
      workflows: ["./one/WORKFLOW.md", { file: "./two" }, "shared/three"],
      routines: [{ inline: routine("aa", "one") }, { inline: routine("bb", "two") }, { inline: routine("cc", "three") }],
    })
    const one = wfFile(join(f.cardDir, "one/WORKFLOW.md"), "one")
    const two = wfFile(join(f.cardDir, "two/WORKFLOW.md"), "two")
    const three = wfFile(join(f.workspace, "shared/three/WORKFLOW.md"), "three")
    expect((await f.registrar.reconcile()).errors).toEqual([])
    for (const [id, path] of [["aa", one], ["bb", two], ["cc", three]] as const) {
      await f.registrar.setAppRoutineEnabled(`agent:coach/${id}`, true)
      expect(f.cron.list().find(j => j.label === `routine:agent:coach/${id}`)!.action).toMatchObject({ inputs: { path } })
    }
  })

  it("refuses to switch on a routine whose id the card does not declare, names it, and gives it no cron", async () => {
    const f = setup({ workflows: ["./wf"], routines: [{ inline: routine("daily", "ghost") }, { inline: routine("ok", "wf") }] })
    wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    await f.registrar.reconcile()
    await expect(f.registrar.setAppRoutineEnabled(NAME, true)).rejects.toThrow(/agent:coach\/daily.*does not resolve/)
    expect(f.cron.list()).toEqual([])
    // The other routine of the card is not blocked.
    await f.registrar.setAppRoutineEnabled("agent:coach/ok", true)
    expect(f.cron.list().map(j => j.label)).toEqual(["routine:agent:coach/ok"])
  })

  it("keeps the cron of an already scheduled routine whose target no longer resolves, and reports it", async () => {
    const f = setup({ workflows: ["./wf"], routines: [{ inline: routine("daily", "wf") }] })
    wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
    f.writeCard({ workflows: [], routines: [{ inline: routine("daily", "wf") }] })
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(NAME) && e.error.includes("target does not resolve") && e.error.includes("kept"))).toBe(true)
    expect(f.cron.list()).toHaveLength(1)
  })

  it("reports a workflow entry that cannot be found, with the card key, without blocking the others", async () => {
    const f = setup({ workflows: ["./missing", "@acme/remote", "../outside", "./good"], routines: [{ inline: routine("daily", "good") }] })
    wfFile(join(f.cardDir, "good/WORKFLOW.md"), "good")
    const r = await f.registrar.reconcile()
    const mine = r.errors.filter(e => e.error.includes("agent 'coach' workflows["))
    expect(mine).toHaveLength(3)
    expect(mine.some(e => e.error.includes("workflows[0]") && e.error.includes("does not exist"))).toBe(true)
    expect(mine.some(e => e.error.includes("workflows[1]") && e.error.includes("routine_ref_unresolvable"))).toBe(true)
    expect(mine.some(e => e.error.includes("workflows[2]") && e.error.includes("leaves"))).toBe(true)
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
  })

  it("creates no cron for a card that declares workflows and no routines", async () => {
    const f = setup({ workflows: ["./wf"] })
    wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    const r = await f.registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(r.registered).toEqual([])
    expect(f.cron.list()).toEqual([])
    expect(f.registrar.list()).toEqual([])
  })

  it("changes the consent fingerprint when the card workflow's content changes", async () => {
    const f = setup({ workflows: ["./wf"], routines: [{ inline: routine("daily", "wf") }] })
    const file = wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
    writeFileSync(file, `---\n${JSON.stringify({ schema: "workflow/v1", id: "wf", description: "edited" })}\n---\n`)
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("changed since it was switched on"))).toBe(true)
    expect(f.cron.list()).toEqual([])
  })

  it("revokes consent and deletes the cron when the id changes and the file content changes too", async () => {
    const f = setup({ workflows: ["./wf"], routines: [{ inline: routine("daily", "wf") }] })
    const file = wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
    writeFileSync(file, `---\n${JSON.stringify({ schema: "workflow/v1", id: "wf2", description: "edited" })}\n---\n\nmore steps\n`)
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(NAME) && e.error.includes("switched off"))).toBe(true)
    expect(f.cron.list()).toEqual([])
  })

  it("keeps the consent and the cron when the id changes but the file content does not", async () => {
    const f = setup({ workflows: ["./wf"], routines: [{ inline: routine("daily", "wf") }] })
    wfFile(join(f.cardDir, "wf/WORKFLOW.md"), "wf")
    await f.registrar.setAppRoutineEnabled(NAME, true)
    f.writeCard({ workflows: [], routines: [{ inline: routine("daily", "wf") }] })
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("target does not resolve") && e.error.includes("kept"))).toBe(true)
    expect(r.errors.some(e => e.error.includes("switched off"))).toBe(false)
    expect(f.cron.list()).toHaveLength(1)
  })

  it("reports an inline workflow entry and a workflow id a routine cannot target", async () => {
    const f = setup({ workflows: [{ inline: { id: "x" } }, "./odd"] })
    wfFile(join(f.cardDir, "odd/WORKFLOW.md"), "bad id!")
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("workflows[0]") && e.error.includes("inline"))).toBe(true)
    expect(r.errors.some(e => e.error.includes("workflows[1]") && e.error.includes("cannot be targeted"))).toBe(true)
  })
})

describe("resolveWorkflowRef", () => {
  it("resolves a bundled id, a relative path, and refuses a registry address", () => {
    expect(resolveWorkflowRef("wf", { bundledWorkflows: [{ id: "wf", path: "/x/WORKFLOW.md" }] })).toBe("/x/WORKFLOW.md")
    expect(resolveWorkflowRef("./a.md", { routineDir: "/r" })).toBe("/r/a.md")
    expect(() => resolveWorkflowRef("@acme/wf", {})).toThrow(/routine_ref_unresolvable/)
  })
})

describe("workflows declared on an agent card: a file that cannot be read", () => {
  it("reports an unparseable WORKFLOW.md as an invalid entry without blocking the card's other workflows", async () => {
    const f = setup({ workflows: ["./bad", "./good"], routines: [{ inline: routine("daily", "good") }] })
    mkdirSync(join(f.cardDir, "bad"), { recursive: true })
    writeFileSync(join(f.cardDir, "bad/WORKFLOW.md"), "---\n: [unclosed\n---\n")
    wfFile(join(f.cardDir, "good/WORKFLOW.md"), "good")
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("workflows[0]") && e.error.includes("not valid"))).toBe(true)
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
  })
})
