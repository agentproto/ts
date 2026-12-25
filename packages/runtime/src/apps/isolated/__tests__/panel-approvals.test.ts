/**
 * The approvals panel as the daemon declares it: served on its own origin, one declared read, no MCP tool, an id nothing installed can take.
 * Everything here goes through the daemon's real defaults (`OWN_ORIGIN_PANEL_APPS`, `OWN_ORIGIN_PANEL_READS`), none injected.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, describe, expect, it } from "vitest"

import { isolationInputOf, serveEdge } from "../../../http/edge.js"
import { ANTIGRAVITY_PROFILE_TOOLS } from "../../../tools/tool-profiles.js"
import { OWN_ORIGIN_PANEL_APPS, OWN_ORIGIN_PANEL_POSTS, OWN_ORIGIN_PANEL_READS, builtinPanelCatalogEntries, makeBuiltinPanelApps, resolveBuiltinPanelUi } from "../../builtin-apps.js"
import { installIsolation, installRefusal } from "../reach.js"
import { labelOfApp, readIsolationSetting } from "../settings.js"

const ID = "@agentproto/approvals"
const PORT = 4711
const registry = { getApp: (id: string) => (id === ID ? {} : undefined) }
let restore: (() => void) | undefined
afterEach(() => { restore?.(); restore = undefined })

const sandbox = { classifyHost: () => undefined, isSandboxRequest: () => false, handle() {} } as never
function ask(host: string, path: string, headers: Record<string, string> = {}, method = "GET"): { served: boolean; status?: number } {
  const req = { method, url: path, headers: { host, ...headers }, socket: { localPort: PORT, remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage
  const out: { status?: number } = {}
  const res = { writeHead(s: number) { out.status = s; return res }, end() {} } as unknown as ServerResponse
  const served = serveEdge(req, res, sandbox, isolationInputOf(registry, { setting: readIsolationSetting(undefined) }))
  return { served, ...(out.status !== undefined ? { status: out.status } : {}) }
}

describe("the approvals panel", () => {
  it("is the one required panel, with exactly its three declared reads, and every declared read belongs to a required panel", () => {
    expect(OWN_ORIGIN_PANEL_APPS).toEqual([ID])
    expect(OWN_ORIGIN_PANEL_READS).toEqual({ [ID]: ["/approvals/inbox", "/approvals/rules", "/approvals/rules/preview", "/approvals/rules/draft"] })
    for (const [id, paths] of Object.entries(OWN_ORIGIN_PANEL_READS)) {
      expect(OWN_ORIGIN_PANEL_APPS).toContain(id)
      for (const p of paths) expect(p).toMatch(/^\/[a-z0-9/_-]+$/)
    }
  })
  it("is served as a page by the daemon, with no tool, and is not an MCP app", () => {
    const ui = resolveBuiltinPanelUi(ID, "http://127.0.0.1:1")
    expect(ui).toBeDefined()
    expect(ui!.tools).toEqual([])
    expect(ui!.html).toContain("<html")
    const stub = { listSessions: () => [], httpBaseUrl: "http://127.0.0.1:1", isSessionChatInstalled: () => false, listTasks: () => ({ boardId: "ws:x", tasks: [] }) }
    expect(makeBuiltinPanelApps(stub).map(a => a.id).filter(i => /approvals/.test(i))).toEqual([])
    expect(builtinPanelCatalogEntries().filter(e => e.appId === ID)).toEqual([])
    expect(ANTIGRAVITY_PROFILE_TOOLS.filter(t => /approvals/.test(t) && t.startsWith("app_ui"))).toEqual([])
  })
  it("cannot be taken by an installed app, not even from an operator, whatever the setting", () => {
    for (const setting of [undefined, { isolated: [] }, { isolated: "nope" }]) {
      restore?.()
      restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting(setting) }))
      expect(installRefusal(ID, "/x", undefined)).toMatch(/app_isolated/)
      expect(installRefusal(ID, "/x", "/x")).toMatch(/app_isolated/)
    }
  })
  it("reads the inbox and the two rules reads on its own host with the real defaults, and nothing else (the code route is not one)", () => {
    const host = `${labelOfApp(ID)}.localhost:${PORT}`
    const same = { "sec-fetch-site": "same-origin" }
    expect(ask(host, "/approvals/inbox?limit=5", same)).toEqual({ served: false })
    // The edge lets the rules reads through for the handler to judge: without a grant it answers 403 itself (`approvals-rules-grant-server.test.ts`).
    for (const p of ["/approvals/rules", "/approvals/rules/preview?agent=a&target=b"]) expect(ask(host, p, same), p).toEqual({ served: false })
    for (const p of ["/approvals", "/approvals/rules/", "/approvals/rules/preview/", "/approvals/rules/grant", "/approvals/rules/x", "/approvals/Rules", "/approvals/inbox/", "/sessions", "/mcp"]) {
      expect(ask(host, p, same), p).toMatchObject({ served: true, status: 403 })
    }
    expect(ask(host, "/approvals/inbox", {})).toMatchObject({ served: true, status: 403 })
    expect(ask(host, "/approvals/inbox", same, "POST")).toMatchObject({ served: true, status: 403 })
    for (const p of ["/approvals/rules", "/approvals/rules/preview", "/approvals/rules/grant"]) expect(ask(host, p, same, "POST"), `POST ${p}`).toMatchObject({ served: true, status: 403 })
    // The usual host is not changed by the panel: the inbox read is not the edge's to answer there.
    expect(ask(`127.0.0.1:${PORT}`, "/approvals/inbox", same)).toEqual({ served: false })
  })
  it("takes the panel's three declared POST calls from its own origin only, and a read of their state with the same-origin proof", () => {
    const host = `${labelOfApp(ID)}.localhost:${PORT}`
    const mine = `http://${host}`
    const same = { "sec-fetch-site": "same-origin" }
    expect(OWN_ORIGIN_PANEL_POSTS).toEqual({ [ID]: ["/approvals/rules/draft", "/approvals/rules/draft/send", "/approvals/rules/draft/cancel"] })
    for (const p of OWN_ORIGIN_PANEL_POSTS[ID]!) expect(ask(host, p, { origin: mine }, "POST"), `POST ${p}`).toEqual({ served: false })
    for (const origin of [undefined, "http://evil.localhost:4711", "null", "http://127.0.0.1:4711", `${mine}.evil.test`]) {
      for (const p of OWN_ORIGIN_PANEL_POSTS[ID]!) expect(ask(host, p, origin === undefined ? same : { origin }, "POST"), `${origin} ${p}`).toMatchObject({ served: true, status: 403 })
    }
    expect(ask(host, "/approvals/rules/draft", same)).toEqual({ served: false })
    // Only the exact paths, and only the method each was declared for.
    for (const p of ["/approvals/rules/draft/", "/approvals/rules/draft/x", "/approvals/rules/draft/send/", "/approvals/Rules/draft"]) expect(ask(host, p, { origin: mine }, "POST"), p).toMatchObject({ served: true, status: 403 })
    for (const p of ["/approvals/rules/draft/send", "/approvals/rules/draft/cancel"]) expect(ask(host, p, same), `GET ${p}`).toMatchObject({ served: true, status: 403 })
    for (const m of ["PUT", "DELETE", "PATCH"]) expect(ask(host, "/approvals/rules/draft", { origin: mine }, m), m).toMatchObject({ served: true, status: 403 })
    // The usual host is not changed: the edge leaves it to the handler, which refuses it there (`panel_only`).
    expect(ask(`127.0.0.1:${PORT}`, "/approvals/rules/draft", { origin: mine }, "POST")).toEqual({ served: false })
  })
})
