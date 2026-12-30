/**
 * A declared successor of an ended session may withdraw that session's pending
 * approval when both carry the same agent identity. These tests use the real
 * sessions registry, real succession records and the gateway wiring.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { agentIdentityOf } from "../agent-identity.js"
import { createApprovalsEngine, type ApprovalsEngine, type ApprovalsEngineOptions } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { ApprovalNotPendingError } from "../approvals/types.js"
import type { GatewayHandle } from "../index.js"
import { handoverLineage } from "../orchestration/lineage-handover.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { walkDeclaredSuccessors } from "../sessions/owner.js"
import { attestedOperatorOf, namedOperatorOf, recognisedOperatorOf } from "../sessions/attested-identity.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

const TARGET = "app:crm/send"
const AGENT_A = "agent-a"
const AGENT_B = "agent-b"

const fakeAgent = (): AgentSessionLike => ({
  sessionId: `acp-${Math.random().toString(36).slice(2)}`,
  async *send() {},
  async cancel() {},
  async close() {},
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })

describe("approval_cancel: a declared successor of an ended session withdraws its request", () => {
  let home: string
  const engines: ApprovalsEngine[] = []
  const registries: SessionsRegistry[] = []

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approval-cancel-ended-successor-"))
    resetApprovalsRegistryForTests()
  })

  afterEach(() => {
    for (const engine of engines.splice(0)) engine.dispose()
    for (const registry of registries.splice(0)) registry.shutdown()
    resetApprovalsRegistryForTests()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const newRegistry = (): SessionsRegistry => {
    const registry = createSessionsRegistry({ persist: false })
    registries.push(registry)
    return registry
  }

  const spawn = (registry: SessionsRegistry, operatorLabel?: string): string => {
    const desc = registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: fakeAgent(),
      adapterSlug: "mock",
      label: operatorLabel ?? "session",
    })
    if (operatorLabel) registry.setOperatorLabel(desc.id, operatorLabel)
    return desc.id
  }

  const newEngine = (
    registry: SessionsRegistry,
    extra: Partial<ApprovalsEngineOptions> = {},
    wireSuccessorChain = true,
  ): ApprovalsEngine => {
    const engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      agentIdOfSession: id => agentIdentityOf(registry.get(id)),
      operatorOfSession: id => recognisedOperatorOf(id, registry.get(id)),
      provedOperatorOfSession: id => attestedOperatorOf(id, registry.get(id)),
      namedOperatorOfSession: id => namedOperatorOf(id, registry.get(id)),
      ...(wireSuccessorChain
        ? {
            endedSuccessorChainOf: (predecessor: string) => {
              const row = registry.get(predecessor)
              if (!row || row.status === "running" || row.status === "starting") return undefined
              const walk = walkDeclaredSuccessors(predecessor, id => registry.get(id)?.succeededBy)
              return walk.cycle
                ? undefined
                : walk.chain.map(id => ({ sessionId: id, succeededByAgentId: registry.get(id)?.succeededByAgentId }))
            },
          }
        : {}),
      ...extra,
    })
    engines.push(engine)
    return engine
  }

  const openCard = (engine: ApprovalsEngine, sessionId: string, withOperationId = true): string =>
    withOperationId
      ? engine.openRequest(
          { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: Math.random() }, intake: { operationId: "op_cancel_successor" } },
          { sessionId },
        ).record.id
      : engine.request({ kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: Math.random() } }, { sessionId }).id

  const handOver = (registry: SessionsRegistry, from: string, to: string): void => {
    registry.setLineageSuccessor(from, to)
    registry.kill(from, undefined, "operator-stopped")
  }

  /** The real handover path followed by the label clear the daemon does after it. */
  const relayByRealPath = (registry: SessionsRegistry, from: string, to: string): void => {
    handoverLineage({ registry, from, to, reason: "succeeds", actor: "operator" })
    registry.setOperatorLabel(from, undefined)
    registry.kill(from, undefined, "operator-stopped")
  }

  const auditLog = (): string => readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")

  const expectRefused = async (engine: ApprovalsEngine, id: string, sessionId: string): Promise<void> => {
    await expect(engine.cancel(id, { sessionId }), sessionId).rejects.toMatchObject({ code: "not_requester" })
    expect(engine.get(id)?.status).toBe("pending")
  }

  it("the direct declared successor of an ended session, same agent and no operator, withdraws it with traces", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    expect(engine.get(card)?.requestedBy).toEqual({ sessionId: d, agentId: AGENT_A })
    handOver(registry, d, c)

    const cancelled = await engine.cancel(card, { sessionId: c })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelledBySession).toBe(c)
    expect(cancelled.cancelledBySuccessor).toBe(true)
    const log = auditLog()
    expect(log).toContain("approval.cancelled")
    expect(log).toContain('"viaSuccessor":true')
    expect(log).toContain(c)
  })

  it("a successor two handovers later also withdraws it", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, middle)
    handOver(registry, middle, c)

    const cancelled = await engine.cancel(card, { sessionId: c })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelledBySession).toBe(c)
    expect(cancelled.cancelledBySuccessor).toBe(true)
  })

  it("accepts the direct successor when the predecessor label was cleared at handover", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    registry.setOperatorLabel(d, undefined)
    expect(agentIdentityOf(registry.get(d))).toBeUndefined()
    handOver(registry, d, c)

    const cancelled = await engine.cancel(card, { sessionId: c })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelledBySuccessor).toBe(true)
  })

  it("three handovers through the real path that clears each old label still let the last successor cancel", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const x = spawn(registry, AGENT_A)
    const y = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    relayByRealPath(registry, d, x)
    relayByRealPath(registry, x, y)
    relayByRealPath(registry, y, c)
    expect(registry.get(x)?.operatorLabel).toBeUndefined()
    expect(registry.get(y)?.operatorLabel).toBeUndefined()

    const cancelled = await engine.cancel(card, { sessionId: c })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelledBySession).toBe(c)
    expect(cancelled.cancelledBySuccessor).toBe(true)
  })

  it("refuses a middle link whose frozen identity is right but whose current label changed to another agent", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    relayByRealPath(registry, d, middle)
    relayByRealPath(registry, middle, c)
    registry.setOperatorLabel(middle, AGENT_B)
    expect(registry.get(middle)?.succeededByAgentId).toBe(AGENT_A)
    expect(agentIdentityOf(registry.get(middle))).toBe(AGENT_B)

    await expectRefused(engine, card, c)
  })

  it("refuses a middle link whose frozen identity is another agent and whose label was cleared", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry, AGENT_B)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    relayByRealPath(registry, d, middle)
    relayByRealPath(registry, middle, c)
    expect(registry.get(middle)?.succeededByAgentId).toBe(AGENT_B)
    expect(registry.get(middle)?.operatorLabel).toBeUndefined()

    await expectRefused(engine, card, c)
  })

  it("refuses an older middle link without a frozen identity and with its label cleared", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    relayByRealPath(registry, d, middle)
    relayByRealPath(registry, middle, c)
    delete (registry.get(middle) as { succeededByAgentId?: string }).succeededByAgentId
    expect(registry.get(middle)?.operatorLabel).toBeUndefined()

    await expectRefused(engine, card, c)
  })

  it("persists the frozen agent identity across a registry reload from disk", () => {
    const persistPath = join(home, "sessions.json")
    const first = createSessionsRegistry({ persistPath })
    registries.push(first)
    const d = spawn(first, AGENT_A)
    const x = spawn(first, AGENT_A)
    handoverLineage({ registry: first, from: d, to: x, reason: "succeeds", actor: "operator" })
    first.setOperatorLabel(d, undefined)
    expect(first.get(d)?.succeededByAgentId).toBe(AGENT_A)
    first.shutdown()

    const second = createSessionsRegistry({ persistPath })
    registries.push(second)
    expect(second.get(d)?.succeededBy).toBe(x)
    expect(second.get(d)?.succeededByAgentId).toBe(AGENT_A)
    expect(second.get(d)?.operatorLabel).toBeUndefined()
  })

  it("refuses the same agent identity with no declared succession", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    registry.kill(d, undefined, "operator-stopped")

    await expectRefused(engine, card, c)
  })

  it("refuses a declared succession to another agent identity", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_B)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses a caller without an agent identity", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses while the predecessor is still alive", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    registry.setLineageSuccessor(d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses a card with no operationId", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d, false)
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses an intermediate link with another agent identity even when the caller has the right one", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry, AGENT_B)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, middle)
    handOver(registry, middle, c)

    await expectRefused(engine, card, c)
  })

  it("refuses an intermediate link without an agent identity", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const middle = spawn(registry)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, middle)
    handOver(registry, middle, c)

    await expectRefused(engine, card, c)
  })

  it("refuses a cycle in the chain even when the caller sits in it", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const x = spawn(registry, AGENT_A)
    const y = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, x)
    registry.setLineageSuccessor(x, y)
    registry.setLineageSuccessor(y, x)

    await expectRefused(engine, card, y)
  })

  it("refuses a card that names an operator, even when the successor has the same agent identity", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    registry.setOperator(d, "operator:alpha", undefined, true)
    registry.setOperator(c, "operator:beta", undefined, true)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    expect(engine.get(card)?.originOperator).toBe("operator:alpha")
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses a card of a proved operator whose successor is not proved, even with the same agent identity", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    registry.setOperator(d, "operator:alpha", undefined, true)
    registry.setOperator(c, "operator:alpha", undefined, false)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    expect(engine.get(card)?.originOperator).toBe("operator:alpha")
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses a card that names an operator without proof", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    registry.setOperator(d, "operator:alpha", undefined, false)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    expect(engine.get(card)?.originOperator).toBeUndefined()
    expect(engine.get(card)?.declaredOperator).toBe("operator:alpha")
    handOver(registry, d, c)

    await expectRefused(engine, card, c)
  })

  it("refuses the shared Desktop name", async () => {
    const registry = newRegistry()
    registry.touchExternal({ id: "claude-desktop", host: "claude-desktop" })
    const d = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    registry.setLineageSuccessor(d, "claude-desktop")
    registry.kill(d, undefined, "operator-stopped")

    await expectRefused(engine, card, "claude-desktop")
  })

  it("refuses an app key, the operator and an unwired engine", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, c)

    await expect(engine.cancel(card, { appDevice: { appId: "@demo/keys", deviceId: "ab".repeat(32) } })).rejects.toMatchObject({ code: "not_requester" })
    await expect(engine.cancel(card, { operator: true })).rejects.toMatchObject({ code: "not_requester" })
    const unwired = newEngine(registry, {}, false)
    await expectRefused(unwired, card, c)
  })

  it("refuses a decided card with approval_not_pending and leaves it unchanged", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const approvedCard = openCard(engine, d)
    const deniedCard = openCard(engine, d)
    handOver(registry, d, c)
    const evidence = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
    await engine.decideByChannel(approvedCard, "approve", WEB_CLICK_CHANNEL, evidence)
    await engine.decideByChannel(deniedCard, "deny", WEB_CLICK_CHANNEL, evidence)

    for (const [id, status] of [[approvedCard, "approved"], [deniedCard, "denied"]] as const) {
      await expect(engine.cancel(id, { sessionId: c })).rejects.toMatchObject({ code: "approval_not_pending" })
      expect(engine.get(id)?.status).toBe(status)
    }
  })

  it("the cancelling successor can neither decide nor consume the card", async () => {
    const registry = newRegistry()
    const d = spawn(registry, AGENT_A)
    const c = spawn(registry, AGENT_A)
    const engine = newEngine(registry)
    const card = openCard(engine, d)
    handOver(registry, d, c)
    const payload = engine.getPayload(card)
    expect(() => engine.consume(card, { sessionId: c }, payload)).toThrowError(
      expect.objectContaining({ code: "not_requester" }),
    )

    await engine.cancel(card, { sessionId: c })
    await expect(
      engine.decideByChannel(card, "approve", WEB_CLICK_CHANNEL, { ipAddress: "x", userAgent: "x" }),
    ).rejects.toBeInstanceOf(ApprovalNotPendingError)
    expect(() => engine.consume(card, { sessionId: c }, payload)).toThrowError(
      expect.objectContaining({ code: "not_requester" }),
    )
  })
})

describe("the daemon wiring accepts a declared successor of an ended session", { timeout: 60_000 }, () => {
  let home: string
  let gateway: GatewayHandle | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agentproto-cancel-successor-"))
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  })

  afterEach(async () => {
    try {
      await gateway?.stop()
    } finally {
      gateway = undefined
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  it("the gateway approvals engine cancels through the real sessions registry", async () => {
    const { createGateway } = await import("../index.js")
    const gw = await createGateway({ workspace: home, port: await freePort(), specs: [], boot: false, persist: false })
    gateway = gw
    const spawnGateway = (operatorLabel: string): string => {
      const desc = gw.sessions.spawnAgent({
        workspaceSlug: "default",
        cwd: home,
        agentSession: fakeAgent(),
        adapterSlug: "mock",
        label: operatorLabel,
      })
      gw.sessions.setOperatorLabel(desc.id, operatorLabel)
      return desc.id
    }
    const d = spawnGateway(AGENT_A)
    const c = spawnGateway(AGENT_A)
    const record = gw.approvals.openRequest(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: 1 }, intake: { operationId: "op_gateway" } },
      { sessionId: d },
    ).record
    gw.sessions.setLineageSuccessor(d, c)
    gw.sessions.kill(d, undefined, "operator-stopped")

    const cancelled = await gw.approvals.cancel(record.id, { sessionId: c })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelledBySession).toBe(c)
    expect(cancelled.cancelledBySuccessor).toBe(true)
  })
})
