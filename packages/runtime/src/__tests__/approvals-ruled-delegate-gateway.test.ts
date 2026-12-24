/**
 * A delegate answering a prompt a rule reserved, through the REAL scoped orchestrator gateway: the delegation is read
 * from `approvals.grants` there, so a delegate with a valid grant can approve, one without cannot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const config = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock("../config/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../config/config.js")>()
  return { ...actual, loadConfig: vi.fn(async () => config.value) }
})

import { createOrchestratorMcpServerFactory, createScopeTokenRegistry } from "../orchestration/orchestrator-gateway.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import { forgetRuledPermission, markRuledPermission } from "../approvals/call-gate/ruled-permissions.js"

const fake = (): AgentSessionLike => ({ sessionId: "acp", async *send() { return }, async cancel() {}, async close() {} })
const grant = () => ({ principal: "operator://lead", actions: [{ action: "approval:decide", scope: "harness:claude/*" }], ttl_seconds: 3600, granted_at: new Date().toISOString() })

let registry: SessionsRegistry
let respond: ReturnType<typeof vi.fn>

const OFFERED = [
  { optionId: "opt-once", name: "Allow once", kind: "allow_once" },
  { optionId: "opt-always", name: "Allow always", kind: "allow_always" },
  { optionId: "opt-plain", name: "Proceed" },
  { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
]

async function answer(decision: "approve" | "deny" | undefined, extra: Record<string, unknown> = {}, options?: unknown[], childRow: { operator: string; operatorProved: boolean } = { operator: "operator:worker", operatorProved: true }): Promise<Record<string, unknown>> {
  const sessionEvents = createSessionEventBus()
  const eventRing = createEventRing()
  const parent = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: fake(), adapterSlug: "mock", depth: 0, operator: "operator:lead", operatorProved: true })
  const child = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: fake(), adapterSlug: "mock", parentSessionId: parent.id, depth: 1, ...childRow })
  vi.spyOn(registry, "listPendingPermissions").mockReturnValue([{ id: "tc1", sessionId: child.id, ...(options ? { options } : {}) }] as never)
  respond = vi.spyOn(registry, "respondPermission").mockResolvedValue({ ok: true, permission: { id: "tc1", sessionId: child.id }, decision: decision ?? "approve" } as never) as never
  const factory = createOrchestratorMcpServerFactory({ workspace: process.cwd(), registry, sessionEvents, eventRing, approvals: {} as never })
  const scopes = createScopeTokenRegistry()
  const scope = scopes.mint()
  scopes.bindOwner(scope.token, parent.id)
  const server = await factory(scope)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: "t", version: "1" })
  await client.connect(a)
  const out = await client.callTool({ name: "permissions_respond", arguments: { id: "tc1", ...(decision ? { decision } : {}), ...extra } })
  await client.close()
  return JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

beforeEach(() => {
  registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
  markRuledPermission("tc1", { state: "ruled", responders: [{ who: "delegate" }] as never, target: "harness:claude/Bash", rule: "defaults:harness:claude/Bash" })
})
afterEach(() => {
  forgetRuledPermission("tc1")
  vi.restoreAllMocks()
})

describe("through the scoped gateway", () => {
  it("a delegate holding a valid grant approves the prompt a rule named it for", async () => {
    config.value = { approvals: { grants: [grant()] } }
    expect(await answer("approve")).toMatchObject({ ok: true })
  })

  it("without a grant it cannot, and a no is still allowed", async () => {
    config.value = {}
    expect(await answer("approve")).toMatchObject({ error: "not_a_responder" })
    expect(respond).not.toHaveBeenCalled()
    expect(await answer("deny")).toMatchObject({ ok: true })
  })

  it("a daemon-served tool prompt a rule reserved for the owner cannot be approved by a delegate, grant or not", async () => {
    config.value = { approvals: { grants: [grant()] } }
    markRuledPermission("tc1", { state: "ruled", responders: [{ who: "owner" }] as never, target: "harness:claude/mcp__agentproto__config_get", rule: "defaults:harness:claude/mcp__agentproto__config_get" })
    expect(await answer("approve")).toMatchObject({ error: "not_a_responder" })
    expect(respond).not.toHaveBeenCalled()
  })
})

describe("a delegate never answers for a session that carries its own identity, proved or not", () => {
  it("a session launched without proof under the delegate's operator cannot be approved by that delegate", async () => {
    config.value = { approvals: { grants: [grant()] } }
    expect(await answer("approve", {}, undefined, { operator: "operator:lead", operatorProved: false })).toMatchObject({ error: "not_a_responder" })
    expect(respond).not.toHaveBeenCalled()
  })

  it("the same holds for a session whose operator is proved", async () => {
    config.value = { approvals: { grants: [grant()] } }
    expect(await answer("approve", {}, undefined, { operator: "operator:lead", operatorProved: true })).toMatchObject({ error: "not_a_responder" })
  })
})

describe("what the answer really does is read from the option that is sent", () => {
  const ownerRule = () => markRuledPermission("tc1", { state: "ruled", responders: [{ who: "owner" }] as never, target: "harness:claude/Bash", rule: "defaults:harness:claude/Bash" })

  it("`decision: deny` with an option that allows is refused as a contradiction, for any caller; an option with no kind counts as an agreement and is checked", async () => {
    config.value = { approvals: { grants: [grant()] } }
    ownerRule()
    expect(await answer("deny", { optionId: "opt-once" }, OFFERED)).toMatchObject({ error: "invalid_input" })
    expect(await answer("approve", { optionId: "opt-reject" }, OFFERED)).toMatchObject({ error: "invalid_input" })
    // No explicit kind: not a contradiction, but it grants, so a delegate the rule did not name is stopped.
    expect(await answer("deny", { optionId: "opt-plain" }, OFFERED)).toMatchObject({ error: "not_a_responder" })
    expect(await answer(undefined, { optionId: "opt-once" }, OFFERED)).toMatchObject({ error: "not_a_responder" })
    expect(respond).not.toHaveBeenCalled()
  })

  it("a real refusal is still allowed to a delegate, by `decision` or by option", async () => {
    config.value = {}
    ownerRule()
    expect(await answer("deny", {}, OFFERED)).toMatchObject({ ok: true })
    expect(await answer("deny", { optionId: "opt-reject" }, OFFERED)).toMatchObject({ ok: true })
  })

  it("a delegate the rule named grants once, never `always`, by scope, by option, or when only that is offered", async () => {
    config.value = { approvals: { grants: [grant()] } }
    // A granted answer forgets the mark, so it is set again before each try.
    const named = () => markRuledPermission("tc1", { state: "ruled", responders: [{ who: "delegate" }] as never, target: "harness:claude/Bash", rule: "defaults:harness:claude/Bash" })
    named()
    expect(await answer("approve", { scope: "always" }, OFFERED)).toMatchObject({ error: "once_only" })
    expect(await answer(undefined, { optionId: "opt-always" }, OFFERED)).toMatchObject({ error: "once_only" })
    expect(await answer("approve", {}, [OFFERED[1], OFFERED[3]])).toMatchObject({ error: "once_only" })
    expect(respond).not.toHaveBeenCalled()
    expect(await answer("approve", {}, OFFERED)).toMatchObject({ ok: true })
    named()
  })

  it("a prompt no rule marked is answered as before, always included", async () => {
    config.value = { approvals: { grants: [grant()] } }
    forgetRuledPermission("tc1")
    expect(await answer("approve", { scope: "always" }, OFFERED)).toMatchObject({ ok: true })
  })
})
