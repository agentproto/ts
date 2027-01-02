/**
 * Real-DOM coverage for the Agents and Workflows pages of Mail Triage: the
 * built `ui.path` document runs in jsdom against a simulated host bridge. The
 * agents, workflows and routines come from the generated manifest; the host
 * answers (modes, runs, sessions) are invented test values.
 */
import { afterEach, describe, expect, it } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { all, base, closeWindows, fail, mount, ok, settle } from "./mail-triage-dom-helpers.js"

const UI_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage", "ui", "src")

afterEach(() => closeWindows())

const view = (doc: { querySelector(s: string): { textContent: string | null } | null }) => doc.querySelector("#view")?.textContent ?? ""

describe("Settings links to Agents and Workflows", () => {
  it("offers both pages from More", async () => {
    const { doc } = mount(base(), "/more")
    await settle()
    expect(doc.querySelector("#view [data-slot=app-links] a[href='#/agents']")).not.toBeNull()
    expect(doc.querySelector("#view [data-slot=app-links] a[href='#/workflows']")).not.toBeNull()
  })
})

describe("Agents page", () => {
  it("lists the manifest's agents, the main one first, with bounds, model and tools", async () => {
    const { doc } = mount(base({ tool_modes_get: () => ok({ modes: {} }) }), "/agents")
    await settle()
    expect(doc.querySelector("h1")?.textContent).toBe("Agents")
    const ids = all(doc, "#view [data-agent]").map(a => a.getAttribute("data-agent"))
    expect(ids).toEqual(["@agentproto/assistant", "@agentproto/triager", "@agentproto/reply-writer"])
    const main = doc.querySelector("#view [data-agent='@agentproto/assistant']")!
    expect(main.getAttribute("data-main")).toBe("true")
    expect(main.querySelector("[data-slot=main]")?.textContent).toBe("Main agent")
    expect(all(doc, "#view [data-main]")).toHaveLength(1)
    expect(main.querySelector("[data-slot=model]")?.textContent).toContain("role:review.small")
    expect(main.querySelectorAll("[data-slot=boundaries] li").length).toBeGreaterThan(0)
    expect(main.querySelector("[data-slot=tools]")?.textContent).toBe("mailtriage_rules_get")
    expect(view(doc)).not.toContain("undefined")
  })

  it("shows the agreement rule in force per tool: the host's pin, else the tool's own class", async () => {
    const pinned = { "app:@agentproto/mail-triage/mailtriage.settings.set": { mode: "approve", approver: "human" } }
    const { doc, calls } = mount(base({ tool_modes_get: () => ok({ path: "/somewhere/config.json", modes: pinned }) }), "/agents")
    await settle()
    expect(calls.some(c => c.tool === "tool_modes_get")).toBe(true)
    const rule = (id: string) => doc.querySelector(`#view [data-tool='${id}'] [data-slot=rule]`)
    expect(rule("mailtriage.settings.set")?.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("approve")
    expect(rule("mailtriage.settings.set")?.textContent).toContain("set on this host")
    expect(rule("mailtriage.rules.get")?.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("auto")
    expect(rule("mailtriage.rules.get")?.textContent).toContain("declared by the tool")
    // Each cell names its column, so the phone card layout keeps its meaning when the table headers are hidden.
    expect(doc.querySelector("#view [data-tool='mailtriage.rules.get'] td[data-label='Kind']")?.textContent).toBe("Reads")
    expect(rule("mailtriage.rules.get")?.getAttribute("data-label")).toBe("Rule in force")
    // The table roles stay in the markup even when the phone layout drops the table model.
    const table = doc.querySelector("#view [data-slot=agreement-rules]")!
    expect(table.getAttribute("role")).toBe("table")
    expect(table.querySelector("thead")?.getAttribute("role")).toBe("rowgroup")
    expect(table.querySelector("thead tr")?.getAttribute("role")).toBe("row")
    expect(table.querySelector("thead th")?.getAttribute("role")).toBe("columnheader")
    expect(table.querySelector("tbody")?.getAttribute("role")).toBe("rowgroup")
    const row = doc.querySelector("#view [data-tool='mailtriage.rules.get']")!
    expect(row.getAttribute("role")).toBe("row")
    expect(row.querySelector("th")?.getAttribute("role")).toBe("rowheader")
    expect(row.querySelectorAll("td[role=cell]")).toHaveLength(2)
    expect(view(doc)).not.toContain("config.json")
  })

  it("says Not measured for the rules, and still lists the agents, when the host refuses", async () => {
    const { doc } = mount(base({ tool_modes_get: () => fail("refused") }), "/agents")
    await settle()
    expect(all(doc, "#view [data-agent]")).toHaveLength(3)
    expect(all(doc, "#view [data-slot=rule] [data-measure=none]").length).toBeGreaterThan(0)
  })

  it("shows Not measured, never a blank page, when the bridge refuses every call", async () => {
    const { doc } = mount({}, "/agents")
    await settle()
    expect(view(doc)).toContain("Not measured")
  })
})

const runs = {
  items: [
    { runId: "run-old", workflowId: "@agentproto/mail-triage/draft-reply", status: "done", startedAt: "2026-12-20T08:00:00.000Z" },
    { runId: "run-new", workflowId: "@agentproto/mail-triage/draft-reply", status: "failed", startedAt: "2026-12-21T08:00:00.000Z" },
    { runId: "run-other", workflowId: "other-workflow", status: "done", startedAt: "2026-12-22T08:00:00.000Z" },
  ],
}
/**
 * `workflow_status` in its real shape (`WorkflowRun`, packages/run/src/run-types.ts):
 * no top-level session; each step carries its own, and a finished run lists
 * them under `result.sessionIds`. run-new is still on its steps, run-old only
 * in its result.
 */
const status = (args: Record<string, unknown>) =>
  args.runId === "run-new"
    ? ok({
        runId: "run-new",
        workflowId: "@agentproto/mail-triage/draft-reply",
        status: "failed",
        startedAt: "2026-12-21T08:00:00.000Z",
        stages: [{ index: 0, status: "failed", steps: [{ index: 0, label: "classify", status: "done" }, { index: 1, label: "draft", status: "failed", sessionId: "sess_new" }] }],
      })
    : ok({
        runId: args.runId,
        workflowId: "@agentproto/mail-triage/draft-reply",
        status: "done",
        startedAt: "2026-12-20T08:00:00.000Z",
        stages: [{ index: 0, status: "done", steps: [{ index: 0, label: "draft", status: "done" }] }],
        result: { sessionIds: ["sess_old"] },
      })

describe("Workflows page", () => {
  it("lists the manifest's workflows with their steps and agents", async () => {
    const { doc } = mount(base({ workflow_list: () => ok({ items: [] }) }), "/workflows")
    await settle()
    expect(doc.querySelector("h1")?.textContent).toBe("Workflows")
    const wf = doc.querySelector("#view [data-workflow=draft-reply]")!
    expect(wf.querySelector("[data-step=draft]")?.textContent).toContain("@agentproto/reply-writer")
    expect(wf.querySelector("[data-slot=runs-none]")?.textContent).toBe("No run yet")
  })

  it("shows the app's latest runs, newest first, each with the id of its session", async () => {
    const { doc, calls } = mount(base({ workflow_list: () => ok(runs), workflow_status: status }), "/workflows")
    await settle()
    const lines = all(doc, "#view [data-workflow=draft-reply] [data-run]")
    expect(lines.map(l => l.getAttribute("data-run"))).toEqual(["run-new", "run-old"])
    expect(lines[0]!.querySelector("[data-slot=session] code")?.textContent).toBe("sess_new")
    expect(lines[1]!.querySelector("[data-slot=session] code")?.textContent).toBe("sess_old")
    expect(lines[0]!.querySelector("[data-status]")?.textContent).toBe("Failed")
    expect(doc.querySelector("#view [data-run=run-other]")).toBeNull()
    expect(calls.filter(c => c.tool === "workflow_status").map(c => c.args.runId).sort()).toEqual(["run-new", "run-old"])
    // The session is shown as its id, never a guessed address.
    expect(doc.querySelector("#view [data-slot=session] a")).toBeNull()
  })

  it("says Not measured when the runs cannot be read, never an empty list", async () => {
    const { doc } = mount(base({ workflow_list: () => fail("refused") }), "/workflows")
    await settle()
    expect(doc.querySelector("#view [data-workflow=draft-reply] [data-measure=none]")).not.toBeNull()
    expect(doc.querySelector("#view [data-slot=runs-none]")).toBeNull()
  })

  it("says the app declares no routine, and offers no Run now, while it has none", async () => {
    const { doc, calls } = mount(base({ workflow_list: () => ok({ items: [] }) }), "/workflows")
    await settle()
    expect(doc.querySelector("#view [data-slot=routines-none]")?.textContent).toBe("This app declares no routine.")
    expect(doc.querySelector("#view [data-action=run-now]")).toBeNull()
    expect(calls.map(c => c.tool)).not.toContain("routine_list")
  })
})

describe("Workflows page renderer, with routines", () => {
  const manifest = {
    appId: "@agentproto/mail-triage",
    version: "0.0.0",
    main: "@agentproto/assistant",
    agents: [],
    workflows: [],
    routines: [{ id: "morning", path: ".agentproto/routines/morning/ROUTINE.md" }, { id: "evening", path: ".agentproto/routines/evening/ROUTINE.md" }],
    tools: [],
  }
  type Render = (m: unknown, s: unknown) => string
  const render = async () => ((await import(/* @vite-ignore */ join(UI_SRC, "pages", "workflows.ts"))) as { renderWorkflows: Render }).renderWorkflows

  it("shows each routine's schedule and state, with Run now only on a registered one", async () => {
    const html = (await render())(manifest, {
      runs: { kind: "ready", runs: {} },
      routines: { kind: "ready", routines: [{ id: "morning", ref: "@agentproto/mail-triage/morning", enabled: true, schedule: "0 8 * * *" }, { id: "evening" }] },
    })
    expect(html).toContain("0 8 * * *")
    expect(html).toContain('data-enabled="true"')
    expect(html.match(/data-action="run-now"/g)).toHaveLength(1)
    expect(html).toContain('data-routine="morning">Run now')
    expect(html).toContain("Not registered on this host")
  })

  it("shows the session a Run now started, as its id", async () => {
    const html = (await render())(manifest, {
      runs: { kind: "ready", runs: {} },
      routines: { kind: "ready", routines: [{ id: "morning", ref: "@agentproto/mail-triage/morning", enabled: false, schedule: "0 8 * * *" }] },
      runNow: { routine: "morning", step: "started", runId: "run-1", session: "sess_run_1" },
    })
    expect(html).toContain("<code>sess_run_1</code>")
  })

  it("says no session was named, and shows none, when Run now started no known run", async () => {
    const html = (await render())(manifest, {
      runs: { kind: "ready", runs: {} },
      routines: { kind: "ready", routines: [{ id: "morning", ref: "@agentproto/mail-triage/morning", enabled: true, schedule: "0 8 * * *" }] },
      runNow: { routine: "morning", step: "started" },
    })
    expect(html).toContain('data-state="no-run"')
    expect(html).toContain("The routine did not say which run it started, so no session is shown.")
    expect(html).not.toContain('data-slot="session"')
  })

  it("keeps the declared routines visible, not measured, when the host cannot list them", async () => {
    const html = (await render())(manifest, { runs: { kind: "ready", runs: {} }, routines: { kind: "error" } })
    expect(html).toContain('data-routine="morning"')
    expect(html).toContain('data-measure="none"')
    expect(html).not.toContain("run-now")
  })
})

describe("automation helpers", () => {
  const load = async () =>
    (await import(/* @vite-ignore */ join(UI_SRC, "automation.ts"))) as {
      runIdFromSummary(summary: string): string | undefined
      isAppRoutine(entry: Record<string, unknown>, id: string): boolean
      isWorkflow(workflowId: string, id: string): boolean
      runSessionId(status: unknown): string | undefined
      runRoutineNow(ref: string): Promise<{ runId?: string; session?: string }>
    }

  it("reads the run id a routine trigger's summary names", async () => {
    const a = await load()
    expect(a.runIdFromSummary(JSON.stringify({ runId: "run-9", status: "running" }))).toBe("run-9")
    expect(a.runIdFromSummary('started: {"runId": "run-7"}')).toBe("run-7")
    expect(a.runIdFromSummary("tool 'workflow_start' ok")).toBeUndefined()
  })

  it("matches only this app's routines and workflows", async () => {
    const a = await load()
    expect(a.isAppRoutine({ id: "@agentproto/mail-triage/morning" }, "morning")).toBe(true)
    expect(a.isAppRoutine({ id: "morning", owner: "app:@agentproto/mail-triage" }, "morning")).toBe(true)
    expect(a.isAppRoutine({ id: "morning", owner: "workspace" }, "morning")).toBe(false)
    expect(a.isWorkflow("draft-reply", "draft-reply")).toBe(true)
    expect(a.isWorkflow("@agentproto/mail-triage/draft-reply", "draft-reply")).toBe(true)
    expect(a.isWorkflow("draft-reply-two", "draft-reply")).toBe(false)
    expect(a.isWorkflow("@other/draft-reply", "draft-reply")).toBe(false)
    expect(a.isWorkflow("@other/mail-triage/draft-reply", "draft-reply")).toBe(false)
    expect(a.isWorkflow("other:draft-reply", "draft-reply")).toBe(false)
  })

  it("reads the session of the real workflow_status shape: a step's, else the result's, never a top-level one", async () => {
    const a = await load()
    const step = (sessionId?: string) => ({ index: 0, label: "draft", status: "done", ...(sessionId ? { sessionId } : {}) })
    expect(a.runSessionId({ runId: "r", stages: [{ index: 0, status: "done", steps: [step(), step("sess_a")] }, { index: 1, status: "done", steps: [step("sess_b")] }] })).toBe("sess_a")
    expect(a.runSessionId({ runId: "r", stages: [{ index: 0, status: "done", steps: [step()] }], result: { sessionIds: ["sess_r"] } })).toBe("sess_r")
    expect(a.runSessionId({ runId: "r", stages: [], sessionId: "invented" })).toBeUndefined()
    expect(a.runSessionId(null)).toBeUndefined()
  })

  describe("runRoutineNow", () => {
    const g = globalThis as { window?: unknown }
    let saved: unknown
    let calls: { tool: string; args: Record<string, unknown> }[]
    const connectWith = async (answers: Record<string, unknown>) => {
      calls = []
      saved = g.window
      g.window = {
        McpApp: {
          connect: () =>
            Promise.resolve({
              callTool: (_name: string, args: Record<string, unknown>) => {
                const inner = args as { tool: string; args: Record<string, unknown> }
                calls.push({ tool: inner.tool, args: inner.args })
                return Promise.resolve(answers[inner.tool] ?? { content: [{ type: "text", text: "no handler" }], isError: true })
              },
            }),
        },
      }
      const bridge = (await import(/* @vite-ignore */ join(UI_SRC, "bridge.ts"))) as { connect(): Promise<void> }
      await bridge.connect()
    }
    afterEach(() => {
      g.window = saved
    })

    it("returns no run and no session, and guesses none from the latest runs, when the trigger names no run", async () => {
      await connectWith({ routine_trigger: ok({ ok: true, summary: "tool 'agent_start' ok" }), workflow_list: ok(runs) })
      const a = await load()
      expect(await a.runRoutineNow("@agentproto/mail-triage/morning")).toEqual({})
      expect(calls.map(c => c.tool)).toEqual(["routine_trigger"])
    })

    it("returns the named run and the session its steps carry", async () => {
      await connectWith({ routine_trigger: ok({ ok: true, summary: JSON.stringify({ runId: "run-new" }) }), workflow_status: status({ runId: "run-new" }) })
      const a = await load()
      expect(await a.runRoutineNow("@agentproto/mail-triage/morning")).toEqual({ runId: "run-new", session: "sess_new" })
    })
  })
})
