/**
 * `approval_request` with `supersedes`: the new card closes the pending card it
 * replaces, with the same right check as `approval_cancel`, and only after the
 * new card exists. Every case goes through the MCP tool.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { agentIdentityOf } from "../agent-identity.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import { canonicalPayloadFor, payloadSha256 } from "../approvals/canonical.js"
import { newOperationId } from "../approvals/request-intake/operation-id.js"
import { attestedOperatorOf, namedOperatorOf, recognisedOperatorOf } from "../sessions/attested-identity.js"
import { handoverLineage } from "../orchestration/lineage-handover.js"
import { walkDeclaredSuccessors } from "../sessions/owner.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { isolationInputOf } from "../http/edge.js"
import { readIsolationSetting } from "../apps/isolated/settings.js"
import { installIsolation, runWithReach } from "../apps/isolated/reach.js"

interface IdentityRow {
  operator?: string
  proved?: boolean
  agentId?: string
  alive?: boolean
  chain?: string[]
}

let home: string
let rows: Record<string, IdentityRow>
let events: SessionEvent[]
const engines: ApprovalsEngine[] = []
const registries: SessionsRegistry[] = []
const clients: Client[] = []

const boot = (): ApprovalsEngine => {
  const bus = createSessionEventBus()
  events = []
  bus.onAny(e => events.push(e))
  const rowOf = (id: string) => rows[id]
  const identityRow = (id: string) => {
    const row = rowOf(id)
    return row === undefined ? undefined : { kind: "agent", operator: row.operator, operatorProved: row.proved }
  }
  const engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL],
    operatorOfSession: id => recognisedOperatorOf(id, identityRow(id)),
    provedOperatorOfSession: id => attestedOperatorOf(id, identityRow(id)),
    namedOperatorOfSession: id => namedOperatorOf(id, identityRow(id)),
    agentIdOfSession: id => rowOf(id)?.agentId,
    endedSuccessorChainOf: id => {
      const row = rowOf(id)
      if (!row || row.alive === true || row.chain === undefined) return undefined
      return row.chain.map(sessionId => ({ sessionId, succeededByAgentId: rowOf(sessionId)?.agentId }))
    },
  })
  engines.push(engine)
  return engine
}

const connect = async (engine: ApprovalsEngine, callerSessionId?: string): Promise<Client> => {
  const server = new McpServer({ name: "approvals-supersedes-test", version: "0.0.0" })
  registerApprovalTools(server, { engine, ...(callerSessionId ? { callerSessionId } : {}) })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "approvals-supersedes-client", version: "0.0.0" })
  await client.connect(clientTransport)
  clients.push(client)
  return client
}

const parse = (result: unknown): Record<string, unknown> => {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text) as Record<string, unknown>
}

const requestArgs = (payload: unknown, extra: Record<string, unknown> = {}, title = "New") => ({
  kind: "send",
  title,
  preview: {},
  payload,
  ...extra,
})

const openOld = (
  engine: ApprovalsEngine,
  sessionId: string,
  payload: unknown = { old: true },
  extra: Record<string, unknown> = {},
): string =>
  engine.openRequest(
    {
      kind: "send",
      title: "Old",
      preview: {},
      payload,
      intake: { operationId: newOperationId() },
      ...extra,
    },
    { sessionId },
  ).record.id

const auditLog = (): string => readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-supersedes-"))
  rows = {}
  events = []
  engines.length = 0
  registries.length = 0
  clients.length = 0
})

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
  for (const engine of engines.splice(0)) engine.dispose()
  for (const registry of registries.splice(0)) registry.shutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("approval_request with supersedes", () => {
  it("the requester's new card cancels the old one with supersedeBy, audit and event", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 1 })
    const client = await connect(engine, "sess_a")

    const res = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: 1 }, { supersedes: oldId }) }),
    )
    const newId = String(res.id)
    expect(newId).not.toBe(oldId)
    expect(res.status).toBe("pending")
    expect(res.superseded).toBe(oldId)
    expect(res.reused).toBeUndefined()

    const old = engine.get(oldId)
    expect(old).toMatchObject({
      status: "cancelled",
      supersedeBy: newId,
      cancelledBySession: "sess_a",
    })
    expect(old?.cancelledBySuccessor).toBeUndefined()
    expect(auditLog()).toContain("approval.cancelled")
    expect(auditLog()).toContain(newId)
    expect(events.find(e => e.type === "approval:cancelled")).toMatchObject({ approvalId: oldId, supersedeBy: newId })
  })

  it("the declared successor of an ended session can replace it and keeps the successor traces", async () => {
    rows.sess_old = { agentId: "agent-a", chain: ["sess_next"] }
    rows.sess_next = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_old", { old: 2 })
    const client = await connect(engine, "sess_next")

    const res = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: 2 }, { supersedes: oldId }) }),
    )
    expect(res.superseded).toBe(oldId)
    const newId = String(res.id)
    const old = engine.get(oldId)
    expect(old).toMatchObject({
      status: "cancelled",
      supersedeBy: newId,
      cancelledBySession: "sess_next",
      cancelledBySuccessor: true,
    })
    expect(auditLog()).toContain('"viaSuccessor":true')
  })

  it("a later session of the same attested operator can replace the old card", async () => {
    rows.sess_a = { operator: "operator:alpha", proved: true, agentId: "agent-a" }
    rows.sess_a2 = { operator: "operator:alpha", proved: true, agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 3 })
    const client = await connect(engine, "sess_a2")

    const res = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: 3 }, { supersedes: oldId }) }),
    )
    expect(res.superseded).toBe(oldId)
    const newId = String(res.id)
    expect(engine.get(oldId)).toMatchObject({
      status: "cancelled",
      supersedeBy: newId,
      cancelledBySession: "sess_a2",
      cancelledBySuccessor: true,
    })
  })

  it("refusals before creation leave the card count unchanged: another agent, undeclared succession, unknown card", async () => {
    rows.sess_a = { operator: "operator:alpha", proved: true, agentId: "agent-a" }
    rows.sess_b = { operator: "operator:beta", proved: true, agentId: "agent-b" }
    rows.sess_old = { agentId: "agent-a" }
    rows.sess_next = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 4 })
    const oldIdD = openOld(engine, "sess_old", { old: 5 })

    const other = await connect(engine, "sess_b")
    const beforeOther = engine.list().length
    const otherRes = parse(
      await other.callTool({ name: "approval_request", arguments: requestArgs({ new: 4 }, { supersedes: oldId }) }),
    )
    expect(otherRes.code).toBe("not_requester")
    expect(engine.list().length).toBe(beforeOther)
    expect(engine.get(oldId)?.status).toBe("pending")

    const next = await connect(engine, "sess_next")
    const beforeNext = engine.list().length
    const nextRes = parse(
      await next.callTool({ name: "approval_request", arguments: requestArgs({ new: 5 }, { supersedes: oldIdD }) }),
    )
    expect(nextRes.code).toBe("not_requester")
    expect(engine.list().length).toBe(beforeNext)
    expect(engine.get(oldIdD)?.status).toBe("pending")

    const own = await connect(engine, "sess_a")
    const beforeUnknown = engine.list().length
    const unknownRes = parse(
      await own.callTool({ name: "approval_request", arguments: requestArgs({ new: 6 }, { supersedes: "apr_ghost" }) }),
    )
    expect(unknownRes.code).toBe("approval_not_found")
    expect(engine.list().length).toBe(beforeUnknown)
  })

  it("refuses an approved, denied or expired old card with approval_not_pending and opens nothing", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const approved = openOld(engine, "sess_a", { old: "approved" })
    const denied = openOld(engine, "sess_a", { old: "denied" })
    const expired = openOld(engine, "sess_a", { old: "expired" }, { expiresAt: new Date(Date.now() - 1000).toISOString() })
    const evidence = { ipAddress: "127.0.0.1", userAgent: "test" }
    await engine.decideByChannel(approved, "approve", WEB_CLICK_CHANNEL, evidence)
    await engine.decideByChannel(denied, "deny", WEB_CLICK_CHANNEL, evidence)
    const client = await connect(engine, "sess_a")

    for (const [id, status] of [[approved, "approved"], [denied, "denied"], [expired, "expired"]] as const) {
      const before = engine.list().length
      const res = parse(
        await client.callTool({ name: "approval_request", arguments: requestArgs({ new: status }, { supersedes: id }) }),
      )
      expect(res.code, status).toBe("approval_not_pending")
      expect(engine.list().length, status).toBe(before)
      expect(engine.get(id)?.status, status).toBe(status)
    }
  })

  it("refuses an app-device card and the shared claude-desktop caller without opening anything", async () => {
    const id = "apr_device_supersedes"
    const payload = { app: true }
    mkdirSync(join(home, id))
    writeFileSync(
      join(home, id, "request.json"),
      JSON.stringify({
        id,
        kind: "app_device_grant",
        title: "Device key",
        preview: {},
        payloadHash: payloadSha256(payload),
        status: "pending",
        requestedBy: { appDevice: { appId: "@demo/keys", deviceId: "ab".repeat(32) } },
        channels: [WEB_CLICK_CHANNEL],
        requestedAt: new Date().toISOString(),
        operationId: "op_device",
      }),
      "utf8",
    )
    writeFileSync(join(home, id, "payload.json"), canonicalPayloadFor(payload), "utf8")
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const ownCard = openOld(engine, "sess_a", { old: "own" })

    const client = await connect(engine, "sess_a")
    const before = engine.list().length
    const deviceRes = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: "device" }, { supersedes: id }) }),
    )
    expect(deviceRes.code).toBe("not_requester")
    expect(engine.list().length).toBe(before)
    expect(engine.get(id)?.status).toBe("pending")

    const desktop = await connect(engine, "claude-desktop")
    const beforeDesktop = engine.list().length
    const desktopRes = parse(
      await desktop.callTool({ name: "approval_request", arguments: requestArgs({ new: "desktop" }, { supersedes: ownCard }) }),
    )
    expect(desktopRes.code).toBe("not_requester")
    expect(engine.list().length).toBe(beforeDesktop)
    expect(engine.get(ownCard)?.status).toBe("pending")
  })

  it("refuses an old card of an app this caller cannot reach with app_isolated and opens nothing", async () => {
    const APP = "@acme/rules-desk"
    const restore = installIsolation(
      isolationInputOf(
        { getApp: () => ({}), getRun: () => undefined, listApps: () => [{ appId: APP, dir: "/apps/rules" }] },
        { setting: readIsolationSetting({ isolated: [APP] }) },
      ),
    )
    try {
      rows.sess_a = { agentId: "agent-a" }
      const engine = boot()
      const old = engine.request(
        {
          kind: "send",
          title: "Old",
          preview: {},
          payload: { old: "app" },
          appId: APP,
          intake: { operationId: newOperationId() },
        } as never,
        { sessionId: "sess_a" },
      )
      const client = await connect(engine, "sess_a")
      const page = { headers: { origin: "http://evil.example" }, socket: { localPort: 4711 } } as never
      const before = engine.list().length
      const res = parse(
        await runWithReach(page, () =>
          client.callTool({ name: "approval_request", arguments: requestArgs({ new: "app" }, { supersedes: old.id }) }),
        ),
      )
      expect(res.error).toBe("app_isolated")
      expect(engine.list().length).toBe(before)
      expect(engine.get(old.id)?.status).toBe("pending")
    } finally {
      restore()
    }
  })

  it("a failed creation leaves the old card pending and unchanged", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 7 })
    const refused = openOld(engine, "sess_a", { refused: true })
    await engine.decideByChannel(refused, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
    const beforeOld = engine.get(oldId)
    const client = await connect(engine, "sess_a")
    const before = engine.list().length

    const res = parse(
      await client.callTool({
        name: "approval_request",
        arguments: requestArgs({ refused: true }, { supersedes: oldId }),
      }),
    )
    expect(res.code).toBe("refused_content")
    expect(res.id).toBeUndefined()
    expect(engine.list().length).toBe(before)
    expect(engine.get(oldId)).toEqual(beforeOld)
  })

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "a failed disk write of the new card leaves the old card pending",
    async () => {
      rows.sess_a = { agentId: "agent-a" }
      const engine = boot()
      const oldId = openOld(engine, "sess_a", { old: 8 })
      const client = await connect(engine, "sess_a")

      chmodSync(home, 0o500)
      let res: Record<string, unknown> = {}
      try {
        res = parse(
          await client.callTool({ name: "approval_request", arguments: requestArgs({ new: 8 }, { supersedes: oldId }) }),
        )
      } finally {
        chmodSync(home, 0o700)
      }
      expect(res.error).toBeDefined()
      expect(res.id).toBeUndefined()
      expect(engine.list()).toHaveLength(1)
      expect(engine.get(oldId)?.status).toBe("pending")
      expect(engine.get(oldId)?.supersedeBy).toBeUndefined()
      expect(engine.get(oldId)?.cancelledAt).toBeUndefined()
    },
  )

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "a failed write of the old card leaves it pending in memory and on disk for approval_cancel and supersedes",
    async () => {
      rows.sess_a = { agentId: "agent-a" }
      const engine = boot()
      const client = await connect(engine, "sess_a")

      const cancelId = openOld(engine, "sess_a", { cancel: 1 })
      const cancelDir = join(home, cancelId)
      chmodSync(cancelDir, 0o500)
      let cancelRes: Record<string, unknown> = {}
      try {
        cancelRes = parse(await client.callTool({ name: "approval_cancel", arguments: { id: cancelId } }))
      } finally {
        chmodSync(cancelDir, 0o700)
      }
      expect(cancelRes.error).toBeDefined()
      expect(engine.get(cancelId)?.status).toBe("pending")
      expect(JSON.parse(readFileSync(join(cancelDir, "request.json"), "utf8")).status).toBe("pending")
      expect(events.find(e => e.type === "approval:cancelled" && e.approvalId === cancelId)).toBeUndefined()

      const oldId = openOld(engine, "sess_a", { old: "write-fail" })
      const oldDir = join(home, oldId)
      chmodSync(oldDir, 0o500)
      let res: Record<string, unknown> = {}
      try {
        res = parse(
          await client.callTool({
            name: "approval_request",
            arguments: requestArgs({ new: "write-fail" }, { supersedes: oldId }),
          }),
        )
      } finally {
        chmodSync(oldDir, 0o700)
      }
      const newId = String(res.id)
      expect(newId).not.toBe(oldId)
      expect(res.superseded).toBeUndefined()
      const failed = res.supersedeFailed as { id?: string; stillOpen?: boolean }
      expect(failed.id).toBe(oldId)
      expect(failed.stillOpen).toBe(true)
      expect(engine.get(oldId)?.status).toBe("pending")
      expect(engine.get(newId)?.status).toBe("pending")
      expect(JSON.parse(readFileSync(join(oldDir, "request.json"), "utf8")).status).toBe("pending")
      expect(events.find(e => e.type === "approval:cancelled" && e.approvalId === oldId)).toBeUndefined()
    },
  )

  it("a cancellation failure after creation returns the new card and both ids with how to close the old one", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 9 })
    const client = await connect(engine, "sess_a")
    vi.spyOn(engine, "cancel").mockRejectedValue(new Error("cancel unavailable"))

    const res = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: 9 }, { supersedes: oldId }) }),
    )
    const newId = String(res.id)
    expect(newId).not.toBe(oldId)
    expect(res.status).toBe("pending")
    expect(res.superseded).toBeUndefined()
    const failed = res.supersedeFailed as { id?: string; stillOpen?: boolean; message?: string }
    expect(failed.id).toBe(oldId)
    expect(failed.stillOpen).toBe(true)
    expect(String(failed.message)).toContain(oldId)
    expect(String(failed.message)).toContain(newId)
    expect(String(failed.message)).toContain("approval_cancel")
    expect(engine.get(oldId)?.status).toBe("pending")
    expect(engine.get(newId)?.status).toBe("pending")
  })

  it("reusing the same old card does not cancel it, and reusing another card makes that card the replacement", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const client = await connect(engine, "sess_a")

    const first = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ same: 1 }, {}, "Same") }),
    )
    const sameId = String(first.id)
    const same = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ same: 1 }, { supersedes: sameId }, "Same") }),
    )
    expect(same.id).toBe(sameId)
    expect(same.reused).toBe(true)
    expect(same.superseded).toBeUndefined()
    expect(same.supersedeSkipped).toBe("same_request")
    expect(engine.get(sameId)?.status).toBe("pending")
    expect(engine.get(sameId)?.supersedeBy).toBeUndefined()

    const oldId = openOld(engine, "sess_a", { old: "keep" })
    const other = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ same: 1 }, {}, "Same") }),
    )
    expect(other.id).toBe(sameId)
    expect(other.reused).toBe(true)
    const replaced = parse(
      await client.callTool({
        name: "approval_request",
        arguments: requestArgs({ same: 1 }, { supersedes: oldId }, "Same"),
      }),
    )
    expect(replaced.id).toBe(sameId)
    expect(replaced.reused).toBe(true)
    expect(replaced.superseded).toBe(oldId)
    expect(engine.get(sameId)?.status).toBe("pending")
    expect(engine.get(oldId)).toMatchObject({ status: "cancelled", supersedeBy: sameId })
  })

  it("refuses supersedes with exception or reopens and opens nothing", async () => {
    rows.sess_a = { agentId: "agent-a" }
    const engine = boot()
    const oldId = openOld(engine, "sess_a", { old: 10 })
    const client = await connect(engine, "sess_a")
    const before = engine.list().length

    const withException = parse(
      await client.callTool({
        name: "approval_request",
        arguments: requestArgs({ new: 10 }, { supersedes: oldId, exception: { refusal: "ref_1" } }),
      }),
    )
    expect(withException.code).toBe("field_not_allowed")
    expect(engine.list().length).toBe(before)

    const withReopens = parse(
      await client.callTool({
        name: "approval_request",
        arguments: requestArgs({ new: 11 }, { supersedes: oldId, reopens: oldId, reopenReason: "new reason" }),
      }),
    )
    expect(withReopens.code).toBe("field_not_allowed")
    expect(engine.list().length).toBe(before)
    expect(engine.get(oldId)?.status).toBe("pending")
  })
})

describe("supersedes with the real sessions registry", () => {
  const fakeAgent = (): AgentSessionLike => ({
    sessionId: `acp-${Math.random().toString(36).slice(2)}`,
    async *send() {},
    async cancel() {},
    async close() {},
  })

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

  it("refuses when a middle link's frozen identity is another agent and opens no new card", async () => {
    const registry = createSessionsRegistry({ persist: false })
    registries.push(registry)
    const d = spawn(registry, "agent-a")
    const middle = spawn(registry, "agent-b")
    const c = spawn(registry, "agent-a")
    const engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      agentIdOfSession: id => agentIdentityOf(registry.get(id)),
      endedSuccessorChainOf: predecessor => {
        const row = registry.get(predecessor)
        if (!row || row.status === "running" || row.status === "starting") return undefined
        const walk = walkDeclaredSuccessors(predecessor, id => registry.get(id)?.succeededBy)
        return walk.cycle
          ? undefined
          : walk.chain.map(sessionId => ({ sessionId, succeededByAgentId: registry.get(sessionId)?.succeededByAgentId }))
      },
    })
    engines.push(engine)
    const old = engine.openRequest(
      { kind: "send", title: "Old", preview: {}, payload: { old: "real" }, intake: { operationId: newOperationId() } },
      { sessionId: d },
    ).record
    handoverLineage({ registry, from: d, to: middle, reason: "succeeds", actor: "operator" })
    registry.setOperatorLabel(d, undefined)
    registry.kill(d, undefined, "operator-stopped")
    handoverLineage({ registry, from: middle, to: c, reason: "succeeds", actor: "operator" })
    registry.setOperatorLabel(middle, undefined)
    registry.kill(middle, undefined, "operator-stopped")
    expect(registry.get(middle)?.succeededByAgentId).toBe("agent-b")
    expect(registry.get(middle)?.operatorLabel).toBeUndefined()

    const client = await connect(engine, c)
    const before = engine.list().length
    const res = parse(
      await client.callTool({ name: "approval_request", arguments: requestArgs({ new: "real" }, { supersedes: old.id }) }),
    )
    expect(res.code).toBe("not_requester")
    expect(engine.list().length).toBe(before)
    expect(engine.get(old.id)?.status).toBe("pending")
    expect(engine.get(old.id)?.supersedeBy).toBeUndefined()
  })
})
