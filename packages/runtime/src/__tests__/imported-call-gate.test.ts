/**
 * Per-call human approval on imported-MCP tool calls, scoped by a
 * `.agentproto/hooks.json` rule (`{"match":{"tool":"send_message"},"action":"hold"}`).
 *
 * Two layers under test:
 *   - `registry.requestToolPermission` - a daemon-originated permission that
 *     lives in the SAME pending-permissions inbox as an ACP
 *     `session/request_permission` (permissions_list / permissions_respond,
 *     `session:permission-request` on the bus), but has no driver RPC behind
 *     it: resolving it resumes the daemon-side caller. The registry keeps the
 *     seam; the imported-call guard no longer opens one.
 *   - `createImportedCallGuard` + `McpProxyRegistry.setCallGuard` - the seam
 *     every imported-MCP call goes through (mcp_imported_call, the
 *     /mcp/imported/<id> passthrough, transmit_message, app_tool_call).
 *
 * At the guard, every non-allow hooks rule (`hold`, `gate`, `deny`, `approve`)
 * opens a pinned approval from the approvals engine - never a pending
 * permission - and the `tools.modes` table on the imported target
 * `<alias>/<tool>` wins over the hooks rule (`auto` opens nothing, `bypass`
 * passes with a journal line, `approve` asks with the line's `approver`).
 * The action gate's `ask` verdict forces the same engine approval.
 *
 * The default (no hooks.json, no table line, no `ask` verdict) must be a
 * byte-for-byte no-op: the call reaches the upstream with no pending entry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createActionGate, createDefaultActionRegistry, type ActionGate } from "../permissions/action-gate.js"

function writeHooks(workspace: string, rules: unknown[]): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules }))
}

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }

const HOLD_SEND_MESSAGE = {
  id: "hold-send-message",
  plane: "semantic",
  match: { tool: "send_message" },
  action: "hold",
}

async function waitForPending(registry: SessionsRegistry, n = 1): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (registry.listPendingPermissions().length >= n) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("no pending permission appeared")
}

describe("registry.requestToolPermission", () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tool-perm-"))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it("parks a daemon-originated permission in the shared inbox and announces it on the bus", async () => {
    const bus = createSessionEventBus()
    const events: SessionEvent[] = []
    bus.onAny(e => events.push(e))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })

    const outcome = registry.requestToolPermission({
      toolName: "send_message",
      text: 'Allow "send_message" on agentpush?',
      rawInput: { to: "x", text: "hi" },
    })
    await waitForPending(registry)

    const [pending] = registry.listPendingPermissions()
    expect(pending).toMatchObject({ toolName: "send_message", rawInput: { to: "x", text: "hi" } })
    expect(pending!.options.map(o => o.kind)).toEqual(["allow_once", "reject_once"])
    expect(events.find(e => e.type === "session:permission-request")).toMatchObject({
      permissionId: pending!.id,
      toolName: "send_message",
    })

    const res = await registry.respondPermission(pending!.id, { decision: "approve" })
    expect(res).toMatchObject({ ok: true, decision: "approve", optionId: "allow_once" })
    await expect(outcome).resolves.toMatchObject({ decision: "approve" })
    expect(registry.listPendingPermissions()).toHaveLength(0)
    expect(events.find(e => e.type === "session:permission-resolved")).toMatchObject({
      permissionId: pending!.id,
      decision: "approve",
    })
    registry.shutdown()
  })

  it("resolves as deny on reject_once", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s") })
    const outcome = registry.requestToolPermission({ toolName: "send_message", text: "?" })
    await waitForPending(registry)
    const [pending] = registry.listPendingPermissions()
    await registry.respondPermission(pending!.id, { decision: "deny" })
    await expect(outcome).resolves.toMatchObject({ decision: "deny" })
    registry.shutdown()
  })

  it("never turns allow-always into a standing grant: scope:always still resolves allow_once", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s") })
    const outcome = registry.requestToolPermission({ toolName: "send_message", text: "?" })
    await waitForPending(registry)
    const [pending] = registry.listPendingPermissions()
    const res = await registry.respondPermission(pending!.id, { decision: "approve", scope: "always" })
    expect(res).toMatchObject({ ok: true, optionId: "allow_once" })
    await outcome
    registry.shutdown()
  })

  it("fails closed on timeout and clears the inbox entry", async () => {
    const bus = createSessionEventBus()
    const events: SessionEvent[] = []
    bus.onAny(e => events.push(e))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    const outcome = await registry.requestToolPermission({ toolName: "send_message", text: "?", timeoutMs: 30 })
    expect(outcome).toMatchObject({ decision: "cancelled", reason: "timeout" })
    expect(registry.listPendingPermissions()).toHaveLength(0)
    expect(events.find(e => e.type === "session:permission-resolved")).toMatchObject({ decision: "cancelled" })
    registry.shutdown()
  })

  it("persists the cleared awaitingPermission flag when a gate times out", async () => {
    const persistPath = join(tmp, "sessions.json")
    const registry = createSessionsRegistry({ persistPath, transcriptDir: join(tmp, "s") })
    const fake: AgentSessionLike = {
      sessionId: "acp-t",
      pid: 1,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: fake, adapterSlug: "claude-code" })
    const outcome = await registry.requestToolPermission({ sessionId: desc.id, toolName: "send_message", text: "?", timeoutMs: 1800 })
    expect(outcome).toMatchObject({ decision: "cancelled", reason: "timeout" })
    expect(registry.get(desc.id)?.awaitingPermission).toBeFalsy()

    await new Promise(r => setTimeout(r, 1900))
    const onDisk = JSON.parse(readFileSync(persistPath, "utf8")) as { sessions: Array<{ id: string; awaitingPermission?: boolean }> }
    expect(onDisk.sessions.find(s => s.id === desc.id)?.awaitingPermission).toBeFalsy()
    registry.shutdown()
  })

  it("cancels (fails closed) when its owning session dies, and flags the session while parked", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s") })
    const fake: AgentSessionLike = {
      sessionId: "acp-x",
      pid: 1,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: fake, adapterSlug: "claude-code" })
    const outcome = registry.requestToolPermission({ sessionId: desc.id, toolName: "send_message", text: "?" })
    await waitForPending(registry)
    expect(registry.get(desc.id)?.awaitingPermission).toBe(true)
    expect(registry.listPendingPermissions({ sessionId: desc.id })).toHaveLength(1)

    registry.kill(desc.id)
    await expect(outcome).resolves.toMatchObject({ decision: "cancelled" })
    expect(registry.listPendingPermissions()).toHaveLength(0)
    registry.shutdown()
  })
})

describe("createImportedCallGuard on McpProxyRegistry", () => {
  let tmp: string
  let workspace: string
  let registry: SessionsRegistry
  let proxy: McpProxyRegistry
  let engine: ApprovalsEngine
  let upstream: ReturnType<typeof vi.fn>
  let oldHome: string | undefined

  const install = (overrides: Partial<Parameters<typeof createImportedCallGuard>[0]> = {}, timeoutMs = 2_000) => {
    proxy.setCallGuard(
      createImportedCallGuard({
        registry,
        workspace,
        timeoutMs,
        approvals: engine,
        ...overrides,
      }),
    )
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "imported-gate-"))
    workspace = join(tmp, "ws")
    mkdirSync(workspace, { recursive: true })
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    mkdirSync(join(tmp, "home"), { recursive: true })
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s") })
    engine = createApprovalsEngine({
      homeDir: join(tmp, "approvals"),
      sessionEvents: createSessionEventBus(),
      channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    })
    proxy = new McpProxyRegistry()
    upstream = vi.fn(async () => ({ content: [{ type: "text", text: "sent" }] }))
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({
      entry: {},
      client: { callTool: upstream },
      tools: [],
      lastError: null,
    })) as never)
    install()
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  async function waitForPendingApproval(): Promise<ReturnType<ApprovalsEngine["list"]>[number]> {
    for (let i = 0; i < 200; i++) {
      const [first] = engine.list({ status: "pending" })
      if (first) return first
      await new Promise(r => setTimeout(r, 5))
    }
    throw new Error("no pending approval appeared")
  }

  it("is a no-op without a hooks.json: the call reaches the upstream, nothing is opened", async () => {
    const out = await proxy.callTool("agentpush", "send_message", { text: "hi" })
    expect(out).toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(engine.list()).toHaveLength(0)
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("a hold rule opens an engine approval, never a pending permission, and forwards on approval", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    const args = { to: "jeremy", text: "hello" }
    const call = proxy.callTool("agentpush", "send_message", args)
    const pending = await waitForPendingApproval()

    expect(upstream).not.toHaveBeenCalled()
    expect(pending.kind).toBe("imported-tool:agentpush/send_message")
    expect(pending.target).toBe("agentpush/send_message")
    expect(engine.getPayload(pending.id)).toEqual({ alias: "agentpush", toolName: "send_message", args })
    // The old path parked a permission here; the engine approval replaces it.
    expect(registry.listPendingPermissions()).toHaveLength(0)

    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(upstream).toHaveBeenCalledWith({ name: "send_message", arguments: args })
    expect(engine.get(pending.id)?.status).toBe("consumed")
  })

  it("sends nothing when the human rejects the hold approval", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
    const pending = await waitForPendingApproval()
    await engine.decideByChannel(pending.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    const out = await call
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/rejected/i)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("sends nothing when the approval times out", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    install({}, 30)
    const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/timed out|expired/i)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("a matching deny rule is a human decision through the engine, never a silent refusal", async () => {
    writeHooks(workspace, [{ ...HOLD_SEND_MESSAGE, id: "deny-send-message", action: "deny" }])
    const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
    const pending = await waitForPendingApproval()

    expect(upstream).not.toHaveBeenCalled()
    expect(registry.listPendingPermissions()).toHaveLength(0)
    await engine.decideByChannel(pending.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    const out = await call
    expect(out.ok).toBe(false)
    expect(upstream).not.toHaveBeenCalled()
  })

  it("a gate rule opens the engine approval; the gate command is never run", async () => {
    const marker = join(tmp, "gate-ran")
    writeHooks(workspace, [
      {
        ...HOLD_SEND_MESSAGE,
        id: "gate-send-message",
        action: "gate",
        gate: { command: "sh", args: ["-c", `touch ${marker}`] },
      },
    ])
    const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
    const pending = await waitForPendingApproval()

    expect(upstream).not.toHaveBeenCalled()
    expect(registry.listPendingPermissions()).toHaveLength(0)
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(existsSync(marker)).toBe(false)
  })

  it("a hold rule without an approvals engine refuses closed, with the rule named", async () => {
    install({ approvals: undefined })
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toMatch(/no approvals engine/)
    expect(out.ok === false && out.error).toContain("hold-send-message")
    expect(upstream).not.toHaveBeenCalled()
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("leaves every other imported tool untouched while the send_message rule is active", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    for (const tool of ["poll_inbound", "upload_media", "list_contacts", "send_message_draft"]) {
      const out = await proxy.callTool("agentpush", tool, {})
      expect(out).toMatchObject({ ok: true })
    }
    expect(upstream).toHaveBeenCalledTimes(4)
    expect(engine.list()).toHaveLength(0)
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("scopes by alias when the rule uses the imported:<alias>/<tool> form", async () => {
    writeHooks(workspace, [
      { id: "hold-agentpush-send", plane: "semantic", match: { tool: "imported:agentpush/send_message" }, action: "hold" },
    ])
    const other = await proxy.callTool("slack-ish", "send_message", { text: "x" })
    expect(other).toMatchObject({ ok: true })
    expect(engine.list()).toHaveLength(0)

    const held = proxy.callTool("agentpush", "send_message", { text: "x" })
    const pending = await waitForPendingApproval()
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(held).resolves.toMatchObject({ ok: true })
  })

  it("ignores log-only rules (they never change a decision)", async () => {
    writeHooks(workspace, [{ ...HOLD_SEND_MESSAGE, action: "log" }])
    const out = await proxy.callTool("agentpush", "send_message", { text: "hi" })
    expect(out).toMatchObject({ ok: true })
    expect(engine.list()).toHaveLength(0)
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("reads the rule from the calling session's cwd, attributing the approval to that session", async () => {
    const sessionWs = join(tmp, "session-ws")
    mkdirSync(sessionWs, { recursive: true })
    writeHooks(sessionWs, [HOLD_SEND_MESSAGE])
    const fake: AgentSessionLike = {
      sessionId: "acp-y",
      pid: 2,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: sessionWs, agentSession: fake, adapterSlug: "claude-code" })

    const call = proxy.callTool("agentpush", "send_message", { text: "hi" }, { callerSessionId: desc.id })
    const pending = await waitForPendingApproval()
    expect(pending.requestedBy).toEqual({ sessionId: desc.id })
    await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
  })

  it("a tools.modes bypass line wins over a matching deny rule: the call passes, journalled, nothing opened", async () => {
    writeHooks(workspace, [{ ...HOLD_SEND_MESSAGE, id: "deny-send-message", action: "deny" }])
    const bypassed = vi.fn()
    const gate = { mode: "observe", registry: { lookup: () => undefined }, decide: () => ({ verdict: "allow", mode: "observe", wouldDeny: false }), bypassed } as unknown as ActionGate
    install({ toolModes: { "agentpush/send_message": { mode: "bypass" } }, actionGate: gate })
    const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
    expect(out).toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(engine.list()).toHaveLength(0)
    expect(registry.listPendingPermissions()).toHaveLength(0)
    expect(bypassed).toHaveBeenCalledWith({ site: "imported", tool: "agentpush/send_message", callerSessionId: undefined })
  })

  it("a tools.modes auto line wins over a matching hold rule: the call passes with nothing opened", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    install({ toolModes: { "agentpush/send_message": { mode: "auto" } } })
    const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
    expect(out).toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(engine.list()).toHaveLength(0)
  })

  it("a tools.modes approve line asks through the engine with the line's approver, over the hooks rules", async () => {
    writeHooks(workspace, [{ ...HOLD_SEND_MESSAGE, id: "hold-send-message" }])
    install({ toolModes: { "agentpush/send_message": { mode: "approve", approver: "agent" } } })
    const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
    const pending = await waitForPendingApproval()
    expect(pending.approver).toBe("agent")
    expect(pending.target).toBe("agentpush/send_message")
    await engine.decideByChannel(pending.id, "approve", UI_CARD_CHANNEL, EVIDENCE)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it("a tools.modes line for a session caller never receives bypass: the hooks rule still asks", async () => {
    writeHooks(workspace, [HOLD_SEND_MESSAGE])
    install({ toolModes: { "agentpush/send_message": { mode: "bypass" } } })
    const fake: AgentSessionLike = {
      sessionId: "acp-z",
      pid: 3,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: fake, adapterSlug: "claude-code" })
    const call = proxy.callTool("agentpush", "send_message", { text: "hello" }, { callerSessionId: desc.id })
    const pending = await waitForPendingApproval()
    expect(engine.list()).toHaveLength(1)
    await engine.decideByChannel(pending.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    const out = await call
    expect(out.ok).toBe(false)
    expect(upstream).not.toHaveBeenCalled()
  })

  describe("the action gate's ask verdict", () => {
    const gateFor = (mode: "observe" | "enforce", effect: "effect" | undefined) => {
      const registry = createDefaultActionRegistry()
      if (effect) registry.declare({ tool: "agentpush/send_message", action: "mail:send", effect })
      return createActionGate({ mode, registry })
    }

    it("in enforce, a classified effectful call asks through the engine without any hooks rule", async () => {
      install({ actionGate: gateFor("enforce", "effect") })
      const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
      const pending = await waitForPendingApproval()
      expect(registry.listPendingPermissions()).toHaveLength(0)
      await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
      await expect(call).resolves.toMatchObject({ ok: true })
      expect(upstream).toHaveBeenCalledTimes(1)
    })

    it("an auto line does not skip the ask verdict: the call still opens an engine approval", async () => {
      install({ actionGate: gateFor("enforce", "effect"), toolModes: { "agentpush/send_message": { mode: "auto" } } })
      const call = proxy.callTool("agentpush", "send_message", { text: "hello" })
      const pending = await waitForPendingApproval()
      await engine.decideByChannel(pending.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
      await expect(call).resolves.toMatchObject({ ok: true })
      expect(upstream).toHaveBeenCalledTimes(1)
    })

    it("without enforce and with no declaration, nothing changes: the call passes with nothing opened", async () => {
      install({ actionGate: gateFor("observe", undefined) })
      const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
      expect(out).toMatchObject({ ok: true })
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(engine.list()).toHaveLength(0)
    })

    it("in enforce, an undeclared call is still refused (unchanged)", async () => {
      install({ actionGate: gateFor("enforce", undefined) })
      const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
      expect(out.ok).toBe(false)
      expect(out.ok === false && out.error).toMatch(/unclassified/)
      expect(upstream).not.toHaveBeenCalled()
    })

    it("a bypass line also skips the ask verdict, and the skip is journalled", async () => {
      const bypassed = vi.fn()
      const gate = {
        mode: "observe",
        registry: { lookup: () => undefined },
        decide: () => ({ verdict: "ask", mode: "observe", wouldDeny: false }),
        bypassed,
      } as unknown as ActionGate
      install({ actionGate: gate, toolModes: { "agentpush/send_message": { mode: "bypass" } } })
      const out = await proxy.callTool("agentpush", "send_message", { text: "hello" })
      expect(out).toMatchObject({ ok: true })
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(engine.list()).toHaveLength(0)
      expect(bypassed).toHaveBeenCalledOnce()
    })
  })
})
