/**
 * A link-session token (the owner opening's session link included) that reaches an `imported:` tool through `ui.toolScope` is judged by the
 * imported-call guard as the owner opening, not as the operator at the machine: the identity rides on the call, an `ask` is refused, never opened.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initDataRoot } from "../apps/data-markers.js"
import { createAppRegistry } from "../apps/registry.js"
import { performAppToolCall } from "../apps/tools.js"
import { importedCallSubject } from "../apps/imported-call-subject.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"

const APP = "@acme/viewer"

describe("imported call subject", () => {
  it("is the owner opening for a link token, the key's own subject when given, and nothing for a session or the operator", () => {
    expect(importedCallSubject(undefined, undefined)).toBeUndefined()
    expect(importedCallSubject("owner-opening:7", undefined)).toBe("owner-opening:7")
    expect(importedCallSubject(undefined, { claims: { telegramUserId: "42" } })).toBe("owner-opening:42")
    expect(importedCallSubject(undefined, { claims: {} })).toBe("owner-opening:link-session")
  })
})

describe("a link token naming an imported tool in ui.toolScope", () => {
  let tmp: string
  let registry: SessionsRegistry
  let engine: ApprovalsEngine
  let proxy: McpProxyRegistry
  let upstream: ReturnType<typeof vi.fn>
  let oldHome: string | undefined
  let apps = createAppRegistry()

  beforeEach(() => {
    apps = createAppRegistry()
    tmp = mkdtempSync(join(tmpdir(), "link-imported-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    const workspace = join(tmp, "ws")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "r", plane: "semantic", match: { tool: "imported:media/list" }, action: "hold" }] }))
    const bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    engine = createApprovalsEngine({ homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    proxy = new McpProxyRegistry()
    upstream = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }))
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({ entry: {}, client: { callTool: upstream }, tools: [], lastError: null })) as never)
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace, timeoutMs: 1_000, approvals: engine }))
    initDataRoot(join(tmp, "home", "app-data"))
    const dir = join(tmp, "app")
    mkdirSync(dir, { recursive: true })
    apps.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["imported:media/list"], toolScope: { "imported:media/list": { id: "$link.sessionId" } } } } as never)
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const callImportedTool = async (alias: string, tool: string, args: Record<string, unknown>, _sid?: string, subject?: string): Promise<unknown> => {
    const out = await proxy.callTool(alias, tool, args, subject ? { ownerOpening: subject } : undefined)
    if (!out.ok) throw new Error(out.error)
    return out.result
  }

  it("is refused by an ask rule, with no approval opened and nothing sent", async () => {
    const res = await performAppToolCall(apps, { appId: APP, tool: "imported:media/list", args: {} }, { callImportedTool }, { sessionId: "s1", telegramUserId: "42" })
    expect(JSON.stringify(res)).toContain("nothing was sent")
    expect("isError" in res).toBe(true)
    expect(upstream).not.toHaveBeenCalled()
    expect(engine.list({ status: "pending" })).toEqual([])
  })

  it("is judged as the operator when there is no link token: the same rule asks for an approval", async () => {
    const call = performAppToolCall(apps, { appId: APP, tool: "imported:media/list", args: {} }, { callImportedTool })
    for (let i = 0; i < 100 && engine.list({ status: "pending" }).length === 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(engine.list({ status: "pending" })).toHaveLength(1)
    await engine.decideByChannel(engine.list({ status: "pending" })[0]!.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "t" })
    await call
  })
})
