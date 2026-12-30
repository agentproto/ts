/**
 * A cost cap covers the whole chain of a session: restarts and fresh
 * continuations keep it, with what was already spent. When it stops a session,
 * the parent is told, and raising the cap resumes the same conversation.
 */

import "../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { wireSupervisorNotify } from "../orchestration/supervisor-notify.js"
import { continueAgentSessionFresh, resetContinueFreshMemoForTests } from "../lifecycle/continue-fresh.js"
import { resolveContextContinuityPolicy } from "../lifecycle/context-continuity.js"
import { restartAgentSession, RestartOverrideError } from "../lifecycle/restart-core.js"
import { registerSessionTools } from "../session-tools.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

/** Reports the next cost of `costs` at each turn, like an adapter's meter. */
function metered(sessionId: string, costs: number[], used = 10): AgentSessionLike {
  return {
    sessionId,
    async *send(): AsyncIterable<AgentStreamEvent> {
      const amount = costs.shift()
      if (amount !== undefined) yield { kind: "usage_update", size: 1000, used, cost: { amount, currency: "USD" } }
      yield { kind: "text-delta", text: "ok" }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

const POLICY = resolveContextContinuityPolicy({ mode: "auto", continueFreshAtPct: 75, hardStopAtPct: 90 })

let tmp: string
let reg: SessionsRegistry
let offNotify: () => void
/** What each adapter start was given, and the meter of the session it returns. */
let starts: Array<{ resumeSessionId?: string }>
let meters: number[][]

const resolver: AgentAdapterResolver = async () => ({
  startSession: (async (o: { resumeSessionId?: string }) => {
    starts.push(o.resumeSessionId ? { resumeSessionId: o.resumeSessionId } : {})
    return metered(o.resumeSessionId ?? `acp_new_${starts.length}`, meters.shift() ?? [])
  }) as never,
  commandPreview: "mock",
  resumable: true,
})

beforeEach(() => {
  resetContinueFreshMemoForTests()
  tmp = mkdtempSync(join(tmpdir(), "cost-cap-chain-"))
  vi.stubEnv("AGENTPROTO_HOME", tmp)
  starts = []
  meters = []
  const bus = createSessionEventBus()
  reg = createSessionsRegistry({ persist: false, resolveAgentAdapter: resolver, sessionEvents: bus, transcriptDir: join(tmp, "sessions") } as never)
  offNotify = wireSupervisorNotify({ registry: reg, sessionEvents: bus })
})
afterEach(() => {
  offNotify()
  reg.shutdown()
  vi.unstubAllEnvs()
  rmSync(tmp, { recursive: true, force: true })
})

const spawn = (id: string, costs: number[], extra: object = {}, used = 10) =>
  reg.spawnAgent({
    id,
    workspaceSlug: "default",
    cwd: tmp,
    adapterSlug: "claude-code",
    agentSession: metered(`acp_${id}`, costs, used),
    contextContinuity: POLICY,
    ...extra,
  })

const cont = async (id: string) =>
  (await continueAgentSessionFresh({ registry: reg, resolveAgentAdapter: resolver }, reg.get(id)!, { baseDir: tmp })).descriptor

describe("a fresh continuation", () => {
  it("keeps the cap with the spend already made, over several hops", async () => {
    spawn("sess_a", [20], { maxCostUsd: 30 })
    await reg.sendPrompt("sess_a", "go")
    expect(reg.get("sess_a")?.status).toBe("running")

    // A new conversation: its meter starts at zero. The first cost is the checkpoint turn.
    meters.push([4])
    const b = await cont("sess_a")
    expect(reg.get(b.id)).toMatchObject({ maxCostUsd: 30, costCarriedUsd: 20 })
    await vi.waitFor(() => expect(reg.get(b.id)?.costUsd).toBe(4))
    expect(reg.get(b.id)?.status).toBe("running")

    meters.push([5, 7])
    await vi.waitFor(() => expect(reg.get(b.id)?.busy).toBeFalsy())
    const c = await cont(b.id)
    expect(reg.get(c.id)).toMatchObject({ maxCostUsd: 30, costCarriedUsd: 24 })
    await vi.waitFor(() => expect(reg.get(c.id)?.costUsd).toBe(5))
    await vi.waitFor(() => expect(reg.get(c.id)?.busy).toBeFalsy())
    expect(reg.get(c.id)?.status).toBe("running")
    await reg.sendPrompt(c.id, "more")
    expect(reg.get(c.id)).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
  })

  it("leaves an uncapped session uncapped", async () => {
    spawn("sess_a", [20])
    await reg.sendPrompt("sess_a", "go")
    const b = await cont("sess_a")
    expect(reg.get(b.id)?.maxCostUsd).toBeUndefined()
    expect(reg.get(b.id)?.costCarriedUsd).toBeUndefined()
  })
})

describe("a session over its cap and near its context limit", () => {
  it("stops, instead of being continued fresh with the money it no longer has", async () => {
    spawn("sess_a", [31], { maxCostUsd: 30 }, 800)
    await reg.sendPrompt("sess_a", "go")
    expect(reg.get("sess_a")).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
    expect(reg.get("sess_a")?.continuedTo).toBeUndefined()
    expect(starts).toEqual([])
  })

  it("is continued fresh by the daemon, cap included, while under it", async () => {
    spawn("sess_a", [20], { maxCostUsd: 30 }, 800)
    await reg.sendPrompt("sess_a", "go")
    await vi.waitFor(() => expect(reg.get("sess_a")?.continuedTo).toBeDefined())
    expect(reg.get(reg.get("sess_a")!.continuedTo!)).toMatchObject({ maxCostUsd: 30, costCarriedUsd: 20 })
  })
})

describe("the message to the parent", () => {
  it("gives the total of the chain and how to raise the cap, without an opt-in", async () => {
    const sent = vi.spyOn(reg, "sendMessage")
    spawn("sess_boss", [])
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 20, parentSessionId: "sess_boss", label: "worker" })
    await reg.sendPrompt("sess_a", "go")
    expect(sent).toHaveBeenCalledTimes(1)
    const msg = sent.mock.calls[0]![0]
    expect(msg.to).toBe("sess_boss")
    expect(msg.kind).toBe("blocker")
    expect(msg.text).toContain("worker (session sess_a) was stopped at its cost cap")
    expect(msg.text).toContain("spent $32.00 in total, earlier sessions of the chain included, over its cap of $30.00")
    expect(msg.text).toContain('session_restart with { sessionId: "sess_a", maxCostUsd:')
    expect(msg.text).toContain("above $32.00")
  })
})

describe("raising the cap", () => {
  it("resumes the same conversation and holds the new ceiling for the total", async () => {
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 20 })
    await reg.sendPrompt("sess_a", "go")
    expect(reg.get("sess_a")?.endedReason).toBe("cost-cap-exceeded")

    meters.push([20, 31])
    const { desc, resumeFallback } = await restartAgentSession(reg, resolver, reg.get("sess_a")!, {
      forceAgentResume: true,
      overrides: { maxCostUsd: 50 },
    })
    expect(starts).toEqual([{ resumeSessionId: "acp_sess_a" }])
    expect(resumeFallback).toBeFalsy()
    expect(desc).toMatchObject({ maxCostUsd: 50, costCarriedUsd: 20, resumedFrom: "sess_a" })
    expect(desc.costCapBaseUsd).toBeUndefined()
    await reg.sendPrompt(desc.id, "one") // total 40
    expect(reg.get(desc.id)?.status).toBe("running")
    await reg.sendPrompt(desc.id, "two") // total 51
    expect(reg.get(desc.id)?.endedReason).toBe("cost-cap-exceeded")
  })

  it("refuses an amount already spent, before starting anything", async () => {
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 20 })
    await reg.sendPrompt("sess_a", "go")
    for (const maxCostUsd of [32, 0, Number.NaN]) {
      await expect(
        restartAgentSession(reg, resolver, reg.get("sess_a")!, { forceAgentResume: true, overrides: { maxCostUsd } }),
      ).rejects.toBeInstanceOf(RestartOverrideError)
    }
    expect(starts).toEqual([])
  })

  it("works through the session_restart tool named in the message", async () => {
    spawn("sess_a", [31], { maxCostUsd: 30 })
    await reg.sendPrompt("sess_a", "go")
    const server = new McpServer({ name: "t", version: "0" })
    registerSessionTools(server, { registry: reg, resolveAgentAdapter: resolver } as never)
    const client = new Client({ name: "c", version: "0" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const res = (await client.callTool({ name: "session_restart", arguments: { sessionId: "sess_a", maxCostUsd: 60 } })) as {
      isError?: boolean
      content: Array<{ text: string }>
    }
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ resumedFrom: "sess_a", maxCostUsd: 60 })
    expect(starts).toEqual([{ resumeSessionId: "acp_sess_a" }])
    await client.close()
  })
})
