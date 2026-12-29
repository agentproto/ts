import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import type { CronScheduler } from "../../automation/cron-scheduler.js"
import type { AppRegistry } from "../../apps/registry.js"
import { loadWorkspacesConfigSync } from "../../config/workspaces-config.js"
import { notifyAgentCreated, type CardWatchFn } from "../card-watch.js"
import { createDaemonRoutineRegistrar } from "../reconcile-supervisor.js"

const dirs: string[] = []
const savedHome = process.env.AGENTPROTO_HOME
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-supervisor-"))
  dirs.push(dir)
  return dir
}
beforeEach(() => {
  process.env.AGENTPROTO_HOME = tmp()
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = savedHome
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const workspace = tmp()
  const cardDir = join(workspace, ".agents", "coach")
  mkdirSync(cardDir, { recursive: true })
  writeFileSync(join(cardDir, "AGENT.md"), `---\nschema: agent/v1\nid: "coach"\ndescription: Agent coach\nmodel: test-model\n---\n\nYou are coach.\n`)
  const watched = new Map<string, { closed: boolean }>()
  const watch: CardWatchFn = path => {
    const w = { closed: false }
    watched.set(path, w)
    return { close: () => void (w.closed = true) }
  }
  const timers: Array<() => void> = []
  const clock = {
    setTimeout: (fn: () => void) => (timers.push(fn), timers.length),
    clearTimeout: () => undefined,
  }
  const onReconciled = vi.fn(async () => undefined)
  const cron = { list: () => [], get: () => undefined, delete: () => undefined } as unknown as CronScheduler
  const appRegistry = { listApps: () => [], getApp: () => undefined } as unknown as AppRegistry
  const supervisor = createDaemonRoutineRegistrar({
    workspace,
    hostEvents: () => [],
    cronScheduler: cron,
    dispatchTool: async () => undefined,
    appRegistry: () => appRegistry,
    onReconciled,
    onMissing: () => undefined,
    cardWatch: { watch, clock },
  })
  return { workspace, cardDir, watched, timers, supervisor, onReconciled }
}

describe("daemon routine supervisor card watch", () => {
  it("a reconcile hands the card folders to the watcher, and stop closes them", async () => {
    const h = setup()
    await h.supervisor.registrar.reconcile({ skipOnReconciled: true })
    expect([...h.watched.keys()].sort()).toEqual([h.cardDir, join(h.workspace, ".agents")].sort())
    h.supervisor.stop()
    expect([...h.watched.values()].every(w => w.closed)).toBe(true)
  })

  it("create_agent's notification schedules a reconcile, and stop unsubscribes", async () => {
    const h = setup()
    notifyAgentCreated(h.workspace)
    expect(h.timers.length).toBeGreaterThan(0)
    h.supervisor.stop()
    const before = h.timers.length
    notifyAgentCreated(h.workspace)
    expect(h.timers.length).toBe(before)
  })

  it("a fired card change runs the registrar reconcile", async () => {
    const h = setup()
    notifyAgentCreated(h.workspace)
    for (const fn of h.timers.splice(0)) fn()
    await vi.waitFor(() => expect(h.onReconciled).toHaveBeenCalled())
    h.supervisor.stop()
  })
})

describe("daemon routine registry sources", () => {
  it("resolves refs from both workflow roots of an unregistered served workspace", async () => {
    const h = setup()
    const write = (file: string, frontmatter: object) => {
      mkdirSync(join(file, ".."), { recursive: true })
      writeFileSync(file, `---\n${JSON.stringify(frontmatter)}\n---\n`)
    }
    const first = join(h.workspace, ".workflows", "report", "WORKFLOW.md")
    const second = join(h.workspace, ".agentproto", "workflows", "digest", "WORKFLOW.md")
    for (const [file, id] of [[first, "report"], [second, "digest"]] as const) {
      write(file, {
        name: id, id, description: id, version: "0.1.0", inputs: {}, outputs: {},
        steps: [{ id: "run", kind: "tool", tool: "noop" }],
      })
    }
    const routine = (id: string, ref: string) => ({
      schema: "routine/v1", id, description: id, schedule: { kind: "cron", cron: "0 4 * * *" },
      target: { workflow: { ref } },
    })
    write(join(h.workspace, ".routines", "daily", "ROUTINE.md"), routine("daily", "report"))
    write(join(h.cardDir, "AGENT.md"), {
      schema: "agent/v1", id: "coach", description: "Agent coach", model: "test-model",
      routines: [{ inline: routine("daily", "digest") }],
    })
    try {
      expect(loadWorkspacesConfigSync().workspaces).toEqual([])
      const result = await h.supervisor.registrar.inspect!()
      expect(result.routines).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "daily", targetCall: { tool: "workflow_run_file", inputs: expect.objectContaining({ path: first }) } }),
        expect.objectContaining({
          id: "agent:coach/daily", fingerprint: expect.stringMatching(/:[a-f0-9]{64}$/),
          targetCall: { tool: "workflow_run_file", inputs: expect.objectContaining({ path: second }) },
        }),
      ]))
    } finally {
      h.supervisor.stop()
    }
  })
})
