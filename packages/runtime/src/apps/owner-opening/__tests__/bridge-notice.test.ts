import { describe, expect, it } from "vitest"

import { OWNER_BRIDGE_SOURCE } from "../bridge-script.js"

/** Runs the bridge against stubs and returns the notices it showed for each scripted answer. */
async function notices(answers: Array<{ status: number; body: unknown }>): Promise<string[]> {
  const shown: string[] = []
  const handlers: Array<() => void> = []
  const el = (): Record<string, unknown> => {
    const node: Record<string, unknown> = {
      style: {}, setAttribute: () => undefined, appendChild: (child: Record<string, unknown>) => { if (typeof child.textContent === "string" && child.tag === "msg") shown.push(child.textContent); return child },
      attachShadow: () => ({ appendChild: (box: { children?: Array<Record<string, unknown>> }) => { for (const c of box.children ?? []) if (c.tag === "msg") shown.push(c.textContent as string) } }),
    }
    return node
  }
  let created = 0
  const document = {
    body: { appendChild: () => undefined }, documentElement: { setAttribute: () => undefined }, addEventListener: () => undefined,
    createElement: () => {
      const node = el()
      const order = created++ % 4
      node.tag = order === 2 ? "msg" : "other"
      const kids: Array<Record<string, unknown>> = []
      node.children = kids
      node.appendChild = (c: Record<string, unknown>) => { kids.push(c); return c }
      return node
    },
  }
  const queue = [...answers]
  const fetchStub = async (url: string): Promise<unknown> => {
    if (String(url).endsWith("open/telegram/key")) return { ok: true, status: 200, json: async () => ({ key: "k" }), headers: { get: () => null } }
    const next = queue.shift() as { status: number; body: unknown }
    return { ok: next.status === 200, status: next.status, json: async () => next.body, headers: { get: () => null } }
  }
  const location = { hash: "#ownerCode=abc", href: "https://h.example/app/", origin: "https://h.example", pathname: "/app/", search: "", ancestorOrigins: [] }
  const run = new Function(
    "toolTarget", "newRequestId", "location", "history", "navigator", "document", "window", "fetch", "addEventListener", "URL", "AbortController",
    `${OWNER_BRIDGE_SOURCE}\nreturn OW;`,
  )
  const ow = run("https://h.example/api/tool-call", () => "r1", location, { replaceState: () => undefined, state: null, length: 1, pushState: () => undefined, back: () => undefined, go: () => undefined }, { language: "en" }, document, { parent: null, history: { length: 1, pushState: () => undefined, back: () => undefined, go: () => undefined } }, fetchStub,
    (n: string, h: () => void) => { if (n === "pointerdown") handlers.push(h) }, URL, AbortController) as { call: (b: string, n: string, a: object) => Promise<unknown> }
  for (const answer of answers) {
    handlers.forEach(h => h())
    // Each call is made right after a tap, so every kind may show.
    await ow.call("https://h.example/api/tool-call", "some_tool", {}).catch(() => undefined)
    void answer
    await new Promise(r => setTimeout(r, 0))
  }
  return shown
}

const inner = (body: object) => ({ status: 200, body: { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] } })

describe("owner bridge notices for an approval_required answer", () => {
  it("names the chat only when a card is pending", async () => {
    expect(await notices([inner({ ok: false, error: "approval_required", where: "approval-card" })])).toEqual(["Confirm in the chat, then try again if needed."])
  })
  it("names the paired browser when the action belongs there", async () => {
    expect(await notices([inner({ ok: false, error: "approval_required", where: "paired-browser" })])).toEqual(["Use the paired browser or the computer for this action."])
  })
  it("keeps the previous notice when no `where` comes with it (switch off or screen access)", async () => {
    expect(await notices([inner({ ok: false, error: "approval_required" })])).toEqual(["This action is done on your computer."])
    expect(await notices([{ status: 403, body: { ok: false, error: "approval_required" } }])).toEqual(["This action is done on your computer."])
    expect(await notices([{ status: 403, body: { ok: false, error: "host_only" } }])).toEqual(["This action is done on your computer."])
  })
})

describe("owner bridge notices for a call that failed", () => {
  it("shows the generic sentence the page is left with, instead of nothing", async () => {
    expect(await notices([inner({ ok: false, error: "call_failed" })])).toEqual(["The call could not be completed."])
    expect(await notices([{ status: 200, body: { isError: true, content: [{ type: "text", text: "agent_start: no auth profile" }] } }])).toEqual([])
  })
  it("stays quiet on a result the page already says was too large", async () => {
    expect(await notices([{ status: 502, body: { ok: false, error: "result_too_large" } }])).toEqual([])
  })
})
