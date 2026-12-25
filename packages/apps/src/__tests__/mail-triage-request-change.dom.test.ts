/**
 * Real-DOM coverage for "Request a change" on a filed mail of Mail Triage:
 * the built `ui.path` document runs in jsdom against a simulated host bridge.
 * Senders, subjects and session ids are invented test values.
 */
import { afterEach, describe, expect, it } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { all, closeWindows, fail, mailbox, mount, ok, settle, type Handler } from "./mail-triage-dom-helpers.js"

const UI_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage", "ui", "src")

afterEach(() => closeWindows())

const RUN_FILE = {
  id: "run-a",
  started_at: "2026-12-23T08:00:00.000Z",
  finished_at: "2026-12-23T08:05:00.000Z",
  status: "succeeded",
  run_ref: null,
  undo_target: { connection: "conn-a", mailbox: "box-one", families: [{ id: "promotions", action: "label", label_name: "Triage/Promotions" }] },
  families: [
    { id: "promotions", action: "label", filed: 2, remaining: 0, held_by_guard: 0, truncated: false, filed_mails: [{ id: "m1", from: "news@example.com", subject: "Weekly digest" }, { id: "m2", from: "friend@example.com", subject: "Dinner on Friday" }] },
  ],
  errors: [],
}

function handlers(appRun: Handler = () => ok({ appRunId: "apprun-1", sessions: [{ agentId: "@agentproto/assistant", sessionId: "sess_assistant" }] })): Record<string, Handler> {
  return {
    app_data_read: args => (args.path === "settings.json" ? ok({ content: { connection: "conn-a", mailbox: null } }) : ok({ content: RUN_FILE })),
    mcp_imported_call: () => ok({ mailboxes: [mailbox("box-one")] }),
    workflow_list: () => ok([]),
    app_run: appRun,
  }
}

async function openRequest() {
  const page = mount(handlers(), "/run/run-a")
  await settle()
  page.click("[data-mail=m2] [data-action=request-change]")
  await settle()
  return page
}

describe("Request a change", () => {
  it("is offered on every filed mail of a pass", async () => {
    const { doc } = mount(handlers(), "/run/run-a")
    await settle()
    expect(all(doc, "#view [data-mail] [data-action=request-change]")).toHaveLength(2)
  })

  it("opens a form under the mail with no choice of recipient", async () => {
    const { doc } = await openRequest()
    const form = doc.querySelector("#view [data-mail=m2] [data-slot=request-form]")
    expect(form).not.toBeNull()
    expect(form!.querySelector("select")).toBeNull()
    expect(form!.querySelector("input[type=radio]")).toBeNull()
    expect(form!.querySelectorAll("textarea").length).toBe(1)
    expect(form!.textContent).toContain("Goes to the main agent of the app.")
  })

  it("starts the main agent's session with the request, the mail and the rule in its first message", async () => {
    const page = await openRequest()
    page.type("#view [data-slot=request-form] textarea", "Mail from this sender is personal, keep it in the inbox")
    page.submit("#view [data-slot=request-form]")
    await settle()
    const runs = page.calls.filter(c => c.tool === "app_run")
    expect(runs).toHaveLength(1)
    const args = runs[0]!.args as { appId: string; agents: string[]; prompt: string }
    expect(args.appId).toBe("@agentproto/mail-triage")
    expect(args.agents).toEqual(["@agentproto/assistant"])
    expect(args.prompt).toContain("Mail from this sender is personal, keep it in the inbox")
    expect(args.prompt).toContain("- id: m2")
    expect(args.prompt).toContain("- from: friend@example.com")
    expect(args.prompt).toContain("- subject: Dinner on Friday")
    expect(args.prompt).toContain("- family: promotions")
    expect(args.prompt).toContain("- label: Triage/Promotions")
    expect(args.prompt).not.toContain("Weekly digest")
  })

  it("shows the id of the session it started, as text with no link", async () => {
    const page = await openRequest()
    page.type("#view [data-slot=request-form] textarea", "Keep it")
    page.submit("#view [data-slot=request-form]")
    await settle()
    const sent = page.doc.querySelector("#view [data-mail=m2] [data-slot=request-sent]")
    expect(sent?.textContent).toContain("Sent to the main agent.")
    expect(sent?.querySelector("code")?.textContent).toBe("sess_assistant")
    expect(sent?.querySelector("a")).toBeNull()
  })

  it("sends nothing while the request is empty, and nothing on cancel", async () => {
    const page = await openRequest()
    page.submit("#view [data-slot=request-form]")
    await settle()
    page.click("#view [data-action=request-change-cancel]")
    await settle()
    expect(page.calls.some(c => c.tool === "app_run")).toBe(false)
    expect(page.doc.querySelector("#view [data-slot=request-form]")).toBeNull()
  })

  it("keeps the request and says so when the host starts no session", async () => {
    const page = mount(handlers(() => fail("no installed app")), "/run/run-a")
    await settle()
    page.click("[data-mail=m2] [data-action=request-change]")
    await settle()
    page.type("#view [data-slot=request-form] textarea", "Keep it")
    page.submit("#view [data-slot=request-form]")
    await settle()
    expect(page.doc.querySelector("#view [data-state='request.failed.title']")).not.toBeNull()
    expect((page.doc.querySelector("#view [data-slot=request-form] textarea") as unknown as { value: string }).value).toBe("Keep it")
  })
})

describe("the change request message", () => {
  it("carries the request, the mail and the rule, each on its own line", async () => {
    const mod = (await import(/* @vite-ignore */ join(UI_SRC, "request-change.ts"))) as {
      changeRequestPrompt(req: unknown): string
    }
    const prompt = mod.changeRequestPrompt({
      request: "Keep it",
      mail: { id: "m1", from: "a@example.com", subject: "Line one\nline two" },
      rule: { id: "promotions", action: "label", label: null },
      pass: { id: "run-a", startedAt: "2026-12-23T08:00:00.000Z" },
    })
    expect(prompt).toContain("Keep it")
    expect(prompt).toContain("- subject: Line one line two")
    expect(prompt).toContain("- family: promotions")
    expect(prompt).not.toContain("- label:")
  })
})
