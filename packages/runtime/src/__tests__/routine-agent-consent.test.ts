/**
 * Agent routines, switched on by a person: stored consent bound to schedule + target,
 * the cron it gets (created as the owning agent), cleanup by card state, and the
 * tool / REST inputs that switch them.
 */

import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { CronJob, CronScheduler } from "../automation/cron-scheduler.js"
import { createRoutineRegistrar, type RoutineRegistrar } from "../automation/routine-registrar.js"
import { createAgentRoutineReader } from "../routines/agent-routine-source.js"
import { routineSetEnabledSchema } from "../routines/routine-list.js"
import { parseSetEnabledInput } from "../routines/agent-routine-consent.js"
import { handleRoutineDefs } from "../http/routes/routines.js"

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
  const d = mkdtempSync(join(tmpdir(), "agent-consent-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const routine = (id: string, extra: Record<string, unknown> = {}) => ({
  schema: "routine/v1",
  id,
  description: `routine ${id}`,
  schedule: { kind: "cron", cron: "0 4 * * *" },
  target: { tool: "ping" },
  ...extra,
})

function write(path: string, frontmatter: unknown): string {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `---\n${JSON.stringify(frontmatter)}\n---\n\nbody\n`)
  return path
}

const writeCard = (workspace: string, agentId: string, routines: unknown[]): string =>
  write(join(workspace, ".agents", agentId, "AGENT.md"), { schema: "agent/v1", id: agentId, description: `agent ${agentId}`, model: "test-model", routines })

function setup(routines: unknown[] = [{ inline: routine("daily") }]) {
  const workspace = tmp()
  const state = tmp()
  const cardPath = writeCard(workspace, "coach", routines)
  const cron = fakeCron()
  const statePath = join(state, "routine-jobs.json")
  const agentConsentPath = join(state, "routine-consent.json")
  // A new registrar AND a new reader: what a daemon restart gives, on the same state files.
  const make = (extra: Partial<Parameters<typeof createRoutineRegistrar>[0]> = {}) =>
    createRoutineRegistrar({
      workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({ content: [{ text: "ok" }] }),
      agentRoutines: createAgentRoutineReader({ workspace }),
      statePath,
      agentConsentPath,
      ...extra,
    })
  return { workspace, cardPath, cron, statePath, agentConsentPath, make, registrar: make() }
}

const NAME = "agent:coach/daily"
const labels = (cron: CronScheduler): string[] => cron.list().map(j => j.label ?? "").sort()

describe("agent routine consent and cron", () => {
  it("gives a switched-on routine a cron created as the owning agent, and keeps it across a reconcile and a restart", async () => {
    const f = setup()
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    const r = await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(r.registered).toEqual([NAME])
    expect(f.cron.list()).toHaveLength(1)
    expect(f.cron.list()[0]!.createdBy).toEqual({ kind: "agent", cardKey: "coach", agentId: "coach" })
    expect(f.cron.list()[0]!.ownedBy).toBeUndefined()
    expect(f.registrar.list()[0]!.enabled).toBe(true)
    const again = await f.registrar.reconcile()
    expect(again.registered).toEqual([NAME])
    expect(f.cron.list()).toHaveLength(1)
    const restarted = f.make()
    const after = await restarted.reconcile()
    expect(after.registered).toEqual([NAME])
    expect(after.removed).toEqual([])
    expect(f.cron.list()).toHaveLength(1)
    expect(restarted.list()[0]!.enabled).toBe(true)
  })

  it("never counts enabled: true in the card as consent", async () => {
    const f = setup([{ inline: routine("daily", { enabled: true }) }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    expect(f.registrar.list()[0]!.enabled).toBe(false)
  })

  it("switches it off and deletes the cron when the schedule or the target changes, but not the description", async () => {
    const f = setup()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    writeCard(f.workspace, "coach", [{ inline: routine("daily", { description: "reworded" }) }])
    const same = await f.registrar.reconcile()
    expect(same.errors).toEqual([])
    expect(f.cron.list()).toHaveLength(1)

    writeCard(f.workspace, "coach", [{ inline: routine("daily", { schedule: { kind: "cron", cron: "0 5 * * *" } }) }])
    const changed = await f.registrar.reconcile()
    expect(changed.errors.some(e => e.error.includes(NAME) && e.error.includes("schedule or target changed"))).toBe(true)
    expect(f.cron.list()).toEqual([])
    const listed = f.registrar.list()[0]!
    expect(listed.enabled).toBe(false)
    expect(listed.consentRevoked).toContain("schedule or target changed")
    // Still off on later passes, and after a restart.
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    await f.make().reconcile()
    expect(f.cron.list()).toEqual([])

    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
    expect(f.registrar.list()[0]!.consentRevoked).toBeUndefined()
    writeCard(f.workspace, "coach", [{ inline: routine("daily", { schedule: { kind: "cron", cron: "0 5 * * *" }, target: { tool: "pong" } }) }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
  })

  it("deletes only its own cron when the entry is removed or the card is deleted, and a card that comes back unchanged is on again", async () => {
    const f = setup([{ inline: routine("daily") }, { inline: routine("weekly") }])
    writeCard(f.workspace, "other", [{ inline: routine("daily") }])
    write(join(f.workspace, ".routines/ws/ROUTINE.md"), routine("ws", { enabled: true }))
    await f.registrar.reconcile()
    for (const name of [NAME, "agent:coach/weekly", "agent:other/daily"]) await f.registrar.setAppRoutineEnabled(name, true)
    expect(labels(f.cron)).toEqual(["routine:agent:coach/daily", "routine:agent:coach/weekly", "routine:agent:other/daily", "routine:ws"])

    writeCard(f.workspace, "coach", [{ inline: routine("daily") }])
    const dropped = await f.registrar.reconcile()
    expect(dropped.removed).toHaveLength(1)
    expect(labels(f.cron)).toEqual(["routine:agent:coach/daily", "routine:agent:other/daily", "routine:ws"])

    rmSync(join(f.workspace, ".agents/coach"), { recursive: true })
    await f.registrar.reconcile()
    expect(labels(f.cron)).toEqual(["routine:agent:other/daily", "routine:ws"])

    writeCard(f.workspace, "coach", [{ inline: routine("daily") }])
    const back = await f.make().reconcile()
    expect(back.registered).toContain(NAME)
    expect(labels(f.cron)).toEqual(["routine:agent:coach/daily", "routine:agent:other/daily", "routine:ws"])
  })

  it("keeps an unreadable card's crons, also after a restart, without freezing other agents' cleanup", async () => {
    const f = setup()
    writeCard(f.workspace, "other", [{ inline: routine("daily") }])
    await f.registrar.reconcile()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    await f.registrar.setAppRoutineEnabled("agent:other/daily", true)
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).cardOwners).toEqual({ [f.cardPath]: "agent:coach", [join(f.workspace, ".agents/other/AGENT.md")]: "agent:other" })

    writeFileSync(f.cardPath, "---\nid: [unclosed\n---\n")
    writeCard(f.workspace, "other", [])
    const restarted = f.make()
    const r = await restarted.reconcile()
    expect(r.errors.some(e => e.file === f.cardPath && e.error.includes("not readable"))).toBe(true)
    expect(labels(f.cron)).toEqual(["routine:agent:coach/daily"])
    expect(r.removed).toHaveLength(1)
  })

  it("keeps the job and its owner when its target stops resolving, so an unreadable card later does not lose it", async () => {
    const workspace = tmp()
    const appDir = tmp()
    const state = tmp()
    const cardPath = write(join(appDir, "coach/AGENT.md"), { schema: "agent/v1", id: "coach", description: "coach", model: "m", routines: [{ inline: routine("daily", { target: { workflow: { ref: "wf" } } }) }] })
    let workflows: { id: string; path: string }[] = [{ id: "wf", path: join(appDir, "wf.md") }]
    const cron = fakeCron()
    const statePath = join(state, "routine-jobs.json")
    const make = () =>
      createRoutineRegistrar({
        workspace,
        cronScheduler: cron,
        dispatchTool: async () => ({}),
        agentRoutines: createAgentRoutineReader({ workspace, apps: () => [{ appId: "notes", appDir, workflows, agents: [{ id: "coach", path: cardPath }] }] }),
        statePath,
        agentConsentPath: join(state, "routine-consent.json"),
      })
    const name = "agent:app/notes/coach/daily"
    const first = make()
    await first.reconcile()
    await first.setAppRoutineEnabled(name, true)
    workflows = []
    await first.reconcile()
    expect(JSON.parse(readFileSync(statePath, "utf8")).owners).toEqual({ [name]: "agent:app/notes/coach" })
    writeFileSync(cardPath, "---\nid: [unclosed\n---\n")
    const r = await make().reconcile()
    expect(r.removed).toEqual([])
    expect(cron.list()).toHaveLength(1)
  })

  it("switches a routine off when its card is unreadable or gone, and refuses a name nobody knows", async () => {
    const f = setup()
    await f.registrar.reconcile()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    writeFileSync(f.cardPath, "---\nid: [unclosed\n---\n")
    await f.registrar.reconcile()
    expect(f.cron.list()).toHaveLength(1)
    await f.registrar.setAppRoutineEnabled(NAME, false)
    expect(f.cron.list()).toEqual([])
    writeCard(f.workspace, "coach", [{ inline: routine("daily") }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])

    await f.registrar.setAppRoutineEnabled(NAME, true)
    rmSync(join(f.workspace, ".agents/coach"), { recursive: true })
    await f.registrar.reconcile()
    await f.registrar.setAppRoutineEnabled(NAME, false)
    writeCard(f.workspace, "coach", [{ inline: routine("daily") }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    await expect(f.registrar.setAppRoutineEnabled("agent:coach/never-declared", false)).rejects.toThrow(/not found/)
  })

  it("loads a state file written before card owners existed", async () => {
    const f = setup()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    writeFileSync(f.statePath, JSON.stringify({ registered: [NAME], owners: { [NAME]: "agent:coach" } }))
    const r = await f.make().reconcile()
    expect(r.registered).toEqual([NAME])
    expect(f.cron.list()).toHaveLength(1)
  })

  it("switches a routine whose id contains / on and off, by its full name", async () => {
    const f = setup([{ inline: routine("team/daily") }])
    const name = "agent:coach/team/daily"
    await f.registrar.reconcile()
    await f.registrar.setAppRoutineEnabled(name, true)
    expect(labels(f.cron)).toEqual([`routine:${name}`])
    await f.registrar.setAppRoutineEnabled(name, false)
    expect(f.cron.list()).toEqual([])
    await expect(f.registrar.setAppRoutineEnabled("agent:coach/team", true)).rejects.toThrow(/not found/)
    await expect(f.registrar.setAppRoutineEnabled("agent:nobody/daily", true)).rejects.toThrow(/not found/)
  })

  it("refuses to trigger an off agent routine and runs an on one, and refuses one whose card changed", async () => {
    const f = setup()
    const calls: string[] = []
    const registrar = f.make({ dispatchTool: async tool => (calls.push(tool), { content: [{ text: "ok" }] }) })
    await expect(registrar.trigger(NAME)).rejects.toThrow(/switched off/)
    expect(calls).toEqual([])
    await registrar.setAppRoutineEnabled(NAME, true)
    expect((await registrar.trigger(NAME)).ok).toBe(true)
    expect(calls).toEqual(["ping"])
    writeCard(f.workspace, "coach", [{ inline: routine("daily", { target: { tool: "pong" } }) }])
    await expect(registrar.trigger(NAME)).rejects.toThrow(/switched off/)
    expect(calls).toEqual(["ping"])
  })

  it("keeps an existing cron whose target no longer resolves, and gives a new routine none", async () => {
    const workspace = tmp()
    const appDir = tmp()
    const state = tmp()
    const cardPath = write(join(appDir, "coach/AGENT.md"), { schema: "agent/v1", id: "coach", description: "coach", model: "m", routines: [{ inline: routine("daily", { target: { workflow: { ref: "wf" } } }) }] })
    let workflows: { id: string; path: string }[] = [{ id: "wf", path: join(appDir, "wf.md") }]
    const cron = fakeCron()
    const make = () =>
      createRoutineRegistrar({
        workspace,
        cronScheduler: cron,
        dispatchTool: async () => ({}),
        agentRoutines: createAgentRoutineReader({ workspace, apps: () => [{ appId: "notes", appDir, workflows, agents: [{ id: "coach", path: cardPath }] }] }),
        agentConsentPath: join(state, "routine-consent.json"),
      })
    const registrar = make()
    const name = "agent:app/notes/coach/daily"
    await registrar.reconcile()
    await registrar.setAppRoutineEnabled(name, true)
    expect(cron.list()).toHaveLength(1)
    workflows = []
    const r = await registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("target does not resolve") && e.error.includes("kept"))).toBe(true)
    expect(r.removed).toEqual([])
    expect(cron.list()).toHaveLength(1)
    // A new routine (no cron yet) with an unresolvable target gets none.
    cron.delete(cron.list()[0]!.id)
    const fresh = await make().reconcile()
    expect(fresh.errors.some(e => e.error.includes("target does not resolve"))).toBe(true)
    expect(cron.list()).toEqual([])
  })
})

describe("routine_set_enabled inputs", () => {
  const cases: Array<[string, unknown, boolean]> = [
    ["a ref and a boolean", { ref: "agent:coach/daily", enabled: true }, true],
    ["an unknown field", { ref: "agent:coach/daily", enabled: true, force: true }, false],
    ["a missing enabled", { ref: "agent:coach/daily" }, false],
    ["a non-boolean enabled", { ref: "agent:coach/daily", enabled: "yes" }, false],
    ["an empty ref", { ref: "", enabled: true }, false],
  ]
  it.each(cases)("the tool schema and the shared REST parser agree on %s", (_label, input, ok) => {
    expect(routineSetEnabledSchema.safeParse(input).success).toBe(ok)
    expect(parseSetEnabledInput(input).ok).toBe(ok)
  })

  async function post(path: string, body: unknown, setApp: RoutineRegistrar["setAppRoutineEnabled"]): Promise<{ status: number; body: Record<string, unknown> }> {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: "POST", headers: {} }) as unknown as IncomingMessage
    let status = 0
    let out = ""
    const res = { writeHead: (s: number) => void (status = s), end: (b: string) => void (out = b) } as unknown as ServerResponse
    const registrar = { setAppRoutineEnabled: setApp } as unknown as RoutineRegistrar
    expect(await handleRoutineDefs(req, res, path, registrar)).toBe(true)
    return { status, body: JSON.parse(out) }
  }

  it("the REST route takes an agent routine by its full name, raw or encoded, and refuses an unknown field", async () => {
    const calls: Array<[string, boolean]> = []
    const set: RoutineRegistrar["setAppRoutineEnabled"] = async (ref, enabled) => (calls.push([ref, enabled]), { registered: [], skipped: [], removed: [], errors: [] })
    expect((await post("/routine-defs/agent:coach%2Fteam%2Fdaily/enabled", { enabled: true }, set)).status).toBe(200)
    expect((await post("/routine-defs/agent:coach/daily/enabled", { enabled: false }, set)).status).toBe(200)
    expect(calls).toEqual([["agent:coach/team/daily", true], ["agent:coach/daily", false]])
    for (const bad of [{ enabled: true, force: true }, { enabled: true, ref: "x" }, { enabled: "yes" }, {}]) {
      expect((await post("/routine-defs/agent:coach%2Fdaily/enabled", bad, set)).status).toBe(400)
    }
    expect(calls).toHaveLength(2)
  })
})

describe("routine_set_enabled MCP tool", () => {
  it("switches an agent routine on and refuses an unknown field", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js")
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
    const { registerOrchestrationTools } = await import("../orchestration/orchestration-tools.js")
    const { createEventRing } = await import("../event-ring.js")
    const { createSessionEventBus } = await import("../sessions/event-bus.js")
    const { createSessionsRegistry } = await import("../sessions/sessions.js")
    const f = setup()
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persistPath: join(tmp(), "sessions.json") })
    const server = new McpServer({ name: "consent-test", version: "0.0.0" })
    registerOrchestrationTools(server, { registry, sessionEvents, eventRing: createEventRing(), routineRegistrar: f.registrar })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "consent-test-client", version: "0.0.0" })
    await client.connect(clientTransport)
    const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "routine_set_enabled", arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> }
    const bad = await call({ ref: NAME, enabled: true, force: true })
    expect(bad.isError).toBe(true)
    expect(f.cron.list()).toEqual([])
    const ok = await call({ ref: NAME, enabled: true })
    expect(ok.isError).toBeFalsy()
    expect(f.cron.list()).toHaveLength(1)
  })
})
