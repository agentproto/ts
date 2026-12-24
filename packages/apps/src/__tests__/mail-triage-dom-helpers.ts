/** Shared by the Mail Triage DOM tests: the built screen in jsdom against a simulated host bridge. */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import type { DomElement, DomWindow } from "jsdom"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const HTML = readFileSync(join(APP_DIR, ".agentproto", "ui", "index.html"), "utf8")

export type Handler = (args: Record<string, unknown>) => unknown
export interface Call {
  tool: string
  args: Record<string, unknown>
}
export const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] })
export const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true })

export const FULL = { read: true, triage: true, compose: true, send: true }
export const mailbox = (id: string, extra: Record<string, unknown> = {}) => ({ id, address: `${id}@example.com`, capabilities: FULL, ...extra })

const windows: DomWindow[] = []
export function closeWindows(): void {
  while (windows.length) windows.pop()!.close()
}

interface HostWindow extends DomWindow {
  Event: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => import("jsdom").DomEvent
  MouseEvent: new (type: string, init?: { bubbles?: boolean }) => import("jsdom").DomEvent
}

export function mount(handlers: Record<string, Handler>, hash: string) {
  const calls: Call[] = []
  const opened: string[] = []
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    url: `https://example.test/apps/mail-triage/ui#${hash}`,
    beforeParse(window) {
      Object.defineProperty((window as unknown as { navigator: object }).navigator, "language", { value: "en-US" })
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
  const submit = (selector: string) => {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`no element ${selector}`)
    el.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
  }
  const type = (selector: string, value: string) => {
    const el = doc.querySelector(selector) as unknown as { value: string } | null
    if (!el) throw new Error(`no element ${selector}`)
    el.value = value
  }
  const click = (selector: string) => {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`no element ${selector}`)
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  }
  return { doc, calls, opened, submit, type, click }
}

export const settle = () => new Promise(resolve => setTimeout(resolve, 80))

export const all = (doc: { querySelectorAll(s: string): { length: number; [i: number]: DomElement } }, selector: string) =>
  Array.from({ length: doc.querySelectorAll(selector).length }, (_, i) => doc.querySelectorAll(selector)[i]!)

/** Settings and connection answers every page test needs. */
export const base = (over: Record<string, Handler> = {}, mailboxes: unknown[] = [mailbox("box-one")], settings: Record<string, unknown> = {}): Record<string, Handler> => ({
  app_data_read: args => ok(args.path === "settings.json" ? { exists: true, content: { connection: "conn-a", mailbox: null, ...settings } } : { exists: false }),
  mcp_imported_list: () => ok({ imports: [{ id: "i1", alias: "conn-a" }] }),
  mcp_imported_call: () => ok({ mailboxes }),
  ...over,
})
