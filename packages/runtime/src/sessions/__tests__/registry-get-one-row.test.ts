/**
 * `get(id)` reads ONE row, but it used to build the whole cross-session
 * `waitingOn` index (every session named, every agent label resolved) and
 * the busy-descendant rollup of every session to stamp it. Callers loop over
 * `get()` (the wiring-lifecycle sweep, follow relinks, the idle reaper), so a
 * pass was quadratic: a 6.6 s synchronous block on a live daemon with about
 * 2 800 rows (CPU profile, 2026-12-23). A one-row read must stay proportional
 * to that row, and stamp exactly what a full `list()` stamps for it.
 */

import { afterEach, describe, expect, it } from "vitest"

import { createSessionsRegistry } from "../sessions.js"
import type { AgentSessionLike, AgentStreamEvent, SessionsRegistry } from "../sessions.js"
import {
  buildWaitingOnIndex,
  busyDescendants,
  type WaitingOnFollowSource,
  type WaitingOnScheduleSource,
  type WaitingOnSessionInfo,
  type WaitingOnSources,
} from "../waiting-on.js"

let acpCounter = 0
function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: `acp_${acpCounter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      await new Promise(() => {})
    },
    async cancel() {},
    async close() {},
  }
}

const registries: SessionsRegistry[] = []
afterEach(() => {
  for (const r of registries.splice(0)) r.shutdown()
})

const N = 60

/** A registry of N labelled sessions where each one follows the next, one
 *  scheduled prompt targets an agent label, and every session the index
 *  walks is counted. */
function setup(): { registry: SessionsRegistry; ids: string[]; visits: { n: number } } {
  const visits = { n: 0 }
  const follows: WaitingOnFollowSource[] = []
  const schedules: WaitingOnScheduleSource[] = []
  const sources: WaitingOnSources = {
    listFollows: () => follows,
    listScheduledPrompts: () => schedules,
    listToolJobs: () => [],
  }
  const counting = (rows: Iterable<WaitingOnSessionInfo> | undefined): Iterable<WaitingOnSessionInfo> => ({
    *[Symbol.iterator]() {
      for (const row of rows ?? []) {
        visits.n++
        yield row
      }
    },
  })
  const registry = createSessionsRegistry({
    persist: false,
    waitingOnIndex: ctx => buildWaitingOnIndex(sources, { ...ctx, sessions: counting(ctx.sessions) }),
  })
  registries.push(registry)
  const ids: string[] = []
  for (let i = 0; i < N; i++) {
    ids.push(
      registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession(),
        adapterSlug: "fake",
        label: `agent-${i}`,
      }).id,
    )
  }
  for (let i = 0; i < N; i++) {
    follows.push({ id: `fol_${i}`, follower: ids[i]!, selector: { sessionIds: [ids[(i + 1) % N]!] } })
  }
  schedules.push({ id: "job_1", label: "nightly", agent: "AGENT-5" })
  return { registry, ids, visits }
}

describe("sessions registry: get(id) costs one row", () => {
  it("stamps the same waitingOn as list() for every row", () => {
    const { registry, ids } = setup()
    const fromList = new Map(registry.list().map(row => [row.id, row.waitingOn]))
    for (const id of ids) {
      expect(registry.get(id)?.waitingOn).toEqual(fromList.get(id))
    }
    // The fixture really exercises naming and agent resolution.
    expect(registry.get(ids[0]!)?.waitingOn?.[0]?.label).toBe("Session agent-1")
    expect(registry.get(ids[5]!)?.waitingOn?.map(ref => ref.kind).sort()).toEqual(["follow", "schedule"])
  })

  it("does not walk every session for each get()", () => {
    const { registry, ids, visits } = setup()
    visits.n = 0
    for (const id of ids) registry.get(id)
    // Old code: N visits per get(), N * N = 3 600 here. Now only the one row
    // whose label a scheduled prompt names resolves agents over all rows.
    expect(visits.n).toBeLessThanOrEqual(2 * N)
  })
})

describe("busyDescendants", () => {
  const rows = [
    { id: "root" },
    { id: "mid", parentSessionId: "root" },
    { id: "leaf", parentSessionId: "mid", busy: true, status: "running" },
    { id: "other", parentSessionId: "root", busy: true, status: "starting" },
    { id: "dead", parentSessionId: "root", busy: true, status: "killed" },
  ]
  const parentOf = (id: string): string | undefined => rows.find(r => r.id === id)?.parentSessionId

  it("credits every ancestor of a mid-turn row", () => {
    const busy = busyDescendants(rows, parentOf)
    expect(busy.get("root")).toEqual(["leaf", "other"])
    expect(busy.get("mid")).toEqual(["leaf"])
    expect(busy.has("leaf")).toBe(false)
  })

  it("keeps only the asked row with `only`, with the same entry", () => {
    const busy = busyDescendants(rows, parentOf, "mid")
    expect([...busy.keys()]).toEqual(["mid"])
    expect(busy.get("mid")).toEqual(["leaf"])
    expect(busyDescendants(rows, parentOf, "root").get("root")).toEqual(["leaf", "other"])
  })

  it("with `only`, reads each row once and walks only the busy rows' chains", () => {
    const many = [
      { id: "root" },
      { id: "mid", parentSessionId: "root" },
      { id: "leaf", parentSessionId: "mid", busy: true, status: "running" },
      ...Array.from({ length: 1000 }, (_, i) => ({ id: `idle_${i}`, parentSessionId: "root" })),
    ]
    const parents = new Map(many.map(r => [r.id, r.parentSessionId]))
    const count = { rows: 0, parents: 0 }
    const rowsOf = { *[Symbol.iterator]() { for (const r of many) { count.rows++; yield r } } }
    const of = (id: string): string | undefined => (count.parents++, parents.get(id))
    // The one busy row's parent IS `mid`: credited, and the walk stops there.
    expect(busyDescendants(rowsOf, of, "mid").get("mid")).toEqual(["leaf"])
    expect(count).toEqual({ rows: many.length, parents: 0 })
    count.rows = 0
    // One step further up for `root`, still one chain whatever the idle rows.
    expect(busyDescendants(rowsOf, of, "root").get("root")).toEqual(["leaf"])
    expect(count).toEqual({ rows: many.length, parents: 1 })
  })

  it("survives a parent cycle", () => {
    const cyclic = [
      { id: "a", parentSessionId: "b", busy: true, status: "running" },
      { id: "b", parentSessionId: "a" },
    ]
    const of = (id: string): string | undefined => cyclic.find(r => r.id === id)?.parentSessionId
    expect(busyDescendants(cyclic, of).get("b")).toEqual(["a"])
  })
})
