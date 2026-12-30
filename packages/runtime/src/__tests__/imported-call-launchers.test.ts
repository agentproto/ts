/**
 * An imported tool called by a step of a workflow run is judged for the sessions behind the run: one question per session, none in
 * the name of nobody, and the call goes out exactly as before (no session identity). Made-up sessions and server.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type SessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { seedImports } from "./helpers/seed-imports.js"
import { currentCallHeaders } from "../mcp/client-pool.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { importedTarget } from "../permissions/target-id.js"
import { withRunLaunchers } from "../orchestration/run-launchers-context.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const APPROVE = { id: "approve-transfer", plane: "semantic", match: { tool: "imported:payments/create_transfer" }, action: "approve" }

describe("an imported call made by a step", () => {
  let tmp: string
  let workspace: string
  let registry: SessionsRegistry
  let proxy: McpProxyRegistry
  let engine: ApprovalsEngine
  let upstream: ReturnType<typeof vi.fn>
  const seen: Array<Record<string, string> | undefined> = []
  let oldHome: string | undefined

  const session = (): string =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike,
      adapterSlug: "mock",
    }).id
  const asStep = (ids: string[], fn: () => ReturnType<McpProxyRegistry["callTool"]>) => withRunLaunchers(ids.map(sessionId => ({ sessionId, proved: false })), fn)
  const pendingCount = async (n: number): Promise<number> => {
    for (let i = 0; i < 100 && engine.list({ status: "pending" }).length < n; i++) await new Promise(r => setTimeout(r, 5))
    return engine.list({ status: "pending" }).length
  }
  const answerAll = async (): Promise<number> => {
    let answered = 0
    for (let i = 0; i < 20; i++) {
      const [first] = engine.list({ status: "pending" })
      if (!first) { await new Promise(r => setTimeout(r, 20)); if (engine.list({ status: "pending" }).length === 0) break; continue }
      await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
      answered++
      await new Promise(r => setTimeout(r, 20))
    }
    return answered
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "imported-launchers-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    workspace = join(tmp, "ws")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [APPROVE] }))
    const bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    engine = createApprovalsEngine({ homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    proxy = new McpProxyRegistry()
    seen.length = 0
    upstream = vi.fn(async () => { seen.push(currentCallHeaders?.()); return { content: [{ type: "text", text: "done" }] } })
    seedImports("payments")
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({ entry: {}, client: { callTool: upstream }, tools: [], lastError: null })) as never)
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace, timeoutMs: 5_000, approvals: engine }))
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("one session behind the run: one question, for that session, then the call goes out with no session identity", async () => {
    const s = session()
    const call = asStep([s], () => proxy.callTool("payments", "create_transfer", { to: "acct-1" }))
    expect(await pendingCount(1)).toBe(1)
    expect(engine.list({ status: "pending" })[0]?.requestedBy).toEqual({ sessionId: s })
    expect(await answerAll()).toBe(1)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([undefined])
  })

  it("two sessions behind the run: two questions", async () => {
    const call = asStep([session(), session()], () => proxy.callTool("payments", "create_transfer", { to: "acct-1" }))
    expect(await pendingCount(1)).toBe(1)
    expect(await answerAll()).toBe(2)
    await expect(call).resolves.toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it("a session behind the run that is gone is never the owner: a bypass line written for the owner does not apply, and it is asked in its own name", async () => {
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace, timeoutMs: 5_000, approvals: engine, toolModes: { [importedTarget("payments", "create_transfer")]: { mode: "bypass" } } }))
    // no session behind the call (the host): the owner's bypass applies as it always did, nothing is asked
    await expect(proxy.callTool("payments", "create_transfer", { to: "acct-1" })).resolves.toMatchObject({ ok: true })
    expect(engine.list({ status: "pending" })).toHaveLength(0)
    // a session that is gone: no bypass, one question, in the name of that session
    const call = withRunLaunchers([{ sessionId: "sess_gone", proved: false }], () => proxy.callTool("payments", "create_transfer", { to: "acct-1" }))
    expect(await pendingCount(1)).toBe(1)
    expect(engine.list({ status: "pending" })[0]?.requestedBy).toEqual({ sessionId: "sess_gone" })
    expect(await answerAll()).toBe(1)
    await expect(call).resolves.toMatchObject({ ok: true })
  })

  it("the control: with no refusal and no rule, a call gets the answer it always got", async () => {
    writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [] }))
    const plain = await proxy.callTool("payments", "list", {})
    const stepped = await asStep([session()], () => proxy.callTool("payments", "list", {}))
    expect(plain.ok).toBe(true)
    expect(stepped).toEqual(plain)
    expect(seen).toEqual([undefined, undefined])
  })
  describe("a refusal written on the exposed name of an imported tool", () => {
    const DENY = (name: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${name}` }] })
    const NAMES: Record<string, string[]> = { "payments/list": ["pay_list"], "payments/create_transfer": ["pay_transfer"] }
    const guardWith = (installed: boolean) => createImportedCallGuard({ registry, workspace, timeoutMs: 5_000, approvals: engine, exposedNames: (a, t) => (installed ? NAMES[`${a}/${t}`] ?? [] : []) })
    const refusedSession = (name: string): string =>
      registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike, adapterSlug: "mock", toolDenyGrants: [DENY(name)] as never }).id
    const direct = (g: ReturnType<typeof guardWith>, sessionId?: string) => g({ alias: "payments", toolName: "list", args: {}, ...(sessionId ? { context: { callerSessionId: sessionId } } : {}) } as never)
    // The text a session reads, word for word.
    const REFUSAL = (name: string) => `an explicit deny (policy input 0, grant 0) refuses agentproto/${name}; nothing was sent.`

    it("is read when the general imported-call tool is called directly by the session", async () => {
      const refused = refusedSession("pay_list")
      expect(await direct(guardWith(true), refused)).toEqual({ allow: false, reason: REFUSAL("pay_list") })
    })
    it("is read when a step of a run the session started calls it, and the call is not sent", async () => {
      const refused = refusedSession("pay_list")
      proxy.setCallGuard(guardWith(true))
      const res = await asStep([refused], () => proxy.callTool("payments", "list", {}))
      expect(res.ok).toBe(false)
      expect(JSON.stringify(res)).toContain(REFUSAL("pay_list"))
      expect(upstream).not.toHaveBeenCalled()
    })
    it("the installed apps are asked for the names only when the caller, or a launcher, is refused something", async () => {
      const asked: string[] = []
      const spy = createImportedCallGuard({ registry, workspace, timeoutMs: 5_000, approvals: engine, exposedNames: (a, t) => { asked.push(`${a}/${t}`); return NAMES[`${a}/${t}`] ?? [] } })
      const free = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike, adapterSlug: "mock" }).id
      // no refusal anywhere: a session, no session, a step of a run started by a session
      expect((await direct(spy, free)).allow).toBe(true)
      expect((await direct(spy)).allow).toBe(true)
      proxy.setCallGuard(spy)
      expect((await asStep([free], () => proxy.callTool("payments", "list", {}))).ok).toBe(true)
      expect(asked).toEqual([])
      // a refusal (own): asked, for the call itself and for a step
      const refused = refusedSession("pay_list")
      expect((await direct(spy, refused)).allow).toBe(false)
      expect(asked).toEqual(["payments/list"])
      expect((await asStep([refused], () => proxy.callTool("payments", "list", {}))).ok).toBe(false)
      expect(asked).toEqual(["payments/list", "payments/list"])
    })
    it("controls: a refusal for another tool, no session, and an app that is not installed change nothing", async () => {
      expect((await direct(guardWith(true), refusedSession("pay_other"))).allow).toBe(true)
      expect((await direct(guardWith(true))).allow).toBe(true)
      expect((await direct(guardWith(false), refusedSession("pay_list"))).allow).toBe(true)
      proxy.setCallGuard(guardWith(true))
      const res = await asStep([refusedSession("pay_other")], () => proxy.callTool("payments", "list", {}))
      expect(res.ok).toBe(true)
    })
  })
})
