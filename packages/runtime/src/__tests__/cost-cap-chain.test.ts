/**
 * A cost cap covers the whole chain of a session: restarts and fresh
 * continuations keep it, with what was already spent. When it stops a session,
 * the parent is told, and raising the cap resumes the same conversation.
 */

import "../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { runEagerResumePass } from "../lifecycle/eager-resume.js"
import { runRestartSweepPass } from "../automation/restart-scheduler.js"
import { cronRestartOptions } from "../automation/cron-restart-options.js"
import { makeRestartForRouting } from "../index.js"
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

const POLICY = resolveContextContinuityPolicy(undefined, undefined, undefined, {
  mode: "auto",
  continueFreshAtPct: 75,
  hardStopAtPct: 90,
})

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

  it.each([
    ["asked for by the operator or the parent, grants the amount again", true, 31],
    ["any other one keeps the cap spent", undefined, undefined],
  ])("of a session stopped by its cap: %s", async (_name, renewCostCap, base) => {
    spawn("sess_a", [31], { maxCostUsd: 30 })
    await reg.sendPrompt("sess_a", "go")
    const { descriptor } = await continueAgentSessionFresh({ registry: reg, resolveAgentAdapter: resolver }, reg.get("sess_a")!, {
      baseDir: tmp,
      ...(renewCostCap ? { renewCostCap } : {}),
    })
    expect(descriptor).toMatchObject({ maxCostUsd: 30, costCarriedUsd: 31 })
    expect(descriptor.costCapBaseUsd).toBe(base)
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

  it("counts the old spend exactly when the conversation cannot be loaded and starts blank", async () => {
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 20 })
    await reg.sendPrompt("sess_a", "go")
    let refused = false
    const forgetful: AgentAdapterResolver = async () => ({
      startSession: (async (o: { resumeSessionId?: string }) => {
        if (o.resumeSessionId && !refused) {
          refused = true
          throw new Error("Resource not found")
        }
        return metered("acp_blank", [20])
      }) as never,
      commandPreview: "mock",
    })
    const { desc, resumeFallback } = await restartAgentSession(reg, forgetful, reg.get("sess_a")!, {
      forceAgentResume: true,
      overrides: { maxCostUsd: 50 },
    })
    expect(resumeFallback).toBe(true)
    expect(desc.costCarriedUsd).toBe(32)
    await reg.sendPrompt(desc.id, "one") // 32 + 20, above the old meter value of 12
    expect(reg.get(desc.id)?.endedReason).toBe("cost-cap-exceeded")
  })

  it("counts the old spend exactly when the adapter cannot resume a conversation", async () => {
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 10, resumable: false })
    await reg.sendPrompt("sess_a", "go")
    meters.push([20])
    const { desc, resumeVia, resumeFallback } = await restartAgentSession(reg, resolver, reg.get("sess_a")!)
    expect(starts.at(-1)).toEqual({})
    expect(resumeFallback).toBe(true)
    expect(resumeVia).toMatch(/^fresh/) // a label, though nothing was resumed
    expect(desc.costCarriedUsd).toBe(22)
    await reg.sendPrompt(desc.id, "one") // 22 + 20, above the old meter value of 12
    expect(reg.get(desc.id)?.endedReason).toBe("cost-cap-exceeded")
  })

  it("refuses an amount already spent, before starting anything", async () => {
    spawn("sess_a", [12], { maxCostUsd: 30, costCarriedUsd: 20 })
    await reg.sendPrompt("sess_a", "go")
    for (const maxCostUsd of [32, 0, Number.NaN, true as never, "60" as never]) {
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

/** `spent` of a $30 cap is already used; the next turn brings the total to $31.
 *  Every automatic way back must stop there. Run for both kinds of meter: one that
 *  reports the whole conversation, one that starts again from zero. */
describe.each([
  ["a cumulative meter", 31],
  ["a meter that starts again from zero", 11],
])("an automatic restart keeps the spend already made, %s", (_name, nextCost) => {
  const persistPath = () => join(tmp, "sessions.json")
  let back: SessionsRegistry | undefined
  afterEach(() => back?.shutdown())

  const row = (extra: object = {}) => ({
    id: "sess_a",
    kind: "agent-cli",
    workspaceSlug: "default",
    command: "claude (agent)",
    pid: null,
    status: "killed",
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    busy: false,
    adapterSlug: "claude-code",
    adapterSessionId: "acp_sess_a",
    cwd: tmp,
    maxCostUsd: 30,
    costUsd: 20,
    ...extra,
  })
  const boot = (rows?: object[]): SessionsRegistry => {
    if (rows) writeFileSync(persistPath(), JSON.stringify({ savedAt: new Date().toISOString(), sessions: rows }))
    back = createSessionsRegistry({ persistPath: persistPath(), resumeAgent: async () => metered("acp_sess_a", [nextCost]) })
    return back
  }
  const stopsAtTheCap = async (r: SessionsRegistry, id: string) => {
    expect(r.get(id)?.status).toBe("running")
    await r.sendPrompt(id, "go on", { source: "workflow" })
    expect(r.get(id)).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
  }

  it("daemon restart", async () => {
    const first = createSessionsRegistry({ persistPath: persistPath() })
    first.spawnAgent({
      id: "sess_a",
      workspaceSlug: "default",
      cwd: tmp,
      adapterSlug: "claude-code",
      agentSession: metered("acp_sess_a", [20]),
      maxCostUsd: 30,
    })
    await first.sendPrompt("sess_a", "go")
    first.shutdown()

    const r = boot()
    expect(r.get("sess_a")).toMatchObject({ endedReason: "daemon-restart", maxCostUsd: 30, costUsd: 20 })
    const summary = await runEagerResumePass({ registry: r, policy: "all", concurrency: 1 } as never)
    expect(summary.resumed).toBe(1)
    await stopsAtTheCap(r, "sess_a")
  })

  it("schedule", async () => {
    const r = boot([row({ status: "exited", endedReason: "idle-reaped" })])
    const cronResolver: AgentAdapterResolver = async () => ({
      startSession: (async () => metered("acp_sess_a", [nextCost])) as never,
      commandPreview: "mock",
    })
    const { desc } = await restartAgentSession(r, cronResolver, r.get("sess_a")!, cronRestartOptions(undefined, undefined))
    await stopsAtTheCap(r, desc.id)
  })

  it("follow", async () => {
    const r = boot([row({ status: "exited", endedReason: "idle-reaped" })])
    const restart = makeRestartForRouting({ sessions: r, resolveAgentAdapter: resolver }, { name: "follow", allowDeliberateEnd: false })
    await stopsAtTheCap(r, await restart("sess_a"))
  })

  it("crash", async () => {
    const r = boot([
      row({
        status: "error",
        endedReason: "crashed",
        restartPolicy: { on: ["crashed"], maxRetries: 3 },
        nextRestartAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ])
    const summary = await runRestartSweepPass({ registry: r, restartSweepIntervalMs: 1000 })
    expect(summary.resumed).toBe(1)
    await stopsAtTheCap(r, "sess_a")
  })
})

describe("after a cost-cap stop, who gets the amount again", () => {
  const stopped = async () => {
    spawn("sess_boss", [])
    spawn("sess_peer", [])
    spawn("sess_a", [31], { maxCostUsd: 30, parentSessionId: "sess_boss", allowPromptFrom: ["sess_peer"] })
    await reg.sendPrompt("sess_a", "go")
    reg.setPromptPolicy("sess_a", ["sess_peer"])
  }
  const restartAs = async (callerSessionId?: string) => {
    const server = new McpServer({ name: "t", version: "0" })
    registerSessionTools(server, { registry: reg, resolveAgentAdapter: resolver, ...(callerSessionId ? { callerSessionId } : {}) } as never)
    const client = new Client({ name: "c", version: "0" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const res = (await client.callTool({ name: "session_restart", arguments: { sessionId: "sess_a" } })) as { content: Array<{ text: string }> }
    await client.close()
    return JSON.parse(res.content[0]!.text) as { id: string; maxCostUsd?: number; costCapBaseUsd?: number }
  }

  it.each([["the operator", undefined], ["the parent", "sess_boss"]])("%s does", async (_who, caller) => {
    await stopped()
    expect(await restartAs(caller)).toMatchObject({ maxCostUsd: 30, costCapBaseUsd: 31 })
  })

  it("another session allowed to drive it does not", async () => {
    await stopped()
    const desc = await restartAs("sess_peer")
    expect(desc.maxCostUsd).toBe(30)
    expect(desc.costCapBaseUsd).toBeUndefined()
  })

  it.each([["a prompt with no source", undefined], ["a finished background task", "background-task"], ["the parent's prompt", "agent:sess_boss"]])(
    "%s does not",
    async (_name, source) => {
      const persistPath = join(tmp, "stopped.json")
      writeFileSync(
        persistPath,
        JSON.stringify({
          savedAt: new Date().toISOString(),
          sessions: [
            {
              id: "sess_a", kind: "agent-cli", workspaceSlug: "default", command: "claude", pid: null, status: "killed",
              startedAt: new Date().toISOString(), busy: false, adapterSlug: "claude-code", adapterSessionId: "acp_sess_a", cwd: tmp,
              maxCostUsd: 30, costUsd: 31, endedReason: "cost-cap-exceeded",
            },
          ],
        }),
      )
      const r = createSessionsRegistry({ persistPath, resumeAgent: async () => metered("acp_sess_a", [31.5]) })
      await r.sendPrompt("sess_a", "hello", source ? { source } : {})
      expect(r.get("sess_a")).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
      expect(r.get("sess_a")?.costCapBaseUsd).toBeUndefined()
      r.shutdown()
    },
  )
})
