/**
 * Approvals over MCP: the model-visible surface (`approval_request` /
 * `approval_get` / `approval_wait` / `approval_consume`), the app-only
 * `approval_card_decide` (visibility gate + real decide-by-ticket flow via
 * `resources/read`), and the ticket-secrecy invariant — the raw ticket
 * string must never appear in any tool call's serialized result.
 */

import type { IncomingMessage } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { registerUiResource } from "@agentproto/mcp-server"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import { registerApprovalCardDecideTool, registerApprovalCardListTool } from "../approvals/card-tool.js"
import { isolationInputOf } from "../http/edge.js"
import { readIsolationSetting } from "../apps/isolated/settings.js"
import { installIsolation, runWithReach } from "../apps/isolated/reach.js"
import { runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"
import { approvalCardResourceUri, renderApprovalCardHtml } from "../approvals/card.js"

let home: string
let engine: ApprovalsEngine
let client: Client

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-mcp-"))
  const bus = createSessionEventBus()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: bus,
    channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    ticketChannel: UI_CARD_CHANNEL,
  })
})

afterEach(async () => {
  await client?.close()
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

/** Wire a server exactly like `index.ts`'s `mcpServerFactory`: the
 *  model-visible tools, the app-only card-decide tool, and a `ui://`
 *  resource for every currently-pending approval. */
async function connectClient(callerSessionId?: string): Promise<Client> {
  const server = new McpServer({ name: "approvals-mcp-test", version: "0.0.0" })
  registerApprovalTools(server, { engine, ...(callerSessionId ? { callerSessionId } : {}) })
  registerApprovalCardDecideTool(server, engine)
  registerApprovalCardListTool(server, engine)
  for (const pending of engine.list({ status: "pending" })) {
    registerUiResource(server, {
      name: `approval-${pending.id}`,
      uri: approvalCardResourceUri(pending.id),
      html: () => renderApprovalCardHtml(pending.id),
    })
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const c = new Client({ name: "approvals-mcp-test-client", version: "0.0.0" })
  await c.connect(clientTransport)
  return c
}

function parse(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text) as Record<string, unknown>
}

describe("Approvals MCP: model-visible tools", () => {
  it("the published schema no longer requires `payload` (an exception request sends none)", async () => {
    client = await connectClient()
    const { tools } = await client.listTools()
    const schema = tools.find(t => t.name === "approval_request")?.inputSchema as { properties?: Record<string, unknown>; required?: string[] }
    expect(schema.properties).toHaveProperty("payload")
    expect(schema.required ?? []).not.toContain("payload")
  })

  it("a free request without `payload` is refused by name and opens nothing; an explicit null keeps opening one", async () => {
    client = await connectClient()
    const missing = parse(await client.callTool({ name: "approval_request", arguments: { kind: "send", title: "Send invoice", preview: { to: "a" } } }))
    expect(missing.error).toBe("payload_required")
    expect(missing.id).toBeUndefined()
    const nulled = parse(await client.callTool({ name: "approval_request", arguments: { kind: "send", title: "Send invoice", preview: { to: "a" }, payload: null } }))
    expect(nulled.status).toBe("pending")
  })

  it("accepts a free-form preview with a warning naming { summary, sections }, and changes neither preview nor payload hash", async () => {
    client = await connectClient()
    const preview = {
      category: "notice",
      resume: "A short invented summary.",
      messages: [{ agency: "Northwind Studio", subject: "Hello", body: "Line one\\nLine two" }],
    }
    const payload = { to: "hello@northwind.example", amount: 10 }
    const requested = parse(
      await client.callTool({ name: "approval_request", arguments: { kind: "send", title: "Send notice", preview, payload } }),
    )
    expect(requested.status).toBe("pending")
    expect(String(requested.warning)).toContain("{ summary, sections }")
    expect(String(requested.warning)).toContain("title")
    expect(String(requested.warning)).toContain("text")
    const got = parse(await client.callTool({ name: "approval_get", arguments: { id: requested.id } }))
    expect(got.preview).toEqual(preview)
    expect(got.payload).toEqual(payload)
    expect(got.payloadHash).toBe(requested.payloadHash)
    expect(got.contentSha256).toBe(requested.payloadHash)
    expect(got.warning).toBeUndefined()
  })

  it("gives no warning for a preview following { summary, sections }", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: {
          kind: "send",
          title: "Send notice",
          preview: { summary: "Send the notice", sections: [{ title: "To", text: "hello@northwind.example" }] },
          payload: { to: "hello@northwind.example" },
        },
      }),
    )
    expect(requested.status).toBe("pending")
    expect(requested.warning).toBeUndefined()
  })

  it("approval_request -> approval_get -> approval_consume, end to end (operator caller)", async () => {
    client = await connectClient()

    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: {
          kind: "send",
          title: "Send invoice",
          preview: { to: "a@b.invalid" },
          payload: { to: "a@b.invalid", amount: 10 },
        },
      }),
    )
    expect(requested.status).toBe("pending")
    const id = requested.id as string

    const got = parse(await client.callTool({ name: "approval_get", arguments: { id } }))
    expect(got.id).toBe(id)
    expect(got.payload).toEqual({ to: "a@b.invalid", amount: 10 })
    expect(got.contentSha256).toBe(requested.payloadHash)

    // No model-callable tool can decide it — approve directly on the
    // engine (standing in for a human channel) before consuming.
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    const consumed = parse(
      await client.callTool({
        name: "approval_consume",
        arguments: { id, payload: { to: "a@b.invalid", amount: 10 } },
      }),
    )
    expect(consumed.status).toBe("consumed")
  })

  it("approval_get cuts an oversized payload and says so, hash still covers the full one", async () => {
    client = await connectClient()
    const big = { text: "x".repeat(70_000) }
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Big", preview: {}, payload: big },
      }),
    )
    const got = parse(await client.callTool({ name: "approval_get", arguments: { id: requested.id } }))
    expect(got.payloadTruncated).toBe(true)
    expect(typeof got.payload).toBe("string")
    expect((got.payload as string).length).toBe(64_000)
    expect(got.contentSha256).toBe(requested.payloadHash)
  })

  it("a session caller (callerSessionId) can only consume its own request", async () => {
    client = await connectClient("sess_A")
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    // A different session tries to consume.
    const other = await connectClient("sess_B")
    const denied = parse(await other.callTool({ name: "approval_consume", arguments: { id, payload: { x: 1 } } }))
    expect(denied.error).toBe("not_requester")
    await other.close()

    const ok = parse(await client.callTool({ name: "approval_consume", arguments: { id, payload: { x: 1 } } }))
    expect(ok.status).toBe("consumed")
  })

  it("approval_wait resolves once a human decides", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string

    const waitPromise = client.callTool({ name: "approval_wait", arguments: { id, timeoutMs: 5000 } })
    await new Promise(r => setTimeout(r, 20))
    await engine.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    const waited = parse(await waitPromise)
    expect(waited.status).toBe("denied")
  })

  it("approval_get on an unknown id answers a structured error, not a throw", async () => {
    client = await connectClient()
    const res = parse(await client.callTool({ name: "approval_get", arguments: { id: "apr_ghost" } }))
    expect(res.error).toBe("approval_not_found")
  })
})

describe("Approvals MCP: nothing model-visible can decide", () => {
  it("approval_card_list's definition carries _meta.ui.visibility: ['app']", async () => {
    client = await connectClient()
    const { tools } = await client.listTools()
    const cardList = tools.find(t => t.name === "approval_card_list")
    expect(cardList).toBeDefined()
    expect((cardList?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"])
  })

  it("approval_card_decide's definition carries _meta.ui.visibility: ['app']", async () => {
    client = await connectClient()
    const { tools } = await client.listTools()
    const cardDecide = tools.find(t => t.name === "approval_card_decide")
    expect(cardDecide).toBeDefined()
    expect((cardDecide?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"])
  })

  it("filtering the tool list the way a host does for its model (drop visibility lacking 'model') leaves no way to decide", async () => {
    client = await connectClient()
    const { tools } = await client.listTools()
    const modelVisible = tools.filter(t => {
      const visibility = (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility
      // No declared `_meta.ui` at all ⇒ unrestricted, stays visible. A
      // declared visibility array that omits "model" is dropped.
      return visibility === undefined || visibility.includes("model")
    })
    const modelVisibleNames = modelVisible.map(t => t.name)
    expect(modelVisibleNames).toContain("approval_request")
    expect(modelVisibleNames).toContain("approval_get")
    expect(modelVisibleNames).toContain("approval_wait")
    expect(modelVisibleNames).toContain("approval_consume")
    expect(modelVisibleNames).not.toContain("approval_card_decide")
    expect(modelVisibleNames).not.toContain("approval_card_list")
  })
})

describe("Approvals MCP: ui_card channel via a real resources/read", () => {
  it("the ticket from a real resources/read works exactly once", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: { to: "a@b.invalid" }, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string
    const meta = requested._meta as { ui?: { resourceUri?: string } } | undefined
    expect(meta?.ui?.resourceUri).toBe(approvalCardResourceUri(id))

    // Re-connect with the resource now registered (the factory-rebuild
    // pattern index.ts uses — see connectClient's per-pending-approval loop).
    await client.close()
    client = await connectClient()

    const read = await client.readResource({ uri: approvalCardResourceUri(id) })
    const content = read.contents[0]
    if (!content || !("text" in content)) throw new Error("resource read returned no text content")
    const html = content.text
    expect(html).toContain("Approve")
    expect(html).toContain("Refuse")
    expect(html).not.toContain("var TICKET")

    // The page gets its ticket from the app-only list tool, after the handshake.
    const listed = (await client.callTool({ name: "approval_card_list", arguments: { approvalId: id } })) as {
      structuredContent?: { approvals: Array<{ id: string; ticket?: string }> }
    }
    const ticket = listed.structuredContent?.approvals.find(a => a.id === id)?.ticket
    expect(ticket).toBeTruthy()

    const decided = parse(
      await client.callTool({ name: "approval_card_decide", arguments: { approvalId: id, decision: "approve", ticket } }),
    )
    expect(decided.status).toBe("approved")

    // The exact same ticket cannot decide again.
    const replay = await client.callTool({
      name: "approval_card_decide",
      arguments: { approvalId: id, decision: "approve", ticket },
    })
    expect((replay as { isError?: boolean }).isError).toBe(true)
  })

  it("a wrong ticket is refused with a ticket_invalid-shaped error, approval stays pending", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string
    engine.mintCardTicket(id)

    const res = await client.callTool({
      name: "approval_card_decide",
      arguments: { approvalId: id, decision: "approve", ticket: "wrong-guess" },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    const text = (res as { content: Array<{ text?: string }> }).content[0]?.text ?? ""
    expect(text).toContain("ticket_invalid")
    expect(engine.get(id)?.status).toBe("pending")
  })
})

describe("Approvals MCP: the ticket never appears in a model-visible result", () => {
  it("not in approval_request / approval_get / approval_wait / approval_consume", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string
    const { ticket } = engine.mintCardTicket(id)

    const got = parse(await client.callTool({ name: "approval_get", arguments: { id } }))
    const waitResult = parse(await client.callTool({ name: "approval_wait", arguments: { id, timeoutMs: 50 } }))

    await engine.decideByChannel(id, "approve", UI_CARD_CHANNEL, { ipAddress: "mcp-app", userAgent: "mcp-app" }, { ticket: ticket })
    const consumed = parse(await client.callTool({ name: "approval_consume", arguments: { id, payload: { x: 1 } } }))

    for (const blob of [JSON.stringify(requested), JSON.stringify(got), JSON.stringify(waitResult), JSON.stringify(consumed)]) {
      expect(blob).not.toContain(ticket)
    }
  })
})

describe("Approvals MCP: reach on approval_request", () => {
  const base = { kind: "send", title: "Send", preview: {}, payload: { x: 1 } }

  it("refuses urgency now: a model-callable parameter never sets it", async () => {
    client = await connectClient("sess_model")
    const result = (await client.callTool({ name: "approval_request", arguments: { ...base, reach: { urgency: "now" } } })) as {
      isError?: boolean
      content?: Array<{ text?: string }>
    }
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(/Invalid input at reach/)
    expect(engine.list()).toHaveLength(0)
  })

  it("stores reach: false and urgency normal or digest", async () => {
    client = await connectClient("sess_model")
    for (const [n, reach] of [false, { urgency: "normal" }, { urgency: "digest" }].entries()) {
      // A repeat of the same content from the same session finds its request: each one asks for something else.
      const created = parse(await client.callTool({ name: "approval_request", arguments: { ...base, payload: { n }, reach } }))
      expect(engine.get(String(created.id))?.reach).toEqual(reach)
    }
  })

  it("leaves reach off the record when the request does not say", async () => {
    client = await connectClient()
    const created = parse(await client.callTool({ name: "approval_request", arguments: base }))
    expect(engine.get(String(created.id))).not.toHaveProperty("reach")
  })
})

describe("Approvals MCP: approval_cancel", () => {
  it("cancels the caller's own pending request; a consume is then refused", async () => {
    client = await connectClient()
    const requested = parse(
      await client.callTool({
        name: "approval_request",
        arguments: { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
      }),
    )
    const id = requested.id as string
    const cancelled = parse(
      await client.callTool({ name: "approval_cancel", arguments: { id, supersedeBy: "apr_next" } }),
    )
    expect(cancelled).toMatchObject({ status: "cancelled", supersedeBy: "apr_next" })
    expect(cancelled._meta).toBeUndefined()

    const consumed = parse(await client.callTool({ name: "approval_consume", arguments: { id, payload: { x: 1 } } }))
    expect(consumed.error).toBe("approval_not_approved")
    const again = parse(await client.callTool({ name: "approval_cancel", arguments: { id } }))
    expect(again.error).toBe("approval_not_pending")
  })
})

describe("Approvals MCP: a request of an app served on its own address", () => {
  it("is neither cancelled nor consumed by a call from a page, and stays as it was", async () => {
    const APP = "@acme/rules-desk"
    const restore = installIsolation(isolationInputOf(
      { getApp: () => ({}), getRun: () => undefined, listApps: () => [{ appId: APP, dir: "/apps/rules" }] },
      { setting: readIsolationSetting({ isolated: [APP] }) },
    ))
    try {
      client = await connectClient()
      const rec = engine.request({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, appId: APP } as never, { kind: "agent", sessionId: "s1" } as never)
      const page = { headers: { origin: "http://evil.example" }, socket: { localPort: 4711 } } as never
      for (const name of ["approval_cancel", "approval_consume"]) {
        const out = parse(await runWithReach(page, () => client.callTool({ name, arguments: { id: rec.id, payload: { x: 1 } } })))
        expect(out.error, name).toBe("app_isolated")
      }
      expect(engine.get(rec.id)?.status).toBe("pending")
    } finally { restore() }
  })
})

describe("Approvals MCP: a decide ticket used for a request of an app served on its own address", () => {
  const request = (headers: Record<string, string>): IncomingMessage => ({ headers, socket: { localPort: 4711 } }) as unknown as IncomingMessage
  const operator: CallerProof = { kind: "operator" }
  it("refuses a caller that does not reach the app, leaves the request pending and the ticket good for a caller that does", async () => {
    const APP = "@acme/rules-desk"
    const restore = installIsolation(isolationInputOf(
      { getApp: () => ({}), getRun: () => undefined, listApps: () => [{ appId: APP, dir: "/apps/rules" }] },
      { setting: readIsolationSetting({ isolated: [APP] }) },
    ))
    try {
      client = await connectClient()
      const rec = engine.request({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, appId: APP }, { sessionId: "s1" })
      const { ticket } = engine.mintCardTicket(rec.id)
      const decide = () => client.callTool({ name: "approval_card_decide", arguments: { approvalId: rec.id, decision: "approve", ticket } })
      // The refusal is plain text (the tool's error wrapper), not JSON.
      const refused = (await runWithReach(request({ origin: "http://other.example" }), decide)) as { isError?: boolean; content: Array<{ text?: string }> }
      expect(refused.isError).toBe(true)
      expect(refused.content[0]?.text ?? "").toContain("app_isolated")
      expect(engine.get(rec.id)?.status).toBe("pending")
      // The refusal comes from the reach and does not spend the ticket: the same ticket, used by a proven operator with no Origin, decides.
      const decided = parse(await runWithReach(request({}), () => runWithProof({ current: () => operator }, decide)))
      expect(decided.status).toBe("approved")
    } finally { restore() }
  })
})
