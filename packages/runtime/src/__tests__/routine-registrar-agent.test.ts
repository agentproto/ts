/**
 * Agent routines: the `routines` an AGENT.md declares are read for workspace
 * cards and app cards, listed with their owner, and always registered off.
 */

import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import type { CronJob, CronScheduler } from "../automation/cron-scheduler.js"
import { createRoutineRegistrar } from "../automation/routine-registrar.js"
import { createAgentRoutineReader } from "../routines/agent-routine-source.js"

function fakeCron(): CronScheduler {
  const jobs = new Map<string, CronJob>()
  let n = 0
  return {
    async create({ label, schedule, recurring = true, action }) {
      const id = `c${++n}`
      const job = { id, ...(label ? { label } : {}), schedule, recurring, action, createdAt: "", active: true } as CronJob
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
  const d = mkdtempSync(join(tmpdir(), "agent-routines-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const cronFm = (id: string, extra: Record<string, unknown> = {}) => ({
  schema: "routine/v1",
  id,
  description: `routine ${id}`,
  schedule: { kind: "cron", cron: "0 4 * * *" },
  target: { tool: "ping" },
  ...extra,
})

function write(path: string, frontmatter: unknown, body = "body"): string {
  mkdirSync(join(path, ".."), { recursive: true })
  // JSON is valid YAML, so ids starting with `@` stay quoted.
  writeFileSync(path, `---\n${JSON.stringify(frontmatter)}\n---\n\n${body}\n`)
  return path
}

const card = (id: string, routines: unknown[], extra: Record<string, unknown> = {}) => ({
  schema: "agent/v1",
  id,
  description: `agent ${id}`,
  model: "test-model",
  routines,
  ...extra,
})

type Kind = "workspace" | "app"

function setup(kind: Kind, routines: unknown[], agentId = "coach") {
  const workspace = tmp()
  const appDir = tmp()
  const root = kind === "app" ? appDir : workspace
  const cardPath = kind === "app" ? join(appDir, "agents", agentId, "AGENT.md") : join(workspace, ".agents", agentId, "AGENT.md")
  write(cardPath, card(agentId, routines))
  const apps = () => (kind === "app" ? [{ appId: "notes", appDir, workflows: [], agents: [{ id: agentId, path: cardPath }] }] : [])
  const cardKey = kind === "app" ? `app/notes/${agentId}` : agentId
  const cron = fakeCron()
  const reader = createAgentRoutineReader({ workspace, apps })
  const make = (extra: Partial<Parameters<typeof createRoutineRegistrar>[0]> = {}) =>
    createRoutineRegistrar({
      workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      agentRoutines: reader,
      ...extra,
    })
  return { workspace, root, cardPath, cardDir: join(cardPath, ".."), cardKey, cron, make, registrar: make() }
}

describe.each<Kind>(["workspace", "app"])("agent routines of a %s card", kind => {
  it("lists every entry shape with its owner, off, and creates no cron", async () => {
    const f = setup(kind, [
      "./routines/file.md",
      "./routines/folder",
      { file: "./routines/object.md" },
      { inline: cronFm("inline-one") },
      { inline: { id: "bare-inline", schedule: { kind: "cron", cron: "0 5 * * *" }, target: { tool: "ping" } } },
    ])
    write(join(f.cardDir, "routines/file.md"), cronFm("from-file", { enabled: true }))
    write(join(f.cardDir, "routines/folder/ROUTINE.md"), cronFm("from-folder"))
    write(join(f.cardDir, "routines/object.md"), cronFm("from-object"))
    const r = await f.registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(r.registered).toEqual([])
    expect(f.cron.list()).toEqual([])
    const listed = f.registrar.list()
    expect(listed.map(x => x.id).sort()).toEqual(
      ["from-file", "from-folder", "from-object", "inline-one", "bare-inline"].map(id => `agent:${f.cardKey}/${id}`).sort(),
    )
    for (const x of listed) {
      expect(x.owner).toBe(`agent:${f.cardKey}`)
      expect(x.source).toBe("agent")
      expect(x.enabled).toBe(false)
    }
    const bare = listed.find(x => x.id.endsWith("/bare-inline"))!
    expect(bare.description).toContain("bare-inline")
    expect(bare.schema).toBe("routine/v1")
  })

  it("starts a path without ./ at the root of the card's origin", async () => {
    const f = setup(kind, ["shared/ROUTINE.md"])
    write(join(f.root, "shared/ROUTINE.md"), cronFm("shared"))
    const r = await f.registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(f.registrar.list().map(x => x.id)).toEqual([`agent:${f.cardKey}/shared`])
  })

  it("reports bad entries without blocking the others", async () => {
    const f = setup(kind, [
      { inline: { schedule: { kind: "cron", cron: "0 4 * * *" }, target: { tool: "ping" } } },
      "@acme/shared-routine",
      "./../outside.md",
      "../root-outside.md",
      join(tmpdir(), "absolute-routine.md"),
      { inline: cronFm("ticker", { schedule: { kind: "interval", every: "5m" } }) },
      "./good.md",
    ])
    write(join(f.cardDir, "good.md"), cronFm("good"))
    write(join(f.cardDir, "../outside.md"), cronFm("outside"))
    const r = await f.registrar.reconcile()
    expect(f.registrar.list().map(x => x.id)).toEqual([`agent:${f.cardKey}/good`])
    const text = r.errors.map(e => e.error).join("\n")
    expect(text).toContain("an inline routine needs an id")
    expect(text).toContain("routine_ref_unresolvable")
    expect(text).toContain("leaves the card's folder")
    expect(text).toContain("leaves its root")
    expect(text).toContain("must be relative")
    expect(text).toContain("only 'cron' is scheduled")
  })

  it("keeps the owner state when the card becomes unreadable, and reports it", async () => {
    const f = setup(kind, ["./aa.md"])
    write(join(f.cardDir, "aa.md"), cronFm("aa"))
    const name = `agent:${f.cardKey}/aa`
    const owner = `agent:${f.cardKey}`
    // One pass while the card reads, so the reader knows which owner the card path belongs to.
    const first = await f.registrar.reconcile()
    expect(first.skipped).toEqual([{ id: name, reason: "agent routine, registered disabled" }])
    // A job this card owns (a later lot creates them), recorded in the state file as after a restart.
    await f.cron.create({ label: `routine:${name}`, schedule: "0 4 * * *", recurring: true, action: { kind: "tool", tool: "ping", inputs: {} }, createdBy: { kind: "system" } })
    const statePath = join(tmp(), "state.json")
    writeFileSync(statePath, JSON.stringify({ registered: [name], owners: { [name]: owner } }))
    const registrar = f.make({ statePath })
    writeFileSync(f.cardPath, "---\nid: [unclosed\n---\n")
    const r = await registrar.reconcile()
    expect(r.errors.some(e => e.file === f.cardPath && e.error.includes("not readable"))).toBe(true)
    expect(r.removed).toEqual([])
    expect(f.cron.list().map(j => j.label)).toEqual([`routine:${name}`])
    expect(JSON.parse(readFileSync(statePath, "utf8")).owners).toEqual({ [name]: owner })
  })

  it("refuses to trigger an agent routine, while a workspace routine can still be triggered", async () => {
    const f = setup(kind, [{ inline: cronFm("daily") }])
    write(join(f.workspace, ".routines/ws/ROUTINE.md"), cronFm("ws"))
    const calls: string[] = []
    const registrar = f.make({ dispatchTool: async tool => (calls.push(tool), { content: [{ text: "ok" }] }) })
    await expect(registrar.trigger(`agent:${f.cardKey}/daily`)).rejects.toThrow(/agent routines are off and cannot be switched on yet/)
    expect(calls).toEqual([])
    expect((await registrar.trigger("ws")).ok).toBe(true)
    expect(calls).toEqual(["ping"])
  })

  it("does not follow a symlink out of the card's folder, for a file or a folder entry", async () => {
    const f = setup(kind, ["./link.md", "./linkdir", "./ok.md"])
    const outside = tmp()
    write(join(outside, "ROUTINE.md"), cronFm("escaped"))
    symlinkSync(join(outside, "ROUTINE.md"), join(f.cardDir, "link.md"))
    mkdirSync(join(f.cardDir, "linkdir"))
    symlinkSync(join(outside, "ROUTINE.md"), join(f.cardDir, "linkdir", "ROUTINE.md"))
    write(join(f.cardDir, "ok.md"), cronFm("ok"))
    const r = await f.registrar.reconcile()
    expect(f.registrar.list().map(x => x.id)).toEqual([`agent:${f.cardKey}/ok`])
    expect(r.errors.filter(e => e.error.includes("leaves the card's folder"))).toHaveLength(2)
  })
})

describe("agent routines: one file, one source", () => {
  it("lists a file declared by .routines/ and by a card once", async () => {
    const f = setup("workspace", [".routines/dup/ROUTINE.md", "./own.md"])
    write(join(f.workspace, ".routines", "dup", "ROUTINE.md"), cronFm("dup"))
    write(join(f.cardDir, "own.md"), cronFm("own"))
    const r = await f.registrar.reconcile()
    expect(f.registrar.list().map(x => x.id)).toEqual(["dup", "agent:coach/own"])
    expect(r.errors.map(e => e.error).join("\n")).toContain("already declared by another source")
    expect(f.cron.list().map(j => j.label)).toEqual(["routine:dup"])
  })
})

/** The cleanup core: what happens to a job an agent owner holds, by the state of its card. */
describe("agent routines: cleanup by card state", () => {
  const job = (cron: CronScheduler, label: string) =>
    cron.create({ label: `routine:${label}`, schedule: "0 4 * * *", recurring: true, action: { kind: "tool", tool: "ping", inputs: {} }, createdBy: { kind: "system" } })

  /** A workspace card `coach`, a live workspace routine and a live app routine, and a seeded agent job owned by `owner`. */
  async function seeded(name: string, owner: string, extra: { appAgent?: boolean } = {}) {
    const workspace = tmp()
    const appDir = tmp()
    const cardPath = write(join(workspace, ".agents/coach/AGENT.md"), card("coach", [{ inline: cronFm("x") }]))
    write(join(workspace, ".routines/ws/ROUTINE.md"), cronFm("ws"))
    const appFile = write(join(appDir, "routines/nightly/ROUTINE.md"), cronFm("nightly"))
    const appCard = write(join(appDir, "agents/coach/AGENT.md"), card("coach", [{ inline: cronFm("x") }]))
    const cron = fakeCron()
    const reader = createAgentRoutineReader({
      workspace,
      apps: () => [{ appId: "notes", appDir, workflows: [], agents: extra.appAgent ? [{ id: "coach", path: appCard }] : [] }],
    })
    const base = {
      workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      agentRoutines: reader,
      appRoutines: () => [{ appId: "notes", id: "nightly", file: appFile, appDir, workflows: [] }],
      appRoutineEnabled: () => true,
    }
    await createRoutineRegistrar(base).reconcile() // primes the reader, registers the workspace and app jobs
    await job(cron, name)
    const statePath = join(tmp(), "state.json")
    writeFileSync(statePath, JSON.stringify({ registered: [name], owners: { [name]: owner } }))
    return { workspace, cardPath, cron, registrar: createRoutineRegistrar({ ...base, statePath }) }
  }
  const labels = (cron: CronScheduler) => cron.list().map(j => j.label).sort()

  it.each(["the card folder", "only AGENT.md"])("deletes the job when %s is removed, and leaves the other sources' jobs", async removal => {
    const f = await seeded("agent:coach/x", "agent:coach")
    if (removal === "the card folder") rmSync(join(f.cardPath, ".."), { recursive: true })
    else rmSync(f.cardPath)
    const r = await f.registrar.reconcile()
    expect(r.removed).toHaveLength(1)
    expect(labels(f.cron)).toEqual(["routine:notes/nightly", "routine:ws"])
  })

  it("keeps the job when the card cannot be read, and reports it", async () => {
    const f = await seeded("agent:coach/x", "agent:coach")
    writeFileSync(f.cardPath, "---\nid: [unclosed\n---\n")
    const r = await f.registrar.reconcile()
    expect(r.removed).toEqual([])
    expect(r.errors.some(e => e.file === f.cardPath)).toBe(true)
    expect(labels(f.cron)).toEqual(["routine:agent:coach/x", "routine:notes/nightly", "routine:ws"])
  })

  it("deletes an app agent's job when a workspace card with the same id shadows it", async () => {
    const f = await seeded("agent:app/notes/coach/x", "agent:app/notes/coach", { appAgent: true })
    const r = await f.registrar.reconcile()
    expect(r.removed).toHaveLength(1)
    expect(labels(f.cron)).toEqual(["routine:notes/nightly", "routine:ws"])
  })
})

describe("agent routines: shadowed and unlisted apps", () => {
  it("reads only the workspace card when it shadows an app's agent with the same id", async () => {
    const workspace = tmp()
    const appDir = tmp()
    write(join(workspace, ".agents/coach/AGENT.md"), card("coach", [{ inline: cronFm("mine") }]))
    const p = write(join(appDir, "coach/AGENT.md"), card("coach", [{ inline: cronFm("theirs") }]))
    const registrar = createRoutineRegistrar({
      workspace,
      cronScheduler: fakeCron(),
      dispatchTool: async () => ({}),
      agentRoutines: createAgentRoutineReader({ workspace, apps: () => [{ appId: "notes", appDir, workflows: [], agents: [{ id: "coach", path: p }] }] }),
    })
    await registrar.reconcile()
    expect(registrar.list().map(x => x.id)).toEqual(["agent:coach/mine"])
  })

  it("prunes no app agent owner when the app list cannot be read", async () => {
    const workspace = tmp()
    const appDir = tmp()
    const p = write(join(appDir, "coach/AGENT.md"), card("coach", [{ inline: cronFm("daily") }]))
    let failing = false
    const cron = fakeCron()
    const registrar = createRoutineRegistrar({
      workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({}),
      agentRoutines: createAgentRoutineReader({
        workspace,
        apps: () => {
          if (failing) throw new Error("registry unreadable")
          return [{ appId: "notes", appDir, workflows: [], agents: [{ id: "coach", path: p }] }]
        },
      }),
    })
    await registrar.reconcile()
    const name = "agent:app/notes/coach/daily"
    await cron.create({ label: `routine:${name}`, schedule: "0 4 * * *", recurring: true, action: { kind: "tool", tool: "ping", inputs: {} }, createdBy: { kind: "system" } })
    failing = true
    const r = await registrar.reconcile()
    expect(r.errors.some(e => e.error.includes("app agents not readable"))).toBe(true)
    expect(r.removed).toEqual([])
    expect(cron.list().map(j => j.label)).toEqual([`routine:${name}`])
    failing = false
    const back = await registrar.reconcile()
    expect(back.removed).toHaveLength(1)
  })
})

describe("agent routines: names and owners", () => {
  it("names routines per card key, so two apps shipping one agent id both get theirs", async () => {
    const workspace = tmp()
    const a = tmp()
    const b = tmp()
    const pa = write(join(a, "coach/AGENT.md"), card("coach", [{ inline: cronFm("daily") }]))
    const pb = write(join(b, "coach/AGENT.md"), card("coach", [{ inline: cronFm("daily") }]))
    const registrar = createRoutineRegistrar({
      workspace,
      cronScheduler: fakeCron(),
      dispatchTool: async () => ({}),
      agentRoutines: createAgentRoutineReader({
        workspace,
        apps: () => [
          { appId: "one", appDir: a, workflows: [], agents: [{ id: "coach", path: pa }] },
          { appId: "two", appDir: b, workflows: [], agents: [{ id: "coach", path: pb }] },
        ],
      }),
    })
    await registrar.reconcile()
    expect(registrar.list().map(x => [x.id, x.owner])).toEqual([
      ["agent:app/one/coach/daily", "agent:app/one/coach"],
      ["agent:app/two/coach/daily", "agent:app/two/coach"],
    ])
  })

  it("registers neither routine when two (card, routine) pairs give one name", async () => {
    const workspace = tmp()
    const appDir = tmp()
    // Workspace agent `app` with routine `notes/coach/daily` and app `notes`'s agent `coach` with routine `daily`.
    write(join(workspace, ".agents/app/AGENT.md"), card("app", [{ inline: cronFm("notes/coach/daily") }]))
    const p = write(join(appDir, "coach/AGENT.md"), card("coach", [{ inline: cronFm("daily") }]))
    const registrar = createRoutineRegistrar({
      workspace,
      cronScheduler: fakeCron(),
      dispatchTool: async () => ({}),
      agentRoutines: createAgentRoutineReader({
        workspace,
        apps: () => [{ appId: "notes", appDir, workflows: [], agents: [{ id: "coach", path: p }] }],
      }),
    })
    const r = await registrar.reconcile()
    expect(registrar.list()).toEqual([])
    expect(r.errors.filter(e => e.error.includes("declared more than once"))).toHaveLength(2)
  })

  it("never schedules, even when the card writes enabled: true, and does not touch the other sources", async () => {
    const f = setup("workspace", [{ inline: cronFm("daily", { enabled: true }) }])
    write(join(f.workspace, ".routines/ws/ROUTINE.md"), cronFm("ws"))
    const r = await f.registrar.reconcile()
    expect(r.registered).toEqual(["ws"])
    expect(f.cron.list().map(j => j.label)).toEqual(["routine:ws"])
    expect(r.skipped).toEqual([{ id: "agent:coach/daily", reason: "agent routine, registered disabled" }])
    expect(f.registrar.list().find(x => x.id === "ws")).toMatchObject({ owner: "workspace", source: "workspace", enabled: true })
  })
})

describe("agent routines: extends (what the card loader returns)", () => {
  it("does not merge a parent's routines into the card that extends it", async () => {
    const workspace = tmp()
    write(join(workspace, ".agents/base/AGENT.md"), card("base", [{ inline: cronFm("base-daily") }]))
    write(join(workspace, ".agents/child/AGENT.md"), card("child", [{ inline: cronFm("child-daily") }], { extends: "base" }))
    write(join(workspace, ".agents/bare/AGENT.md"), card("bare", [], { extends: "base" }))
    const registrar = createRoutineRegistrar({
      workspace,
      cronScheduler: fakeCron(),
      dispatchTool: async () => ({}),
      agentRoutines: createAgentRoutineReader({ workspace }),
    })
    await registrar.reconcile()
    expect(registrar.list().map(x => x.id)).toEqual(["agent:base/base-daily", "agent:child/child-daily"])
  })
})
