/**
 * A session stopped by a limit (cost cap, full context) or replaced through
 * `agent_start.succeeds` is not reopened by an automated path: a follow digest
 * goes to the successor, else to the live parent, else to the parking journal.
 * An explicit restart still works and gets the cost cap again, counted from the
 * restart.
 */

import "../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createSessionsRegistry,
  type AgentSessionLike,
  type AgentSessionResumer,
  type AgentStreamEvent,
  type SessionsRegistry,
} from "../sessions/sessions.js"
import { chainCostUsd, costCapBreach, costCapOnResume } from "../sessions/cost-cap.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { sentinelSessionInfo } from "../automation/session-retirement.js"
import { cronRestartOptions } from "../automation/cron-restart-options.js"
import { handoverLineage } from "../orchestration/lineage-handover.js"
import { wireSessionFollow, type SessionFollowHandle } from "../orchestration/session-follow.js"
import { createSessionFollowStore } from "../orchestration/session-follow-store.js"
import { restartAgentSession, restartPreferInPlace } from "../lifecycle/restart-core.js"
import { makeRestartForRouting } from "../index.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const NOW = "2026-10-05T00:00:00Z"

/** An agent whose meter reports the next cost of `costs` at each turn. */
function meteredSession(costs: number[]): AgentSessionLike {
  return {
    sessionId: "acp-metered",
    async *send(): AsyncIterable<AgentStreamEvent> {
      const amount = costs.shift()
      if (amount !== undefined) yield { kind: "usage_update", size: 1000, used: 10, cost: { amount, currency: "USD" } }
      yield { kind: "text-delta", text: "ok" }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

const resolverOf = (costs: number[]): AgentAdapterResolver => async () => ({
  startSession: vi.fn(async () => meteredSession(costs)) as never,
  commandPreview: "mock",
})

let tmp: string
let bus: SessionEventBus
let reg: SessionsRegistry | undefined
let handle: SessionFollowHandle | undefined

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "limit-stopped-"))
  bus = createSessionEventBus()
})
afterEach(() => {
  handle?.dispose()
  handle = undefined
  reg?.shutdown()
  reg = undefined
  rmSync(tmp, { recursive: true, force: true })
})

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "agent-cli",
  workspaceSlug: "default",
  command: "claude (agent)",
  pid: null,
  status: "killed",
  startedAt: NOW,
  endedAt: NOW,
  busy: false,
  adapterSlug: "claude-code",
  adapterSessionId: `acp-${id}`,
  cwd: "/tmp",
  ...extra,
})

function boot(rows: Array<ReturnType<typeof row>>, resumeAgent?: AgentSessionResumer): SessionsRegistry {
  const persistPath = join(tmp, "sessions.json")
  writeFileSync(persistPath, JSON.stringify({ savedAt: NOW, sessions: rows }))
  reg = createSessionsRegistry({ persistPath, ...(resumeAgent ? { resumeAgent } : {}) })
  return reg
}

const spawnLive = (r: SessionsRegistry, id: string, extra: object = {}) =>
  r.spawnAgent({
    id,
    workspaceSlug: "default",
    cwd: "/tmp",
    adapterSlug: "claude-code",
    agentSession: meteredSession([]),
    ...extra,
  })

describe("a follow digest for a follower stopped by a limit", () => {
  async function deliver(r: SessionsRegistry) {
    const store = createSessionFollowStore({ persist: false })
    store.upsert({ follower: "sess_old", selector: { sessionIds: ["sess_worker"] }, batchMs: 0 })
    const restart = vi.fn(
      makeRestartForRouting({ sessions: r, resolveAgentAdapter: resolverOf([]) }, { name: "t", allowDeliberateEnd: false }),
    )
    const send = vi.spyOn(r, "sendMessage")
    const parkedPath = join(tmp, "parked.jsonl")
    handle = wireSessionFollow({
      registry: r,
      sessionEvents: bus,
      store,
      restartSession: restart,
      readLastOutput: () => undefined,
      parkedPath,
      prSentPath: join(tmp, "pr-sent.jsonl"),
      ledgerPath: join(tmp, "ledger.jsonl"),
      log: () => {},
    })
    bus.emit({ type: "session:turn-end", sessionId: "sess_worker", awaitingInput: false, ts: new Date().toISOString() } as never)
    await handle.flush()
    return {
      to: send.mock.calls.map(c => c[0].to),
      restart,
      follower: store.list()[0]!.follower,
      parked: existsSync(parkedPath) ? readFileSync(parkedPath, "utf8") : "",
    }
  }

  for (const endedReason of ["cost-cap-exceeded", "context-hard-stop"]) {
    describe(endedReason, () => {
      it("goes to the live successor declared with `succeeds`, and the follow moves there", async () => {
        const r = boot([row("sess_old", { endedReason })])
        spawnLive(r, "sess_worker")
        spawnLive(r, "sess_boss")
        spawnLive(r, "sess_new")
        handoverLineage({ registry: r, from: "sess_old", to: "sess_new", reason: "succeeds", actor: "operator" })
        const before = r.list().length
        const got = await deliver(r)
        expect(got.to).toEqual(["sess_new"])
        expect(got.follower).toBe("sess_new")
        expect(got.restart).not.toHaveBeenCalled()
        expect(r.list()).toHaveLength(before)
        expect(r.get("sess_old")?.status).toBe("killed")
      })

      it("goes to the live parent when there is no successor", async () => {
        const r = boot([row("sess_old", { endedReason, parentSessionId: "sess_boss" })])
        spawnLive(r, "sess_worker")
        spawnLive(r, "sess_boss")
        const got = await deliver(r)
        expect(got.to).toEqual(["sess_boss"])
        expect(got.restart).not.toHaveBeenCalled()
        expect(r.get("sess_old")?.status).toBe("killed")
      })

      it("is parked, never lost, when there is neither", async () => {
        const r = boot([row("sess_old", { endedReason })])
        spawnLive(r, "sess_worker")
        const got = await deliver(r)
        expect(got.to).toEqual([])
        expect(got.restart).not.toHaveBeenCalled()
        expect(got.parked).toContain('"follower":"sess_old"')
        expect(got.parked).toContain(endedReason)
      })
    })
  }

  it("an idle-reaped follower is still revived", async () => {
    const r = boot([row("sess_old", { endedReason: "idle-reaped" })], vi.fn(async () => meteredSession([])))
    spawnLive(r, "sess_worker")
    const got = await deliver(r)
    expect(got.restart).toHaveBeenCalledTimes(1)
    expect(got.to).toEqual(["sess_old"])
    expect(r.get("sess_old")?.status).toBe("running")
  })

  it("an idle-reaped follower already replaced with `succeeds` is not revived", async () => {
    const r = boot([row("sess_old", { endedReason: "idle-reaped" })], vi.fn(async () => meteredSession([])))
    spawnLive(r, "sess_worker")
    spawnLive(r, "sess_new")
    handoverLineage({ registry: r, from: "sess_old", to: "sess_new", reason: "succeeds", actor: "operator" })
    const got = await deliver(r)
    expect(got.to).toEqual(["sess_new"])
    expect(got.restart).not.toHaveBeenCalled()
  })

  it("a live follower that declared a successor keeps its own digests", async () => {
    const r = boot([])
    spawnLive(r, "sess_old")
    spawnLive(r, "sess_worker")
    spawnLive(r, "sess_new")
    handoverLineage({ registry: r, from: "sess_old", to: "sess_new", reason: "succeeds", actor: "operator" })
    const got = await deliver(r)
    expect(got.to).toEqual(["sess_old"])
    expect(got.follower).toBe("sess_old")
  })
})

describe("the shared automatic restart", () => {
  it("refuses a cost-capped row, in place and under a new id", async () => {
    const resumer = vi.fn(async () => meteredSession([]))
    const r = boot([row("sess_old", { endedReason: "cost-cap-exceeded" })], resumer)
    await expect(restartPreferInPlace(r, resolverOf([]), r.get("sess_old")!, { forceAgentResume: true })).rejects.toThrow()
    expect(resumer).not.toHaveBeenCalled()
    expect(r.list()).toHaveLength(1)
  })

  it("tells the sentinel to route around it: successor when declared, else as a retired row", () => {
    const r = boot([row("sess_old", { endedReason: "cost-cap-exceeded", parentSessionId: "sess_boss" }), row("sess_idle", { endedReason: "idle-reaped" })])
    const info = (id: string) => sentinelSessionInfo(sid => r.get(sid), id)
    expect(info("sess_old")).toMatchObject({ parentSessionId: "sess_boss", retiredAt: NOW })
    expect(info("sess_old")).not.toHaveProperty("successorId")
    expect(info("sess_idle")?.retiredAt).toBeUndefined()
    spawnLive(r, "sess_new")
    handoverLineage({ registry: r, from: "sess_old", to: "sess_new", reason: "succeeds", actor: "operator" })
    expect(info("sess_old")?.successorId).toBe("sess_new")
  })
})

describe("the cost cap across a restart", () => {
  const capped = { endedReason: "cost-cap-exceeded", maxCostUsd: 30, costUsd: 30.5 }

  it("explicit restart under a new id: same cap, counted from the restart", async () => {
    const r = boot([row("sess_old", capped)])
    // The resumed conversation reports its cumulative cost, old spend included.
    const { desc } = await restartAgentSession(r, resolverOf([31, 60.4, 60.6]), r.get("sess_old")!, { renewCostCap: true })
    expect(desc).toMatchObject({ maxCostUsd: 30, costCapBaseUsd: 30.5 })
    await r.sendPrompt(desc.id, "one")
    await r.sendPrompt(desc.id, "two")
    expect(r.get(desc.id)?.status).toBe("running")
    await r.sendPrompt(desc.id, "three")
    expect(r.get(desc.id)).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
  })

  it("explicit restart in place: same cap, counted from the restart, and the old end reason is gone", async () => {
    const r = boot([row("sess_old", capped)], async () => meteredSession([31, 61]))
    const { sameId } = await restartPreferInPlace(r, resolverOf([]), r.get("sess_old")!, {
      forceAgentResume: true,
      allowDeliberateEnd: true,
      renewCostCap: true,
    })
    expect(sameId).toBe(true)
    expect(r.get("sess_old")).toMatchObject({ status: "running", maxCostUsd: 30, costCapBaseUsd: 30.5 })
    expect(r.get("sess_old")?.endedReason).toBeUndefined()
    await r.sendPrompt("sess_old", "one")
    expect(r.get("sess_old")?.status).toBe("running")
    await r.sendPrompt("sess_old", "two")
    expect(r.get("sess_old")).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
  })

  it("an automated prompt does not renew the cap", async () => {
    const r = boot([row("sess_old", capped)], async () => meteredSession([31]))
    await r.sendPrompt("sess_old", "tick", { source: "cron" })
    expect(r.get("sess_old")).toMatchObject({ status: "killed", endedReason: "cost-cap-exceeded" })
    expect(r.get("sess_old")?.costCapBaseUsd).toBeUndefined()
  })

  it("a scheduled restart carries the spent cap instead of renewing it", async () => {
    const r = boot([row("sess_old", capped)])
    const { desc } = await restartAgentSession(r, resolverOf([31]), r.get("sess_old")!, cronRestartOptions(undefined, undefined))
    expect(desc.maxCostUsd).toBe(30)
    expect(desc.costCapBaseUsd).toBeUndefined()
    await r.sendPrompt(desc.id, "one")
    expect(r.get(desc.id)?.endedReason).toBe("cost-cap-exceeded")
  })

  it("a restart after another end keeps counting from the same point", () => {
    expect(costCapOnResume({ maxCostUsd: 30, costUsd: 12, endedReason: "crashed" }, true)).toEqual({ maxCostUsd: 30, costResumedAtUsd: 12 })
    expect(costCapOnResume({ maxCostUsd: 30, costCapBaseUsd: 30.5, costUsd: 40, endedReason: "crashed" }, true)).toEqual({
      maxCostUsd: 30,
      costCapBaseUsd: 30.5,
      costResumedAtUsd: 40,
    })
    expect(costCapOnResume({ costUsd: 12, endedReason: "crashed" }, true)).toEqual({})
  })

  it("a meter that starts again from zero keeps the old spend in the total", () => {
    const desc = { maxCostUsd: 30, costCapBaseUsd: 30.5, costResumedAtUsd: 30.5, costUsd: 2 }
    expect(costCapBreach(desc)).toBeUndefined()
    expect(chainCostUsd(desc)).toBe(32.5)
    desc.costUsd = 30.6
    expect(costCapBreach(desc)).toContain("spent $61.10 in total")
    // Same without a renewal: a crash does not hand out a second allowance.
    expect(costCapBreach({ maxCostUsd: 30, costResumedAtUsd: 20, costUsd: 11 })).toContain("spent $31.00 in total")
  })
})
