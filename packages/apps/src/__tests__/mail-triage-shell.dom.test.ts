/**
 * Real-DOM coverage for the Mail Triage shell: the built `ui.path` document
 * runs in jsdom against a simulated host bridge (no daemon, no connector).
 * The mailbox answers are invented; the connection alias is a test value that
 * must never appear in the screen's source.
 */
import { afterEach, describe, expect, it } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import type { DomElement, DomWindow } from "jsdom"
import { loadAppHandle } from "@agentproto/app"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const UI_SRC = join(APP_DIR, "ui", "src")
const HTML = readFileSync(join(APP_DIR, ".agentproto", "ui", "index.html"), "utf8")
const ALIAS = "test-connection-alias"

type Envelope = { content: Array<{ type: "text"; text: string }>; isError?: true }
type Handler = (args: Record<string, unknown>) => unknown
interface Call {
  tool: string
  args: Record<string, unknown>
}

const ok = (data: unknown): Envelope => ({ content: [{ type: "text", text: JSON.stringify(data) }] })
const fail = (text: string): Envelope => ({ content: [{ type: "text", text }], isError: true })

const FULL = { read: true, triage: true, compose: true, send: true }
const mailbox = (id: string, rights = FULL, extra: Record<string, unknown> = {}) => ({
  id,
  address: `${id}@example.com`,
  capabilities: rights,
  ...extra,
})
const settings = (connection: string | null, connections_url = "") => ({ appId: "@agentproto/mail-triage", path: "settings.json", exists: true, content: { connection, mailbox: null, connections_url } })

const windows: DomWindow[] = []
afterEach(async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
  while (windows.length) windows.pop()!.close()
})

interface HostWindow extends DomWindow {
  MouseEvent: new (type: string, init?: { bubbles?: boolean }) => import("jsdom").DomEvent
}

function mount(handlers: Record<string, Handler>, language = "en-US", hash = "") {
  const calls: Call[] = []
  const opened: string[] = []
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    url: `https://example.test/apps/mail-triage/ui${hash}`,
    beforeParse(window) {
      Object.defineProperty((window as unknown as { navigator: object }).navigator, "language", { value: language })
      ;(window as unknown as { McpApp: unknown }).McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (name: string, args: Record<string, unknown>) => {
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
  const text = () => doc.querySelector("body")?.textContent ?? ""
  const click = (selector: string) => {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`no element ${selector}`)
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  }
  return { window, doc, calls, opened, text, click }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 40))
const all = (doc: { querySelectorAll(s: string): { length: number; [i: number]: DomElement } }, selector: string) =>
  Array.from({ length: doc.querySelectorAll(selector).length }, (_, i) => doc.querySelectorAll(selector)[i]!)

const connected = (list: unknown): Record<string, Handler> => ({
  app_data_read: () => ok(settings(ALIAS)),
  mcp_imported_call: () => ok(list),
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : []
  })
}

describe("navigation", () => {
  it("shows the four entries in the sidebar and in the bottom bar", async () => {
    const { doc } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    const labels = ["To answer", "History", "Rules", "More"]
    expect(all(doc, ".nav a").map(a => a.textContent)).toEqual(labels)
    expect(all(doc, ".as-tabbar .as-tab").map(a => a.textContent)).toEqual(labels)
    expect(doc.querySelector(".as-tabbar")).not.toBeNull()
  })

  it("gives every page its title", async () => {
    for (const [route, title] of [["inbox", "To answer"], ["history", "History"], ["rules", "Rules"]] as const) {
      const { doc, text } = mount(connected({ mailboxes: [mailbox("box-one")] }), "en-US", `#/${route}`)
      await settle()
      expect(doc.querySelector("h1")?.textContent).toBe(title)
      // History is the real page now, not the shell's placeholder: with no
      // run list from the app it says the history cannot be read.
      if (route === "history") expect(text()).toContain("The history cannot be read")
      expect(text()).not.toContain("undefined")
    }
  })

  it("switches page on a hash change", async () => {
    const { window, doc } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    window.location.hash = "#/history"
    window.dispatchEvent(new window.Event("hashchange"))
    expect(doc.querySelector("h1")?.textContent).toBe("History")
  })
})

describe("languages", () => {
  it("is English by default and French for a French browser", async () => {
    const fr = mount(connected({ mailboxes: [mailbox("box-one")] }), "fr-FR")
    await settle()
    expect(all(fr.doc, ".as-tabbar .as-tab").map(a => a.textContent)).toEqual(["À répondre", "Historique", "Règles", "Plus"])
    const other = mount(connected({ mailboxes: [mailbox("box-one")] }), "de-DE")
    await settle()
    expect(all(other.doc, ".as-tabbar .as-tab")[0]!.textContent).toBe("To answer")
  })

  it("has the same keys in both tables, every French value filled", async () => {
    const strings = (await import(/* @vite-ignore */ join(UI_SRC, "strings", "index.ts"))) as {
      en: Record<string, string>
      fr: Record<string, string>
    }
    expect(Object.keys(strings.fr).sort()).toEqual(Object.keys(strings.en).sort())
    for (const value of Object.values(strings.fr)) expect(value.trim()).not.toBe("")
  })

  it("keeps French text inside the translation tables", () => {
    const accented = /[àâçéèêëîïôûùüœÀÉÈ]/
    for (const file of sourceFiles(UI_SRC)) {
      if (/\.fr\.ts$/.test(file)) continue
      expect(accented.test(readFileSync(file, "utf8")), file).toBe(false)
    }
  })
})

describe("mailbox states", () => {
  it("shows the loading rows first", async () => {
    const { doc } = mount({
      app_data_read: () => new Promise(() => undefined),
    })
    await settle()
    expect(all(doc, ".as-sk-row").length).toBeGreaterThan(0)
  })

  it("tells what to do, without a link, when the installation names no connections page", async () => {
    const { doc, text } = mount({ app_data_read: () => ok(settings(null)) })
    await settle()
    expect(text()).toContain("No mailbox connected")
    expect(text()).toContain("Connect a mailbox in your host's connection settings, then pick it in Settings")
    expect(doc.querySelector("[data-action=open-connections]")).toBeNull()
  })

  it("links to the connections page the installation names, through the host", async () => {
    const { doc, click, opened } = mount({ app_data_read: () => ok(settings(null, "https://host.example.com/connections")) })
    await settle()
    expect(doc.querySelector("[data-action=open-connections]")?.getAttribute("href")).toBe("https://host.example.com/connections")
    click("[data-action=open-connections]")
    expect(opened).toEqual(["https://host.example.com/connections"])
  })

  it("accepts a host path and refuses any other scheme for the connections page", async () => {
    const path = mount({ app_data_read: () => ok(settings(null, "/hosted/connections")) })
    await settle()
    expect(path.doc.querySelector("[data-action=open-connections]")?.getAttribute("href")).toBe("/hosted/connections")
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example.com"]) {
      const m = mount({ app_data_read: () => ok(settings(null, bad)) })
      await settle()
      expect(m.doc.querySelector("[data-action=open-connections]")).toBeNull()
    }
  })

  it("treats a result over the host's size cap as unreachable, not as no mailbox", async () => {
    const marker = { truncated: true, totalBytes: 999999, hint: "narrow the query" }
    const forms = [() => ok(marker), () => fail(JSON.stringify(marker))]
    for (const form of forms) {
      const { text } = mount({ app_data_read: () => ok(settings(ALIAS)), mcp_imported_call: form })
      await settle()
      expect(text()).toContain("The mailbox does not answer")
      expect(text()).not.toContain("No mailbox connected")
    }
  })

  it("says no mailbox when the connection lists none", async () => {
    const { text } = mount(connected({ mailboxes: [] }))
    await settle()
    expect(text()).toContain("No mailbox connected")
  })

  it("offers a retry when the mailbox does not answer, then recovers", async () => {
    let up = false
    const { doc, text, click } = mount({
      app_data_read: () => ok(settings(ALIAS)),
      mcp_imported_call: () => (up ? ok({ mailboxes: [mailbox("box-one")] }) : fail("connection refused")),
    })
    await settle()
    expect(text()).toContain("The mailbox does not answer")
    expect(text()).toContain("Retry")
    up = true
    click("[data-action=retry]")
    await settle()
    expect(text()).not.toContain("The mailbox does not answer")
    expect(doc.querySelector("[data-slot=inbox]")).not.toBeNull()
  })

  it("shows Not measured, never a blank page, when the bridge refuses", async () => {
    const { doc, text } = mount({ app_data_read: () => fail("refused") })
    await settle()
    expect(text()).toContain("Not measured")
    expect(text()).not.toContain("refused")
    expect(doc.querySelector("h1")?.textContent).toBe("To answer")
  })

  it("shows Not measured when the host bridge is missing", async () => {
    const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "https://example.test/ui" })
    windows.push(dom.window)
    await settle()
    expect(dom.window.document.querySelector("body")?.textContent).toContain("Not measured")
  })
})

describe("rights", () => {
  it("states each right in plain words", async () => {
    const { doc, text } = mount(connected({ mailboxes: [mailbox("box-one", { read: true, triage: true, compose: true, send: false })] }))
    await settle()
    const chips = all(doc, "[data-right]").map(c => c.textContent)
    expect(chips).toEqual([
      "Read mail: allowed",
      "Sort mail: allowed",
      "Write a draft: allowed",
      "Send: not allowed",
    ])
    expect(text()).not.toMatch(/\bcompose\b|\btriage\b/)
  })

  it("explains a mailbox that can be read but not sorted, with a link", async () => {
    const { doc, text } = mount(connected({ mailboxes: [mailbox("box-one", { read: true, triage: false, compose: false, send: false })] }))
    await settle()
    expect(text()).toContain("This mailbox can be read but not sorted")
    expect(doc.querySelector("[data-state='state.noRight.title']")).not.toBeNull()
    expect(text()).toContain("Grant the right to sort mail in your host's connection settings")
  })

  it("greys an action whose right is missing", async () => {
    const view = (await import(/* @vite-ignore */ join(UI_SRC, "view.ts"))) as {
      renderAction: (rights: unknown, needs: string, label: string, action: string) => string
    }
    const none = { read: true, triage: false, compose: false, send: false }
    const dom = new JSDOM(`${view.renderAction(none, "triage", "Sort", "sort")}${view.renderAction(FULL, "triage", "Sort", "sort")}`)
    windows.push(dom.window)
    const buttons = all(dom.window.document, "button")
    expect(buttons[0]!.disabled).toBe(true)
    expect(buttons[1]!.disabled).toBeFalsy()
  })

  it("opens the mailbox on the right account", async () => {
    const { doc } = mount(connected({ mailboxes: [mailbox("box-one", FULL, { driver: "gmail" })] }))
    await settle()
    expect(doc.querySelector("[data-action=open-mailbox]")?.getAttribute("href")).toBe(
      "https://mail.google.com/mail/?authuser=box-one%40example.com",
    )
  })

  it("opens the mailbox link through the host and refuses a non-http address", async () => {
    const { doc, click, opened } = mount(connected({ mailboxes: [mailbox("box-one", FULL, { webUrl: "https://mail.example.com/u/1" })] }))
    await settle()
    click("[data-action=open-mailbox]")
    expect(opened).toEqual(["https://mail.example.com/u/1"])
    const bad = mount(connected({ mailboxes: [mailbox("box-two", FULL, { webUrl: "javascript:alert(1)" })] }))
    await settle()
    expect(bad.doc.querySelector("[data-action=open-mailbox]")).toBeNull()
    expect(doc.querySelector("[data-action=open-mailbox]")).not.toBeNull()
    const data = mount(connected({ mailboxes: [mailbox("box-three", FULL, { webUrl: "data:text/html,x" })] }))
    await settle()
    expect(data.doc.querySelector("[data-action=open-mailbox]")).toBeNull()
  })

  it("lets the user change the mailbox when there are several", async () => {
    const { doc, window } = mount(connected({ mailboxes: [mailbox("box-one"), mailbox("box-two")] }))
    await settle()
    const select = doc.querySelector("select[data-action=mailbox]")!
    expect(select.querySelectorAll("option").length).toBe(2)
    select.value = "box-two"
    select.dispatchEvent(new window.Event("change", { bubbles: true }))
    await settle()
    expect(doc.querySelector("select[data-action=mailbox]")?.value).toBe("box-two")
  })
})

describe("what the screen never shows", () => {
  it("has no key or secret field", async () => {
    const { doc } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    expect(doc.querySelector("input[type=password]")).toBeNull()
    for (const el of all(doc, "input, textarea")) {
      expect(`${el.getAttribute("name")} ${el.getAttribute("id")} ${el.getAttribute("placeholder")}`).not.toMatch(/key|secret|token|password/i)
    }
  })

  it("keeps the removed pieces removed", async () => {
    const { doc, text } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    expect(text()).not.toMatch(/urgent|newsletter|Claude|server/i)
    expect(doc.querySelector("select[data-action=server]")).toBeNull()
  })

  it("shows no proposed agreement level", async () => {
    const { text, calls } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    expect(text()).not.toMatch(/proposed|approve|bypass/i)
    expect(calls.map(c => c.tool)).not.toContain("tool_modes_get")
  })
})

describe("the mail module", () => {
  it("is the only caller of mcp_imported_call, and refuses a tool outside its list", async () => {
    const mail = (await import(/* @vite-ignore */ join(UI_SRC, "mail.ts"))) as {
      callMail: (alias: string, tool: string, args?: Record<string, unknown>) => Promise<unknown>
      MAIL_TOOLS: readonly string[]
    }
    await expect(mail.callMail("any", "messaging_send")).rejects.toThrow(/closed list/)
    await expect(mail.callMail("any", "messaging_approve")).rejects.toThrow(/closed list/)
    expect(mail.MAIL_TOOLS).toContain("mailbox_list")
    for (const file of sourceFiles(UI_SRC)) {
      if (file.endsWith("mail.ts")) continue
      expect(readFileSync(file, "utf8"), file).not.toContain("mcp_imported_call")
    }
  })

  it("calls the connector through the alias read from the settings", async () => {
    const { calls } = mount(connected({ mailboxes: [mailbox("box-one")] }))
    await settle()
    const imported = calls.find(c => c.tool === "mcp_imported_call")!
    expect(imported.args).toEqual({ alias: ALIAS, toolName: "mailbox_list", args: {} })
    expect(calls[0]).toEqual({ tool: "app_data_read", args: { appId: "@agentproto/mail-triage", path: "settings.json" } })
  })

  it("hard-codes no alias and no server name in the screen's source", () => {
    for (const file of sourceFiles(UI_SRC)) {
      const source = readFileSync(file, "utf8")
      expect(source, file).not.toContain(ALIAS)
      expect(source, file).not.toMatch(/alias\s*[:=]\s*["'`]/)
      expect(source, file).not.toContain("imported:")
    }
  })
})

describe("APP.md", () => {
  it("declares the whole batch's ui.tools at once", async () => {
    const app = await loadAppHandle(APP_DIR)
    expect(app.ui?.tools).toEqual([
      "mailtriage.rules.get",
      "mailtriage.run.list",
      "mailtriage.run.undo.record",
      "mailtriage.settings.set",
      "mcp_imported_call",
      "mcp_imported_list",
      "app_data_read",
      "tool_modes_get",
      "permissions_explain",
      "routine_list",
      "routine_set_enabled",
      "routine_trigger",
      "workflow_list",
      "workflow_status",
      "app_run",
      "app_status",
    ])
    expect(app.ui?.html).toContain("<script>")
  })
})
