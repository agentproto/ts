/**
 * The registry stamps `waitingOn` at read time from the injected index
 * (follows, watches, scheduled prompts, held approvals) plus the per-row
 * sources, calls the index once per read call, and never persists it.
 */

import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry } from "../sessions.js"
import type { AgentSessionLike, AgentStreamEvent, SessionsRegistry } from "../sessions.js"
import { fineStatusFor } from "../status.js"
import {
  buildWaitingOnIndex,
  type WaitingOnApprovalSource,
  type WaitingOnFollowSource,
  type WaitingOnScheduleSource,
  type WaitingOnSources,
  type WaitingOnWatchSource,
} from "../waiting-on.js"

let acpCounter = 0
function fakeAgentSession(prefix: string): AgentSessionLike {
  return {
    sessionId: `${prefix}_${acpCounter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      await new Promise(() => {})
    },
    async cancel() {},
    async close() {},
  }
}

function spawn(registry: SessionsRegistry, label?: string): string {
  return registry.spawnAgent({
    workspaceSlug: "default",
    cwd: process.cwd(),
    agentSession: fakeAgentSession("agent"),
    adapterSlug: "fake",
    ...(label ? { label } : {}),
  }).id
}

interface Fixture {
  follows: WaitingOnFollowSource[]
  watches: WaitingOnWatchSource[]
  schedules: WaitingOnScheduleSource[]
  approvals: WaitingOnApprovalSource[]
  calls: Record<keyof WaitingOnSources, number>
  sources: WaitingOnSources
}

function fixture(): Fixture {
  const f: Fixture = {
    follows: [],
    watches: [],
    schedules: [],
    approvals: [],
    calls: { listFollows: 0, listWatches: 0, listScheduledPrompts: 0, listHeldApprovals: 0, listToolJobs: 0 },
    sources: {},
  }
  f.sources = {
    listFollows: () => (f.calls.listFollows++, f.follows),
    listWatches: () => (f.calls.listWatches++, f.watches),
    listScheduledPrompts: () => (f.calls.listScheduledPrompts++, f.schedules),
    listHeldApprovals: () => (f.calls.listHeldApprovals++, f.approvals),
    listToolJobs: () => (f.calls.listToolJobs++, []),
  }
  return f
}

const registries: SessionsRegistry[] = []
afterEach(() => {
  for (const r of registries.splice(0)) r.shutdown()
})

function registryWith(f: Fixture, extra: Parameters<typeof createSessionsRegistry>[0] = {}): SessionsRegistry {
  const r = createSessionsRegistry({
    persist: false,
    ...extra,
    waitingOnIndex: ctx => buildWaitingOnIndex(f.sources, ctx),
  })
  registries.push(r)
  return r
}

describe("registry waitingOn", () => {
  it("an idle follower lists a follow on its target session", () => {
    const f = fixture()
    const r = registryWith(f)
    const follower = spawn(r)
    const target = spawn(r, "builder")
    f.follows.push({
      id: "fol_1",
      follower,
      createdAt: "2026-12-01T10:00:00.000Z",
      selector: { sessionIds: [target] },
    })
    const row = r.list().find(d => d.id === follower)
    expect(row?.waitingOn).toEqual([
      {
        kind: "follow",
        target: { type: "session", id: target },
        label: "Session builder",
        since: "2026-12-01T10:00:00.000Z",
      },
    ])
    expect(r.list().find(d => d.id === target)?.waitingOn).toBeUndefined()
  })

  it("a session targeted by a watch lists the watched url", () => {
    const f = fixture()
    const r = registryWith(f)
    const id = spawn(r)
    f.watches.push({
      id: "sen_1",
      sessionId: id,
      createdAt: "2026-12-01T10:00:00.000Z",
      targets: [{ type: "url", id: "github:o/r#12", url: "https://github.com/o/r/pull/12", label: "o/r#12" }],
    })
    const [ref] = r.get(id)?.waitingOn ?? []
    expect(ref?.kind).toBe("watch")
    expect(ref?.target).toEqual({ type: "url", id: "github:o/r#12", url: "https://github.com/o/r/pull/12" })
  })

  it("an active scheduled prompt lists a schedule whose until is nextRunAt", () => {
    const f = fixture()
    const r = registryWith(f)
    const byId = spawn(r)
    const byLabel = spawn(r, "nightly")
    f.schedules.push(
      { id: "cron_1", sessionId: byId, nextRunAt: "2026-12-13T08:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "cron_2", agent: "Nightly", label: "nightly digest", nextRunAt: "2026-12-14T08:00:00.000Z" },
    )
    const rows = r.list()
    const a = rows.find(d => d.id === byId)?.waitingOn?.[0]
    expect(a).toMatchObject({ kind: "schedule", target: { type: "job", id: "cron_1" }, until: "2026-12-13T08:00:00.000Z" })
    const b = rows.find(d => d.id === byLabel)?.waitingOn?.[0]
    expect(b).toMatchObject({ kind: "schedule", label: "nightly digest", until: "2026-12-14T08:00:00.000Z" })
  })

  it("a pending approval requested by an idle session is an approval wait, and reads waiting", () => {
    const f = fixture()
    const r = registryWith(f)
    const id = spawn(r)
    f.approvals.push({
      id: "apr_1",
      title: "Send the invoice",
      status: "pending",
      requestedBy: { sessionId: id },
      requestedAt: "2026-12-01T10:00:00.000Z",
    })
    const desc = r.get(id)
    expect(desc?.waitingOn).toEqual([
      {
        kind: "approval",
        target: { type: "approval", id: "apr_1" },
        label: "Send the invoice",
        since: "2026-12-01T10:00:00.000Z",
      },
    ])
    // Idle, out of the grace window: the approval makes it waiting, not idle.
    const later = Date.parse(desc!.startedAt) + 10 * 60_000
    expect(fineStatusFor({ ...desc!, busy: false }, { now: later })).toBe("waiting-passive")
  })

  it("list() over 500 sessions calls each provider exactly once", () => {
    const f = fixture()
    const r = registryWith(f)
    const ids: string[] = []
    for (let i = 0; i < 500; i++) ids.push(spawn(r))
    f.follows.push({ id: "fol_1", follower: ids[0]!, selector: { sessionIds: [ids[1]!] } })
    for (const k of Object.keys(f.calls) as (keyof WaitingOnSources)[]) f.calls[k] = 0
    const rows = r.list()
    expect(rows).toHaveLength(500)
    expect(f.calls).toEqual({ listFollows: 1, listWatches: 1, listScheduledPrompts: 1, listHeldApprovals: 1, listToolJobs: 1 })
    r.listSummaries({ limit: 200 })
    expect(f.calls).toEqual({ listFollows: 2, listWatches: 2, listScheduledPrompts: 2, listHeldApprovals: 2, listToolJobs: 2 })
    r.get(ids[0]!)
    expect(f.calls).toEqual({ listFollows: 3, listWatches: 3, listScheduledPrompts: 3, listHeldApprovals: 3, listToolJobs: 3 })
  })

  it("caps the list at 8 entries and counts the rest", () => {
    const f = fixture()
    const r = registryWith(f)
    const id = spawn(r)
    for (let i = 0; i < 11; i++) {
      f.approvals.push({ id: `apr_${i}`, status: "pending", requestedBy: { sessionId: id }, requestedAt: `2026-12-01T10:${String(i).padStart(2, "0")}:00.000Z` })
    }
    const desc = r.get(id)
    expect(desc?.waitingOn).toHaveLength(8)
    expect(desc?.waitingOnMore).toBe(3)
    expect(desc?.waitingOn?.map(w => w.target?.id)).toEqual(["apr_0", "apr_1", "apr_2", "apr_3", "apr_4", "apr_5", "apr_6", "apr_7"])
  })

  it("names supervisors without turning a parked session into a waiting one", () => {
    const f = fixture()
    const r = registryWith(f)
    const id = spawn(r)
    const sup = spawn(r)
    r.incWatchers(id, { watcherSessionId: sup, watcherLabel: "lead", event: "turn-end", since: "2026-12-01T10:00:00.000Z" })
    const desc = r.get(id)!
    expect(desc.waitingOn).toEqual([
      { kind: "supervisor", target: { type: "session", id: sup }, label: "Watched by lead", since: "2026-12-01T10:00:00.000Z" },
    ])
    const later = Date.parse(desc.startedAt) + 10 * 60_000
    expect(fineStatusFor({ ...desc, busy: false }, { now: later })).toBe("parked")
  })

  it("projects watcherDetails onto summaries, and omits it when nobody watches", () => {
    const f = fixture()
    const r = registryWith(f)
    const id = spawn(r)
    const other = spawn(r)
    const sup = spawn(r)
    const detail = { watcherSessionId: sup, watcherLabel: "lead", event: "turn-end", since: "2026-12-01T10:00:00.000Z" }
    r.incWatchers(id, detail)
    const { summaries } = r.listSummaries({ limit: 50 })
    expect(summaries.find(s => s.id === id)?.watcherDetails).toEqual([detail])
    expect(summaries.find(s => s.id === other)).not.toHaveProperty("watcherDetails")
  })

  it("survives a throwing provider with the per-row sources only", () => {
    const r = createSessionsRegistry({
      persist: false,
      waitingOnIndex: () => {
        throw new Error("store offline")
      },
    })
    registries.push(r)
    const id = spawn(r)
    r.incWatchers(id, { event: "turn-end", since: "2026-12-01T10:00:00.000Z" })
    expect(r.get(id)?.waitingOn?.[0]?.kind).toBe("supervisor")
  })

  it("never persists waitingOn or its change stamp", () => {
    const dir = mkdtempSync(join(tmpdir(), "waiting-on-"))
    try {
      const persistPath = join(dir, "sessions.json")
      const f = fixture()
      const r = registryWith(f, { persist: true, persistPath })
      const id = spawn(r)
      f.approvals.push({ id: "apr_1", status: "pending", requestedBy: { sessionId: id } })
      expect(r.list()[0]?.waitingOn).toHaveLength(1)
      r.shutdown()
      const disk = readFileSync(persistPath, "utf8")
      expect(disk).toContain(id)
      expect(disk).not.toContain("waitingOn")
      expect(disk).not.toContain("waitStateChangedAt")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
