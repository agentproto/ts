/**
 * Real-DOM coverage for the History and pass detail pages of Mail Triage: the
 * built `ui.path` document runs in jsdom against a simulated host bridge.
 * Mailbox answers, senders and subjects are invented test values.
 */
import { afterEach, describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import type { DomElement, DomWindow } from "jsdom"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const HTML = readFileSync(join(APP_DIR, ".agentproto", "ui", "index.html"), "utf8")

type Handler = (args: Record<string, unknown>) => unknown
interface Call {
  tool: string
  args: Record<string, unknown>
}
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] })

const FULL = { read: true, triage: true, compose: true, send: true }
const READ_ONLY = { read: true, triage: false, compose: false, send: false }
const mailbox = (id: string, capabilities = FULL) => ({ id, address: `${id}@example.com`, capabilities })

const windows: DomWindow[] = []
afterEach(async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
  while (windows.length) windows.pop()!.close()
})

interface HostWindow extends DomWindow {
  MouseEvent: new (type: string, init?: { bubbles?: boolean }) => import("jsdom").DomEvent
}

function mount(handlers: Record<string, Handler>, hash: string, language = "en-US") {
  const calls: Call[] = []
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    url: `https://example.test/apps/mail-triage/ui${hash}`,
    beforeParse(window) {
      Object.defineProperty((window as unknown as { navigator: object }).navigator, "language", { value: language })
      ;(window as unknown as { McpApp: unknown }).McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (_name: string, args: Record<string, unknown>) => {
              const inner = args as { tool: string; args: Record<string, unknown> }
              calls.push({ tool: inner.tool, args: inner.args })
              const h = handlers[inner.tool]
              return Promise.resolve(h ? h(inner.args) : { content: [{ type: "text", text: `unknown tool ${inner.tool}` }], isError: true })
            },
            openLink: () => Promise.resolve(),
          }),
      }
    },
  })
  windows.push(dom.window)
  const window = dom.window as HostWindow
  const doc = window.document
  const text = () => doc.querySelector("#view")?.textContent ?? ""
  const click = (selector: string) => {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`no element ${selector}`)
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  }
  return { doc, calls, text, click }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 80))
const all = (doc: { querySelectorAll(s: string): { length: number; [i: number]: DomElement } }, selector: string) =>
  Array.from({ length: doc.querySelectorAll(selector).length }, (_, i) => doc.querySelectorAll(selector)[i]!)

const ZERO = { filed: 0, marked_read: 0, trashed: 0, drafts_created: 0, replies_sent: 0 }
const NONE = { filed: null, marked_read: null, trashed: null, drafts_created: null, replies_sent: null }
const HEALTH = { last_success: "2026-12-23T08:05:00.000Z", without_report: [], last_truncated: null, no_report_for_over_a_day: false }
const line = (id: string, over: Record<string, unknown> = {}) => ({ id, filed: 2, remaining: 0, held_by_guard: 1, truncated: false, ...over })
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  started_at: "2026-12-23T08:00:00.000Z",
  finished_at: "2026-12-23T08:05:00.000Z",
  status: "succeeded",
  reached_mailbox: true,
  truncated: false,
  by_family: [line("promotions")],
  ...over,
})
const list = (over: Record<string, unknown> = {}) => ({
  runs: [row("run-a")],
  total_matching: 1,
  next_cursor: null,
  totals: { day: { ...ZERO, filed: 2 }, week: { ...ZERO, filed: 5 }, month: { ...ZERO, filed: 9 } },
  health: HEALTH,
  ...over,
})

const RUN_FILE = {
  id: "run-a",
  started_at: "2026-12-23T08:00:00.000Z",
  finished_at: "2026-12-23T08:05:00.000Z",
  status: "succeeded",
  run_ref: null,
  undo_target: { connection: "conn-a", mailbox: "box-one", families: [{ id: "promotions", action: "label", label_name: "Triage/Promotions" }, { id: "old", action: "trash", label_name: null }] },
  families: [
    { id: "promotions", action: "label", filed: 2, remaining: 0, held_by_guard: 0, truncated: false, filed_mails: [{ id: "m1", from: "news@example.com", subject: "Weekly digest" }, { id: "m2", from: "deals@example.com", subject: "Big sale" }] },
    { id: "old", action: "trash", filed: 1, remaining: 0, held_by_guard: 0, truncated: false, filed_mails: [{ id: "m3", from: "ads@example.com", subject: "Last chance" }] },
  ],
  errors: [],
}
const RULES = { families: [{ id: "promotions", label_name: "Triage/Renamed" }] }

interface Opts {
  runs?: unknown
  rights?: typeof FULL
  workflows?: unknown
  runFile?: unknown
}

function handlers(o: Opts = {}) {
  const plans = new Map<string, number>()
  const h: Record<string, Handler> = {
    app_data_read: args => (args.path === "settings.json" ? ok({ content: { connection: "conn-a", mailbox: null, connections_url: "" } }) : ok({ content: o.runFile ?? RUN_FILE })),
    "mailtriage.run.list": () => ok(o.runs ?? list()),
    "mailtriage.rules.get": () => ok(RULES),
    "mailtriage.run.undo.record": () => ok({ id: "run-a", status: "undone" }),
    workflow_list: () => ok(o.workflows ?? []),
    // The real `workflow_status` shape: the session is on a step, never at the top.
    workflow_status: () => ok({ runId: "wf-1", workflowId: "draft-reply", status: "done", startedAt: "2026-12-23T08:00:20.000Z", stages: [{ index: 0, status: "done", steps: [{ index: 0, label: "draft", status: "done", sessionId: "sess-1" }] }] }),
    mcp_imported_call: args => {
      const a = args.args as Record<string, unknown>
      if (args.toolName === "mailbox_list") return ok({ mailboxes: [mailbox("box-one", o.rights ?? FULL)] })
      if (args.toolName === "mailbox_triage_plan") {
        const ids = (a.criteria as { messageIds: string[] }).messageIds
        const id = `plan-${plans.size + 1}`
        plans.set(id, ids.length)
        return ok({ plan_id: id, count: ids.length })
      }
      if (args.toolName === "mailbox_triage_apply") return ok({ modified_count: plans.get(a.plan_id as string) })
      return ok({})
    },
  }
  return h
}

describe("history page", () => {
  it("shows the totals as the list renders them, with 0 shown as 0 and a missing value as Not measured", async () => {
    const { doc } = mount(handlers(), "#/history")
    await settle()
    const cell = (key: string, period: string) => doc.querySelector(`[data-counter=${key}][data-period=${period}]`)!.textContent
    expect(cell("filed", "day")).toBe("2")
    expect(cell("filed", "week")).toBe("5")
    expect(cell("filed", "month")).toBe("9")
    expect(cell("trashed", "day")).toBe("0")
    expect(cell("marked_read", "month")).toBe("0")

    const missing = mount(handlers({ runs: list({ totals: { day: NONE, week: NONE, month: NONE } }) }), "#/history")
    await settle()
    expect(missing.doc.querySelector("[data-counter=trashed][data-period=day]")!.textContent).toBe("Not measured")
    expect(missing.doc.querySelector("[data-counter=filed][data-period=week]")!.textContent).not.toMatch(/0/)
  })

  it("gives each total its period name, so a stacked phone row keeps its meaning", async () => {
    const { doc } = mount(handlers(), "#/history")
    await settle()
    const labels = (key: string) => {
      const cells = doc.querySelectorAll(`[data-slot=totals] td[data-counter=${key}]`)
      return Array.from({ length: cells.length }, (_, i) => cells[i]!.getAttribute("data-label"))
    }
    expect(labels("filed")).toEqual(["Today", "This week", "This month"])
    expect(labels("drafts_created")).toEqual(["Today", "This week", "This month"])
    // The row keeps its own heading; the period headers may be hidden on a phone but stay in the markup.
    expect(doc.querySelector("[data-slot=totals] thead th")?.textContent).toBe("Today")
  })

  it("lists one line per pass with its families, what was left and held", async () => {
    const runs = [row("run-a", { by_family: [line("promotions", { filed: 3, remaining: 4, held_by_guard: 2 }), line("social", { filed: 0, remaining: 1, held_by_guard: 0 })] })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    const r = doc.querySelector("[data-run=run-a]")!
    expect(r.querySelector("[data-family=promotions]")!.textContent).toBe("promotions: 3")
    expect(r.querySelector("[data-family=social]")!.textContent).toBe("social: 0")
    expect(r.querySelector("[data-slot=left]")!.textContent).toContain("5")
    expect(r.querySelector("[data-slot=held]")!.textContent).toContain("2")
    expect(r.querySelector("[data-status=succeeded]")!.textContent).toBe("Succeeded")
  })

  it("shows Not measured for what is left when one family did not measure it", async () => {
    const runs = [row("run-a", { by_family: [line("promotions", { remaining: null }), line("social", { remaining: 0 })] })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    expect(doc.querySelector("[data-run=run-a] [data-slot=left]")!.textContent).toContain("Not measured")
  })

  it("shows a Truncated badge with the number left", async () => {
    const runs = [row("run-a", { truncated: true, by_family: [line("promotions", { remaining: 40, truncated: true })] })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    expect(doc.querySelector("[data-badge=truncated]")!.textContent).toBe("Truncated · 40 left")
  })

  it("marks an undone pass with its date", async () => {
    const runs = [row("run-u", { status: "undone", undone_at: "2026-12-23T09:00:00.000Z" })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    const r = doc.querySelector("[data-run=run-u]")!
    expect(r.querySelector("[data-status=undone]")!.textContent).toBe("Undone")
    expect(r.querySelector("[data-slot=undone-on]")!.textContent).toContain("2026-12-23")
  })

  it("shows a failed pass as failed, and an unreached mailbox as unreached, never as zero", async () => {
    const runs = [row("run-f", { status: "failed", reached_mailbox: false, by_family: [], finished_at: null })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    const r = doc.querySelector("[data-run=run-f]")!
    expect(r.querySelector("[data-status=failed]")!.textContent).toBe("Failed")
    expect(r.querySelector("[data-slot=unreached]")!.textContent).toBe("Mailbox not reached")
    expect(r.querySelector("[data-measure=value]")).toBeNull()
  })

  it("shows Not measured for a pass without per family counts", async () => {
    const runs = [row("run-a", { by_family: null })]
    const { doc } = mount(handlers({ runs: list({ runs }) }), "#/history")
    await settle()
    expect(doc.querySelector("[data-run=run-a] [data-measure=none]")).not.toBeNull()
  })

  it("raises a banner when no report came for over a day, and none otherwise", async () => {
    const quiet = mount(handlers({ runs: list({ health: { ...HEALTH, no_report_for_over_a_day: true } }) }), "#/history")
    await settle()
    expect(quiet.doc.querySelector('[data-state="history.silent.title"]')!.textContent).toContain("No report for over a day")
    const fine = mount(handlers(), "#/history")
    await settle()
    expect(fine.doc.querySelector('[data-state="history.silent.title"]')).toBeNull()
  })

  it("shows the health: last success and passes without a report", async () => {
    const health = { ...HEALTH, without_report: ["run-x", "run-y"] }
    const { doc } = mount(handlers({ runs: list({ health }) }), "#/history")
    await settle()
    expect(doc.querySelector("[data-health=without-report]")!.textContent).toContain("2")
    expect(doc.querySelector("[data-health=last-success]")!.textContent).toContain("2026-12-23")
  })

  it("shows an empty state when no pass is recorded", async () => {
    const { doc, text } = mount(handlers({ runs: list({ runs: [], total_matching: 0 }) }), "#/history")
    await settle()
    expect(text()).toContain("No pass recorded")
    expect(doc.querySelector("[data-slot=totals]")).toBeNull()
  })

  it("is in French for a French browser", async () => {
    const { text } = mount(handlers({ runs: list({ runs: [row("run-f", { status: "failed", by_family: [] })] }) }), "#/history", "fr-FR")
    await settle()
    expect(text()).toContain("En échec")
    expect(text()).toContain("Mis à la corbeille")
  })
})

describe("pass detail and undo", () => {
  const applies = (calls: Call[]) => calls.filter(c => c.tool === "mcp_imported_call" && c.args.toolName === "mailbox_triage_apply")
  const plansOf = (calls: Call[]) => calls.filter(c => c.tool === "mcp_imported_call" && c.args.toolName === "mailbox_triage_plan")

  it("lists the filed mails by family, after reading the mailbox on the configured connection", async () => {
    const { doc, calls } = mount(handlers(), "#/run/run-a")
    await settle()
    const list = calls.find(c => c.tool === "mcp_imported_call" && c.args.toolName === "mailbox_list")
    expect(list?.args.alias).toBe("conn-a")
    expect(all(doc, "[data-family=promotions] [data-mail] [data-slot=mail-text]").map(m => m.textContent)).toEqual(["news@example.com Weekly digest", "deals@example.com Big sale"])
    expect(all(doc, "[data-family=old] [data-mail] [data-slot=mail-text]").length).toBe(1)
  })

  it("shows the id of the session started at the pass's time, as text with no link, and Not measured otherwise", async () => {
    const workflows = [{ runId: "wf-far", startedAt: "2026-12-22T08:00:00.000Z" }, { runId: "wf-1", startedAt: "2026-12-23T08:00:20.000Z" }]
    const linked = mount(handlers({ workflows }), "#/run/run-a")
    await settle()
    expect(linked.doc.querySelector("[data-slot=session]")!.textContent).toBe("Session: sess-1")
    expect(linked.doc.querySelector("[data-slot=session] a")).toBeNull()
    expect(linked.calls.find(c => c.tool === "workflow_status")!.args).toEqual({ runId: "wf-1" })

    const none = mount(handlers({ workflows: [{ runId: "wf-far", startedAt: "2026-12-22T08:00:00.000Z" }] }), "#/run/run-a")
    await settle()
    expect(none.doc.querySelector("[data-slot=session]")!.textContent).toBe("Not measured")
  })

  it("shows a run_ref that names a session as the session id when it is not a workflow run", async () => {
    const h = handlers({ runFile: { ...RUN_FILE, run_ref: "sess-9" } })
    h.workflow_status = () => ({ content: [{ type: "text", text: "run not found" }], isError: true })
    const { doc } = mount(h, "#/run/run-a")
    await settle()
    expect(doc.querySelector("[data-slot=session]")!.textContent).toBe("Session: sess-9")
  })

  it("sends no apply before the confirmation, then exactly the pass's mail identifiers", async () => {
    const { doc, calls, click } = mount(handlers(), "#/run/run-a")
    await settle()
    click("[data-action=undo]")
    await settle()
    expect(doc.querySelector("[data-slot=undo-confirm]")).not.toBeNull()
    expect(applies(calls)).toHaveLength(0)
    expect(plansOf(calls)).toHaveLength(0)

    click("[data-action=undo-confirm]")
    await settle()
    expect(plansOf(calls).map(c => (c.args.args as { criteria: unknown }).criteria)).toEqual([{ messageIds: ["m1", "m2"] }, { messageIds: ["m3"] }])
    expect(plansOf(calls).map(c => (c.args.args as { action: unknown }).action)).toEqual([
      { type: "label", addLabelIds: ["INBOX"], removeLabelIds: ["Triage/Promotions"] },
      { type: "label", addLabelIds: ["INBOX"], removeLabelIds: ["TRASH"] },
    ])
    expect(applies(calls)).toHaveLength(2)
    expect(applies(calls).every(c => (c.args.args as { confirm: unknown }).confirm === true)).toBe(true)
    const record = calls.find(c => c.tool === "mailtriage.run.undo.record")!
    expect(record.args).toEqual({ run_id: "run-a", families: [{ id: "promotions", restored: 2 }, { id: "old", restored: 1 }] })
  })

  it("applies nothing when the confirmation is cancelled", async () => {
    const { doc, calls, click } = mount(handlers(), "#/run/run-a")
    await settle()
    click("[data-action=undo]")
    click("[data-action=undo-cancel]")
    await settle()
    expect(doc.querySelector("[data-slot=undo-confirm]")).toBeNull()
    expect(applies(calls)).toHaveLength(0)
    expect(calls.some(c => c.tool === "mailtriage.run.undo.record")).toBe(false)
  })

  it("greys the undo action and applies nothing when the mailbox cannot be sorted", async () => {
    const { doc, calls, click } = mount(handlers({ rights: READ_ONLY }), "#/run/run-a")
    await settle()
    const button = doc.querySelector("[data-action=undo]")!
    expect(button.getAttribute("disabled") !== null).toBe(true)
    click("[data-action=undo]")
    await settle()
    expect(doc.querySelector("[data-slot=undo-confirm]")).toBeNull()
    expect(plansOf(calls)).toHaveLength(0)
  })

  it("records nothing and shows an error when a plan does not cover the pass's mails", async () => {
    const h = handlers()
    const base = h.mcp_imported_call!
    h.mcp_imported_call = args => (args.toolName === "mailbox_triage_plan" ? ok({ plan_id: "p", count: 1 }) : base(args))
    const { doc, calls, click } = mount(h, "#/run/run-a")
    await settle()
    click("[data-action=undo]")
    click("[data-action=undo-confirm]")
    await settle()
    expect(applies(calls)).toHaveLength(0)
    expect(calls.some(c => c.tool === "mailtriage.run.undo.record")).toBe(false)
    expect(doc.querySelector('[data-state="run.undo.error.title"]')).not.toBeNull()
  })

  it("refuses to undo a pass recorded without its target, and never falls back on today's rules", async () => {
    const old = { ...RUN_FILE, undo_target: undefined }
    const { doc, calls } = mount(handlers({ runFile: old }), "#/run/run-a")
    await settle()
    expect(doc.querySelector("[data-action=undo]")).toBeNull()
    expect(doc.querySelector("[data-slot=undo-reason]")!.textContent).toContain("without its target")
    expect(plansOf(calls)).toHaveLength(0)
    expect(calls.some(c => c.tool === "mailtriage.rules.get")).toBe(false)
  })

  it("plans on the recorded connection and mailbox, whatever the screen points at now", async () => {
    const runFile = { ...RUN_FILE, undo_target: { ...RUN_FILE.undo_target, mailbox: "box-two" } }
    const { calls, click } = mount(handlers({ runFile }), "#/run/run-a")
    await settle()
    click("[data-action=undo]")
    click("[data-action=undo-confirm]")
    await settle()
    expect(plansOf(calls).every(c => (c.args.args as { mailbox: string }).mailbox === "box-two")).toBe(true)
    expect(plansOf(calls).every(c => c.args.alias === "conn-a")).toBe(true)
  })

  it("offers no undo on a pass already undone", async () => {
    const { doc } = mount(handlers({ runFile: { ...RUN_FILE, status: "undone", undone_at: "2026-12-23T09:00:00.000Z" } }), "#/run/run-a")
    await settle()
    expect(doc.querySelector("[data-action=undo]")).toBeNull()
    expect(doc.querySelector("[data-slot=undone]")!.textContent).toContain("2026-12-23")
  })

  it("says so when the pass does not exist", async () => {
    const { text } = mount(handlers({ runFile: {} }), "#/run/run-a")
    await settle()
    expect(text()).toContain("This pass does not exist")
  })
})
