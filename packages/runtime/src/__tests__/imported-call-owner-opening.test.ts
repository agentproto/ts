/**
 * The imported-call guard for a call made by the owner opening (`context.ownerOpening`): judged for `owner-opening:<account>`, and whatever
 * would ask a human (a `hold`, `gate` or `approve` hooks rule, a `tools.modes` line set to `approve`) is refused, with nothing sent and no
 * approval request left behind. A `bypass` line never applies to it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { seedImports } from "./helpers/seed-imports.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"

const OWNER = { ownerOpening: "owner-opening:42" }

describe("imported call guard, owner opening", () => {
  let tmp: string
  let workspace: string
  let registry: SessionsRegistry
  let proxy: McpProxyRegistry
  let engine: ApprovalsEngine
  let upstream: ReturnType<typeof vi.fn>
  let oldHome: string | undefined

  const writeHooks = (rules: unknown[]): void => {
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules }))
  }
  const install = (toolModes?: Record<string, { mode: "auto" | "approve" | "bypass" }>) =>
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace, timeoutMs: 2_000, approvals: engine, ...(toolModes ? { toolModes } : {}) }))

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "imported-owner-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    workspace = join(tmp, "ws")
    mkdirSync(workspace, { recursive: true })
    const bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    engine = createApprovalsEngine({ homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    proxy = new McpProxyRegistry()
    upstream = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }))
    seedImports("media")
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({ entry: {}, client: { callTool: upstream }, tools: [], lastError: null })) as never)
    install()
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("runs a call that no rule speaks about", async () => {
    await expect(proxy.callTool("media", "list", {}, OWNER)).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it.each(["hold", "approve"])("refuses a `%s` hooks rule on the imported target instead of asking the operator", async action => {
    writeHooks([{ id: "r", plane: "semantic", match: { tool: "imported:media/list" }, action }])
    const out = await proxy.callTool("media", "list", {}, OWNER)
    expect(out).toMatchObject({ ok: false })
    expect(upstream).not.toHaveBeenCalled()
    expect(engine.list({ status: "pending" })).toEqual([])
    // The same call from the operator (no owner opening) still opens an approval: the refusal is the owner's key only.
    const operator = proxy.callTool("media", "list", {})
    for (let i = 0; i < 100 && engine.list({ status: "pending" }).length === 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(engine.list({ status: "pending" })).toHaveLength(1)
    await engine.decideByChannel(engine.list({ status: "pending" })[0]!.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
    await operator
  })

  it("refuses a deny rule", async () => {
    writeHooks([{ id: "r", plane: "semantic", match: { tool: "list" }, action: "deny" }])
    expect(await proxy.callTool("media", "list", {}, OWNER)).toMatchObject({ ok: false })
    expect(upstream).not.toHaveBeenCalled()
  })

  it("refuses a tools.modes line set to approve, and a bypass line does not lift a hold rule", async () => {
    install({ "media/list": { mode: "approve" } } as never)
    expect(await proxy.callTool("media", "list", {}, OWNER)).toMatchObject({ ok: false })
    expect(engine.list({ status: "pending" })).toEqual([])
    install({ "media/list": { mode: "bypass" } } as never)
    writeHooks([{ id: "r", plane: "semantic", match: { tool: "list" }, action: "hold" }])
    expect(await proxy.callTool("media", "list", {}, OWNER)).toMatchObject({ ok: false })
    expect(upstream).not.toHaveBeenCalled()
  })
})
