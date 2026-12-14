import { describe, expect, it } from "vitest"

import {
  buildWaitingOnIndex,
  compareWaitRefs,
  finalizeWaitingOn,
  rowWaitRefs,
  WAITING_ON_CAP,
  type SessionWaitRef,
} from "../sessions/waiting-on.js"
import { cronScheduleSources, sentinelWatchSources, watchSubjectTarget } from "../sessions/waiting-on-sources.js"
import type { CronJob } from "../automation/cron-scheduler.js"
import type { Sentinel } from "@agentproto/sentinel"

describe("buildWaitingOnIndex", () => {
  it("reads each provider once and groups entries by the session they wake", () => {
    let calls = 0
    const index = buildWaitingOnIndex(
      {
        listFollows: () => (calls++, [
          { id: "f1", follower: "a", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-08T00:00:00.000Z", selector: { sessionIds: ["b", "c"] } },
          { id: "f2", follower: "a", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-08T00:00:00.000Z", selector: { all: true } },
        ]),
      },
      { sessions: [{ id: "b", label: "builder" }] },
    )
    expect(calls).toBe(1)
    expect(index.get("a")).toEqual([
      { kind: "follow", target: { type: "session", id: "b" }, label: "Session builder", since: "2026-12-01T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z" },
      { kind: "follow", target: { type: "session", id: "c" }, label: "Session c", since: "2026-12-01T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z" },
      // A broad follow is listed but carries no target and no deadline, so it
      // never classifies the follower as waiting on its own.
      { kind: "follow", label: "All sessions", since: "2026-12-01T00:00:00.000Z" },
    ])
  })

  it("keeps only pending, unexpired, session-requested approvals", () => {
    const now = Date.parse("2026-12-10T00:00:00.000Z")
    const index = buildWaitingOnIndex(
      {
        listHeldApprovals: () => [
          { id: "ok", status: "pending", requestedBy: { sessionId: "s" }, title: "Ship", requestedAt: "2026-12-09T00:00:00.000Z", expiresAt: "2026-12-11T00:00:00.000Z" },
          { id: "lapsed", status: "pending", requestedBy: { sessionId: "s" }, expiresAt: "2026-12-09T00:00:00.000Z" },
          { id: "done", status: "approved", requestedBy: { sessionId: "s" } },
          { id: "op", status: "pending", requestedBy: { operator: true } },
        ],
      },
      { now },
    )
    expect(index.get("s")).toEqual([
      { kind: "approval", target: { type: "approval", id: "ok" }, label: "Ship", since: "2026-12-09T00:00:00.000Z", until: "2026-12-11T00:00:00.000Z" },
    ])
  })

  it("resolves an agent-label schedule to the newest live session carrying it", () => {
    const index = buildWaitingOnIndex(
      { listScheduledPrompts: () => [{ id: "j", agent: "Nightly", nextRunAt: "2026-12-13T08:00:00.000Z" }] },
      {
        sessions: [
          { id: "old", label: "nightly", status: "running", startedAt: "2026-12-01T00:00:00.000Z" },
          { id: "new", operatorLabel: "nightly", status: "running", startedAt: "2026-12-02T00:00:00.000Z" },
          { id: "dead", label: "nightly", status: "exited", startedAt: "2026-12-03T00:00:00.000Z" },
        ],
      },
    )
    expect([...index.keys()]).toEqual(["new"])
    expect(index.get("new")?.[0]).toMatchObject({ kind: "schedule", target: { type: "job", id: "j" }, until: "2026-12-13T08:00:00.000Z" })
  })

  it("is empty with no providers", () => {
    expect(buildWaitingOnIndex({}).size).toBe(0)
  })
})

describe("rowWaitRefs", () => {
  it("derives live background tasks, busy sub-agents, restarts, inbox and supervisors", () => {
    const refs = rowWaitRefs(
      {
        backgroundTasks: [
          { taskId: "t1", status: "running", description: "npm test", startedAt: "2026-12-01T00:00:00.000Z" },
          { taskId: "t2", status: "completed" },
        ],
        blockedOn: "inbox",
        nextRestartAt: "2026-12-01T01:00:00.000Z",
        watcherDetails: [{ watcherSessionId: "sup", since: "2026-12-01T00:00:00.000Z" }, { since: "2026-12-01T00:00:00.000Z" }],
      },
      [{ id: "child", label: "worker" }],
    )
    expect(refs.map(r => [r.kind, r.label])).toEqual([
      ["subagent", "Sub-agent worker"],
      ["background-task", "npm test"],
      ["inbox", "Incoming messages"],
      ["restart", "Scheduled restart"],
      ["supervisor", "Watched by sup"],
      ["supervisor", "Watched by a supervisor"],
    ])
  })
})

describe("finalizeWaitingOn", () => {
  it("returns no list for no entries", () => {
    expect(finalizeWaitingOn(undefined, [])).toEqual({ more: 0 })
  })

  it("orders deterministically whatever the input order", () => {
    const refs: SessionWaitRef[] = [
      { kind: "follow", label: "All sessions" },
      { kind: "follow", target: { type: "session", id: "b" }, label: "Session b" },
      { kind: "supervisor", label: "Watched by x" },
      { kind: "watch", target: { type: "url", id: "u" }, label: "u", since: "2026-12-02T00:00:00.000Z" },
      { kind: "watch", target: { type: "url", id: "v" }, label: "v", since: "2026-12-01T00:00:00.000Z" },
      { kind: "approval", target: { type: "approval", id: "a" }, label: "a" },
    ]
    const forward = finalizeWaitingOn(refs, []).waitingOn
    const backward = finalizeWaitingOn([...refs].reverse(), []).waitingOn
    expect(JSON.stringify(forward)).toBe(JSON.stringify(backward))
    expect(forward?.map(r => r.target?.id ?? r.label)).toEqual(["a", "v", "u", "b", "All sessions", "Watched by x"])
  })

  it("caps at WAITING_ON_CAP and counts the overflow", () => {
    const refs = Array.from({ length: 12 }, (_, i): SessionWaitRef => ({ kind: "watch", target: { type: "url", id: `u${String(i).padStart(2, "0")}` }, label: "x" }))
    const { waitingOn, more } = finalizeWaitingOn(refs, [])
    expect(waitingOn).toHaveLength(WAITING_ON_CAP)
    expect(more).toBe(12 - WAITING_ON_CAP)
    expect([...refs].sort(compareWaitRefs).slice(0, WAITING_ON_CAP)).toEqual(waitingOn)
  })
})

describe("store adapters", () => {
  it("maps watch subjects to navigable targets", () => {
    expect(watchSubjectTarget("github:o/r#12")).toEqual({ type: "url", id: "github:o/r#12", url: "https://github.com/o/r/pull/12", label: "o/r#12" })
    expect(watchSubjectTarget("github:o/r")).toEqual({ type: "url", id: "github:o/r", url: "https://github.com/o/r", label: "o/r" })
    expect(watchSubjectTarget("session:sess_1")).toEqual({ type: "session", id: "sess_1" })
    expect(watchSubjectTarget("github:o/*")).toBeUndefined()
    expect(watchSubjectTarget("feed:x")).toEqual({ type: "url", id: "feed:x" })
  })

  it("keeps only active sentinels delivering to a session", () => {
    const base = {
      provider: "p",
      handle: {},
      createdTs: Date.parse("2026-12-01T00:00:00.000Z"),
      eventCount: 0,
      seen: [],
      terminalSubjects: [],
    }
    const sentinels = [
      { ...base, id: "s1", status: "active", expiresAt: "2026-12-08T00:00:00.000Z", spec: { match: [{ subject: "github:o/r#1" }], until: { kind: "manual" }, target: { kind: "session", sessionId: "a", urgency: "next-turn" } } },
      { ...base, id: "s2", status: "paused", spec: { match: [{ subject: "github:o/r#2" }], until: { kind: "manual" }, target: { kind: "session", sessionId: "a", urgency: "next-turn" } } },
      { ...base, id: "s3", status: "active", spec: { match: [{ subject: "github:o/r#3" }], until: { kind: "manual" }, target: { kind: "routine", routineId: "r" } } },
      { ...base, id: "s4", status: "active", spec: { match: [{ subject: "github:o/r#4" }, { subject: "github:o/*" }], until: { kind: "manual" }, target: { kind: "session", sessionId: "b", urgency: "next-turn" } } },
    ] as unknown as Sentinel[]
    const sources = sentinelWatchSources(sentinels)
    // A wildcard next to a precise subject keeps a broad entry too.
    expect(sources.find(w => w.id === "s4")?.broad).toBe(true)
    expect(buildWaitingOnIndex({ listWatches: () => sources }).get("b")?.map(r => r.label).sort()).toEqual(["External events", "o/r#4"])
    expect(sources.filter(w => w.id !== "s4")).toEqual([
      {
        id: "s1",
        sessionId: "a",
        createdAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-08T00:00:00.000Z",
        targets: [{ type: "url", id: "github:o/r#1", url: "https://github.com/o/r/pull/1", label: "o/r#1" }],
      },
    ])
  })

  it("keeps only active prompt-session jobs, reading the agent: label form", () => {
    const job = (over: Partial<CronJob>): CronJob =>
      ({ id: "j", schedule: "* * * * *", recurring: true, createdAt: "2026-12-01T00:00:00.000Z", active: true, action: { kind: "prompt-session", sessionId: "s", prompt: "go" }, ...over }) as CronJob
    expect(
      cronScheduleSources([
        job({ id: "j1", nextRunAt: "2026-12-13T00:00:00.000Z" }),
        job({ id: "j2", active: false }),
        job({ id: "j3", finished: true }),
        job({ id: "j4", action: { kind: "prompt-session", sessionId: "agent:Nightly", prompt: "go" } }),
        job({ id: "j5", action: { kind: "command", command: "ls" } as CronJob["action"] }),
      ]),
    ).toEqual([
      { id: "j1", sessionId: "s", createdAt: "2026-12-01T00:00:00.000Z", nextRunAt: "2026-12-13T00:00:00.000Z" },
      { id: "j4", agent: "Nightly", createdAt: "2026-12-01T00:00:00.000Z" },
    ])
  })
})
