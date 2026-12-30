/**
 * `action:"approve"` rules on imported-MCP tool calls: the call is held behind
 * a pinned approval from the approvals engine and only forwarded once the
 * approval was decided by a human channel AND consumed against the arguments
 * about to be sent.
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
import { HooksConfigError, parseHooksConfig } from "../config/hooks-config.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }

function writeHooks(workspace: string, rules: unknown[]): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules }))
}

const APPROVE_TRANSFER = {
  id: "approve-transfer",
  plane: "semantic",
  match: { tool: "imported:payments/create_transfer" },
  action: "approve",
}

async function waitForPendingApproval(engine: ApprovalsEngine) {
  for (let i = 0; i < 200; i++) {
    const [first] = engine.list({ status: "pending" })
    if (first) return first
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("no pending approval appeared")
}

describe("approve rules at the imported-call guard", () => {
  let tmp: string
  let workspace: string
  let registry: SessionsRegistry
  let proxy: McpProxyRegistry
  let engine: ApprovalsEngine
  let upstream: ReturnType<typeof vi.fn>
  let oldHome: string | undefined

  const install = (approvals: Parameters<typeof createImportedCallGuard>[0]["approvals"], timeoutMs = 5_000) => {
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace, timeoutMs, ...(approvals ? { approvals } : {}) }))
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "imported-approve-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    workspace = join(tmp, "ws")
    mkdirSync(workspace, { recursive: true })
    const bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    engine = createApprovalsEngine({
      homeDir: join(tmp, "approvals"),
      sessionEvents: bus,
      channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    })
    proxy = new McpProxyRegistry()
    upstream = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }))
    seedImports("payments", "ledger")
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({
      entry: {},
      client: { callTool: upstream },
      tools: [],
      lastError: null,
    })) as never)
    install(engine)
    writeHooks(workspace, [APPROVE_TRANSFER])
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("holds the call, then forwards it once after an approval, and consumes the approval", async () => {
    const args = { to: "acct-1", amount: 12, api_key: "sk-do-not-show" }
    const call = proxy.callTool("payments", "create_transfer", args)
    const pending = await waitForPendingApproval(engine)

    expect(upstream).not.toHaveBeenCalled()
    expect(pending.kind).toBe("imported-tool:payments/create_transfer")
    expect(pending.title).toContain("create_transfer")
    expect(pending.title).toContain("payments")
    expect(pending.requestedBy).toEqual({ operator: true })
    expect(pending.expiresAt).toBeDefined()
    expect(engine.getPayload(pending.id)).toEqual({ alias: "payments", toolName: "create_transfer", args })
    expect(pending.preview).toEqual({
      alias: "payments",
      toolName: "create_transfer",
      args: { to: "acct-1", amount: 12, api_key: "[redacted]" },
      // The readable card the engine writes, in the convention every card reads.
      summary: pending.title,
      sections: [
        { title: "Type", text: "Tool call · Tool" },
        { title: "Tool", text: "create_transfer, from payments" },
        { title: "Why", text: "Not stated" },
        { title: "To", text: "acct-1" },
        { title: "Amount", text: "12" },
        { title: "Api key", text: "hidden" },
        { title: "Requested by", text: "The operator" },
        { title: "Control", text: "The daemon runs the call after the answer and can stop it" },
      ],
    })
    expect(JSON.stringify(pending.preview)).not.toContain("sk-do-not-show")

    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(upstream).toHaveBeenCalledWith({ name: "create_transfer", arguments: args })
    expect(engine.get(pending.id)?.status).toBe("consumed")
  })

  it("sends nothing when the human rejects", async () => {
    const call = proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    const pending = await waitForPendingApproval(engine)
    await engine.decideByChannel(pending.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    const out = await call
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/rejected/i)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("sends nothing when the approval expires undecided", async () => {
    writeHooks(workspace, [{ ...APPROVE_TRANSFER, approve: { expiresInMs: 40 } }])
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/expired|timed out/i)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("sends nothing when the arguments change between the request and the send", async () => {
    const args: Record<string, unknown> = { to: "acct-1", amount: 12 }
    const call = proxy.callTool("payments", "create_transfer", args)
    const pending = await waitForPendingApproval(engine)
    args.to = "acct-2"
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    const out = await call
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/payload_mismatch/)
    expect(upstream).not.toHaveBeenCalled()
    expect(engine.get(pending.id)?.status).toBe("approved")
  })

  it("does not let an approval be replayed: it cannot be consumed twice, and a second call needs its own approval", async () => {
    const args = { to: "acct-1", amount: 12 }
    const first = proxy.callTool("payments", "create_transfer", args)
    const pending = await waitForPendingApproval(engine)
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await first
    expect(upstream).toHaveBeenCalledTimes(1)

    expect(() =>
      engine.consume(pending.id, { operator: true }, { alias: "payments", toolName: "create_transfer", args }),
    ).toThrowError(expect.objectContaining({ code: "approval_already_consumed" }))

    const second = proxy.callTool("payments", "create_transfer", args)
    const next = await waitForPendingApproval(engine)
    expect(next.id).not.toBe(pending.id)
    expect(upstream).toHaveBeenCalledTimes(1)
    await engine.decideByChannel(next.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    await second
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it("refuses when the engine rejects the consume (stub: replayed approval)", async () => {
    install({
      request: engine.request,
      wait: async id => ({ ...engine.get(id)!, status: "approved" as const }),
      consume: () => {
        throw Object.assign(new Error("already used"), { name: "ApprovalError", code: "approval_already_consumed" })
      },
    })
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/could not be used/)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("refuses when the engine throws on request", async () => {
    install({
      request: () => {
        throw new Error("disk full")
      },
      wait: engine.wait,
      consume: engine.consume,
    })
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/disk full/)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("refuses closed, with a clear reason, when the daemon has no approvals engine", async () => {
    install(undefined)
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/no approvals engine/)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("leaves other tools and other aliases untouched", async () => {
    for (const [alias, tool] of [
      ["payments", "list_transfers"],
      ["ledger", "create_transfer"],
    ] as const) {
      await expect(proxy.callTool(alias, tool, {})).resolves.toMatchObject({ ok: true })
    }
    expect(upstream).toHaveBeenCalledTimes(2)
    expect(engine.list()).toHaveLength(0)
  })

  it("is a no-op without any hooks.json, even with an engine", async () => {
    rmSync(join(workspace, ".agentproto"), { recursive: true, force: true })
    await expect(proxy.callTool("payments", "create_transfer", {})).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(engine.list()).toHaveLength(0)
  })

  it("a hold rule opens the same engine approval: pinned, consumed, no permission record", async () => {
    writeHooks(workspace, [{ ...APPROVE_TRANSFER, id: "hold-transfer", action: "hold" }])
    install(engine, 5_000)
    const call = proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    const pending = await waitForPendingApproval(engine)
    expect(pending.kind).toBe("imported-tool:payments/create_transfer")
    expect(registry.listPendingPermissions()).toHaveLength(0)
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(engine.get(pending.id)?.status).toBe("consumed")
  })

  it("a guard timeout shorter than the rule expiry also expires the approval", async () => {
    writeHooks(workspace, [{ ...APPROVE_TRANSFER, approve: { expiresInMs: 600_000 } }])
    install(engine, 40)
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(upstream).not.toHaveBeenCalled()
    const [record] = engine.list()
    expect(Date.parse(record!.expiresAt!) - Date.parse(record!.requestedAt)).toBeLessThanOrEqual(40)
    await new Promise(r => setTimeout(r, 20))
    expect(engine.get(record!.id)?.status).toBe("expired")
  })

  it("a deny rule matching the same call as an approve rule refuses it: the stricter wins, no card", async () => {
    writeHooks(workspace, [{ ...APPROVE_TRANSFER, id: "deny-bare", match: { tool: "create_transfer" }, action: "deny" }, APPROVE_TRANSFER])
    const out = await proxy.callTool("payments", "create_transfer", { to: "acct-1" })
    expect(out.ok).toBe(false)
    expect(upstream).not.toHaveBeenCalled()
    expect(engine.list({ status: "pending" })).toHaveLength(0)
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("binds the request to the calling session", async () => {
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: {
        sessionId: "acp-a",
        pid: 1,
        async *send() {
          yield { kind: "turn-end", reason: "completed" }
        },
        async cancel() {},
        async close() {},
      },
      adapterSlug: "claude-code",
    })
    const call = proxy.callTool("payments", "create_transfer", { to: "acct-1" }, { callerSessionId: desc.id })
    const pending = await waitForPendingApproval(engine)
    expect(pending.requestedBy).toEqual({ sessionId: desc.id })
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
  })
})

describe("approve rule schema", () => {
  const rule = (extra: Record<string, unknown>) =>
    JSON.stringify({ rules: [{ id: "r", plane: "semantic", match: { tool: "create_transfer" }, ...extra }] })

  it("accepts action approve with an optional expiry", () => {
    expect(parseHooksConfig(rule({ action: "approve" }))[0]).toMatchObject({ action: "approve" })
    expect(parseHooksConfig(rule({ action: "approve", approve: { expiresInMs: 1000 } }))[0]?.approve).toEqual({
      expiresInMs: 1000,
    })
  })

  it("rejects a bad expiry, a stray approve block, and security intent on the semantic plane", () => {
    expect(() => parseHooksConfig(rule({ action: "approve", approve: { expiresInMs: 0 } }))).toThrow(HooksConfigError)
    expect(() => parseHooksConfig(rule({ action: "approve", approve: { expiresInMs: "5" } }))).toThrow(HooksConfigError)
    expect(() => parseHooksConfig(rule({ action: "hold", approve: {} }))).toThrow(HooksConfigError)
    expect(() => parseHooksConfig(rule({ action: "approve", intent: "security" }))).toThrow(HooksConfigError)
  })
})
