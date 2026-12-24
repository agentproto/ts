/**
 * Real-DOM coverage for the Settings page of Mail Triage: the built `ui.path`
 * document runs in jsdom against a simulated host bridge. Mailbox answers and
 * the connection aliases are invented test values.
 */
import { afterEach, describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import type { DomElement, DomWindow } from "jsdom"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const UI_SRC = join(APP_DIR, "ui", "src")
const HTML = readFileSync(join(APP_DIR, ".agentproto", "ui", "index.html"), "utf8")

type Handler = (args: Record<string, unknown>) => unknown
interface Call {
  tool: string
  args: Record<string, unknown>
}
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] })
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true })

const FULL = { read: true, triage: true, compose: true, send: true }
const READ_ONLY = { read: true, triage: false, compose: false, send: false }
const mailbox = (id: string, capabilities = FULL) => ({ id, address: `${id}@example.com`, capabilities })
const settingsFile = (over: Record<string, unknown> = {}) => ({ content: { connection: "conn-a", mailbox: null, connections_url: "", ...over } })
const imports = { imports: [{ id: "i1", alias: "conn-a" }, { id: "i2", alias: "conn-b" }] }

const windows: DomWindow[] = []
afterEach(async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
  while (windows.length) windows.pop()!.close()
})

interface HostWindow extends DomWindow {
  Event: new (type: string, init?: { bubbles?: boolean }) => import("jsdom").DomEvent
  MouseEvent: new (type: string, init?: { bubbles?: boolean }) => import("jsdom").DomEvent
}

function mount(handlers: Record<string, Handler>, language = "en-US") {
  const calls: Call[] = []
  const opened: string[] = []
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    url: "https://example.test/apps/mail-triage/ui#/more",
    beforeParse(window) {
      Object.defineProperty((window as unknown as { navigator: object }).navigator, "language", { value: language })
      ;(window as unknown as { McpApp: unknown }).McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (_name: string, args: Record<string, unknown>) => {
              const inner = args as { tool: string; args: Record<string, unknown> }
              calls.push({ tool: inner.tool, args: inner.args })
              const h = handlers[inner.tool]
              return Promise.resolve(h ? h(inner.args) : fail(`unknown tool ${inner.tool}`))
            },
            openLink: (url: string) => {
              opened.push(url)
              return Promise.resolve()
            },
          }),
      }
    },
  })
  windows.push(dom.window)
  const window = dom.window as HostWindow
  const doc = window.document
  const text = () => doc.querySelector("[data-slot=settings]")?.textContent ?? doc.querySelector("#view")?.textContent ?? ""
  const choose = (selector: string, value: string) => {
    const el = doc.querySelector(selector) as unknown as { value: string; dispatchEvent(e: unknown): void } | null
    if (!el) throw new Error(`no element ${selector}`)
    el.value = value
    el.dispatchEvent(new window.Event("change", { bubbles: true }))
  }
  const click = (selector: string) => {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`no element ${selector}`)
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  }
  return { doc, calls, opened, text, choose, click }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 60))
const all = (doc: { querySelectorAll(s: string): { length: number; [i: number]: DomElement } }, selector: string) =>
  Array.from({ length: doc.querySelectorAll(selector).length }, (_, i) => doc.querySelectorAll(selector)[i]!)

const base = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  app_data_read: () => ok(settingsFile()),
  mcp_imported_list: () => ok(imports),
  mcp_imported_call: () => ok({ mailboxes: [mailbox("box-one"), mailbox("box-two", READ_ONLY)] }),
  "mailtriage.settings.set": () => ok({ settings: {} }),
  ...over,
})

describe("settings page", () => {
  it("titles the page and shows the first mailbox's rights when none is chosen", async () => {
    const { doc } = mount(base())
    await settle()
    expect(doc.querySelector("h1")?.textContent).toBe("More")
    expect(all(doc, "[data-right]").length).toBe(4)
    expect((doc.querySelector("[data-action=settings-mailbox]") as unknown as { value: string }).value).toBe("box-one")
  })

  it("lists the connections the host imported, with no key or token field", async () => {
    const { doc, calls } = mount(base())
    await settle()
    expect(calls.some(c => c.tool === "mcp_imported_list")).toBe(true)
    const options = all(doc, "[data-action=connection] option").map(o => o.textContent)
    expect(options).toEqual(["No connection chosen", "conn-a", "conn-b"])
    expect(doc.querySelector("input")).toBeNull()
  })

  it("saves the chosen connection through settings.set, clearing the mailbox", async () => {
    const { calls, choose } = mount(base())
    await settle()
    choose("[data-action=connection]", "conn-b")
    await settle()
    const save = calls.find(c => c.tool === "mailtriage.settings.set")!
    expect(save.args).toEqual({ patch: { connection: "conn-b", mailbox: null } })
  })

  it("lists the mailboxes of the chosen connection and saves the choice", async () => {
    const { doc, calls, choose } = mount(base())
    await settle()
    expect(calls.find(c => c.tool === "mcp_imported_call")!.args).toMatchObject({ alias: "conn-a", toolName: "mailbox_list" })
    expect(all(doc, "[data-action=settings-mailbox] option").map(o => o.textContent)).toEqual(["No mailbox chosen", "box-one@example.com", "box-two@example.com"])
    choose("[data-action=settings-mailbox]", "box-two")
    await settle()
    expect(calls.filter(c => c.tool === "mailtriage.settings.set").pop()!.args).toEqual({ patch: { mailbox: "box-two" } })
  })

  it("states the rights in plain words and keeps sorting available with the right", async () => {
    const { doc, text } = mount(base({ app_data_read: () => ok(settingsFile({ mailbox: "box-one" })) }))
    await settle()
    expect(all(doc, "[data-right]").map(li => li.textContent)).toEqual(["Can read mail", "Can sort mail", "Can write drafts", "Can send mail"])
    expect(doc.querySelector("[data-needs=triage]")?.getAttribute("disabled") !== null).toBe(false)
    expect(text()).not.toContain("undefined")
  })

  it("greys the sorting action with the reason when the mailbox cannot sort", async () => {
    const { doc, text } = mount(base({ app_data_read: () => ok(settingsFile({ mailbox: "box-two" })) }))
    await settle()
    expect(all(doc, "[data-right]").map(li => li.textContent)).toEqual(["Can read mail", "Cannot sort mail", "Cannot write drafts", "Cannot send mail"])
    expect(doc.querySelector("[data-needs=triage]")?.getAttribute("disabled") !== null).toBe(true)
    expect(text()).toContain("this mailbox cannot sort mail")
  })

  it("links to the host's connections page only when one is set, opened by the host", async () => {
    const withUrl = mount(base({ app_data_read: () => ok(settingsFile({ connections_url: "https://host.example.com/connections" })) }))
    await settle()
    withUrl.click("[data-slot=settings] [data-action=open-connections]")
    expect(withUrl.opened).toEqual(["https://host.example.com/connections"])

    const without = mount(base())
    await settle()
    expect(without.doc.querySelector("[data-action=open-connections]")).toBeNull()
    expect(without.doc.querySelector("[data-slot=connections-help]")?.textContent).toContain("connections page")

    const unsafe = mount(base({ app_data_read: () => ok(settingsFile({ connections_url: "javascript:alert(1)" })) }))
    await settle()
    expect(unsafe.doc.querySelector("[data-action=open-connections]")).toBeNull()
  })

  it("never proposes an agreement level", async () => {
    const { text } = mount(base())
    await settle()
    expect(text()).not.toMatch(/\b(auto|human|approval|recommended)\b/i)
  })
})

describe("settings states", () => {
  it("says what to do when no connection exists", async () => {
    const { text } = mount(base({ mcp_imported_list: () => ok({ imports: [] }), app_data_read: () => ok(settingsFile({ connection: null })) }))
    await settle()
    expect(text()).toContain("No connection available")
    expect(text()).toContain("Choose a connection first")
  })

  it("shows no mailbox and unreachable mailbox states", async () => {
    const none = mount(base({ mcp_imported_call: () => ok({ mailboxes: [] }) }))
    await settle()
    expect(none.text()).toContain("No mailbox on this connection")
    const down = mount(base({ mcp_imported_call: () => fail("down") }))
    await settle()
    expect(down.text()).toContain("The mailbox does not answer")
  })

  it("shows a read error that says what to do, and a save error", async () => {
    const broken = mount(base({ mcp_imported_list: () => fail("boom") }))
    await settle()
    expect(broken.text()).toContain("Settings could not be read")
    expect(broken.doc.querySelector("[data-action=retry]")).not.toBeNull()

    const unsaved = mount(base({ "mailtriage.settings.set": () => fail("refused") }))
    await settle()
    unsaved.choose("[data-action=connection]", "conn-b")
    await settle()
    expect(unsaved.text()).toContain("The setting was not saved")
  })
})

describe("settings strings", () => {
  it("has a French label for every English one, in French", async () => {
    const strings = (await import(/* @vite-ignore */ join(UI_SRC, "strings", "index.ts"))) as { en: Record<string, string>; fr: Record<string, string> }
    const keys = Object.keys(strings.en).filter(k => k.startsWith("settings."))
    expect(keys.length).toBeGreaterThan(20)
    for (const key of keys) {
      expect(strings.fr[key]?.trim(), key).toBeTruthy()
      expect(strings.fr[key], key).not.toBe(strings.en[key])
    }
  })

  it("renders the page in French for a French browser", async () => {
    const { doc, text } = mount(base({ app_data_read: () => ok(settingsFile({ mailbox: "box-two" })) }), "fr-FR")
    await settle()
    expect(doc.querySelector("h1")?.textContent).toBe("Plus")
    expect(text()).toContain("Boîtes et droits")
    expect(text()).toContain("Ne peut pas ranger le courrier")
  })
})
