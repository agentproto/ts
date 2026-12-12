import { describe, expect, it } from "vitest"
import { countSessions } from "@agentproto/runtime/session-status"

import type { SessionSummary, WorkspacesConfig } from "../client/types.js"
import { activityFor, isStalled, iconForSession } from "../views/sessionsTree.logic.js"
import {
  buildSessionsWebviewModel,
  sectionFor,
  waitingDisplayFor,
  webviewRowStatus,
  type WebviewRow,
} from "./sessionsWebview.logic.js"

/** Every status, section and count in these tests derives from one shared
 *  classifier; these cases pin the behaviours the panel and the tree used to
 *  disagree on. */

const NOW = Date.parse("2026-01-02T00:00:00Z")
const LONG_AGO = "2026-01-01T12:00:00Z"
const config: WorkspacesConfig = { version: 1, workspaces: [] }

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s1",
    kind: "agent-cli",
    workspaceSlug: "ws",
    command: "claude-code --print",
    pid: 1,
    status: "running",
    startedAt: "2026-01-01T10:00:00Z",
    lastActivityAt: LONG_AGO,
    ...over,
  }
}

const opts = { lane: "agents" as const, project: null, search: "", now: NOW }

function rows(sessions: SessionSummary[]): WebviewRow[] {
  return buildSessionsWebviewModel(sessions, config, opts).groups.flatMap(g => g.rows)
}
function rowOf(over: Partial<SessionSummary>): WebviewRow {
  return rows([session(over)])[0]!
}

describe("sections for waiting rows", () => {
  it("puts an idle parent whose child is mid-turn in Waiting, not Running", () => {
    expect(sectionFor(session({ childrenBusy: 1 }), NOW)).toBe("waiting")
  })

  it("puts an idle session with a supervisor attached in Waiting, not Quiet", () => {
    expect(sectionFor(session({ watchers: 1 }), NOW)).toBe("waiting")
  })

  it("puts an idle session with a precise passive wait in Waiting", () => {
    const waitingOn = [{ kind: "watch" as const, label: "PR #12", target: { type: "url" as const, id: "pr", url: "https://example.test/pr/12" } }]
    expect(sectionFor(session({ waitingOn }), NOW)).toBe("waiting")
  })

  it("keeps pendingBgTasks alone in Quiet with its own bg status", () => {
    expect(sectionFor(session({ pendingBgTasks: 2 }), NOW)).toBe("quiet")
    expect(webviewRowStatus(session({ pendingBgTasks: 2 }), NOW)).toBe("bg-unwatched")
  })

  it("keeps a bare awaitingInput (no question) in Quiet", () => {
    expect(sectionFor(session({ awaitingInput: true }), NOW)).toBe("quiet")
  })

  it("renders the Waiting section between Running and Attention", () => {
    const model = buildSessionsWebviewModel(
      [
        session({ id: "a", busy: true, lastActivityAt: "2026-01-01T23:59:50Z" }),
        session({ id: "b", childrenBusy: 1 }),
        session({ id: "c", lastTurnErroredAt: LONG_AGO }),
      ],
      config,
      opts,
    )
    expect(model.groups.map(g => g.key)).toEqual(["running", "waiting", "attention"])
    expect(model.groups.find(g => g.key === "waiting")?.label).toBe("Waiting")
  })
})

describe("stall comes from the daemon, and respects blockedOn", () => {
  const silent11min = { busy: true, lastActivityAt: new Date(NOW - 11 * 60_000).toISOString() }

  it("keeps a busy session silent for 11 min but blocked on a command as working", () => {
    const s = session({ ...silent11min, blockedOn: "command" })
    expect(webviewRowStatus(s, NOW)).toBe("working")
    expect(activityFor(s, NOW)).toBe("working")
    expect(isStalled(s, NOW)).toBe(false)
  })

  it("falls back to the 10 min silence rule only for a session the daemon did not flag", () => {
    const s = session(silent11min)
    expect(webviewRowStatus(s, NOW)).toBe("stalled")
    expect(isStalled(s, NOW)).toBe(true)
  })

  it("trusts the daemon's stalledSinceMs even when recent activity says otherwise", () => {
    const s = session({ busy: true, lastActivityAt: new Date(NOW - 1000).toISOString(), stalledSinceMs: NOW - 60_000 })
    expect(webviewRowStatus(s, NOW)).toBe("stalled")
  })
})

describe("errored-turn is its own label, distinct from stalled", () => {
  it("labels a session whose last turn failed 'last turn failed'", () => {
    const row = rowOf({ lastTurnErroredAt: LONG_AGO })
    expect(row.status).toBe("errored-turn")
    expect(row.statusLabel).toBe("last turn failed")
  })

  it("labels a silent busy session 'stalled', not 'last turn failed'", () => {
    const row = rowOf({ busy: true, lastActivityAt: new Date(NOW - 11 * 60_000).toISOString() })
    expect(row.status).toBe("stalled")
    expect(row.statusLabel).toBe("stalled")
  })

  it("lands both in the same Attention section", () => {
    expect(sectionFor(session({ lastTurnErroredAt: LONG_AGO }), NOW)).toBe("attention")
    expect(sectionFor(session({ busy: true, stalledSinceMs: NOW - 1 }), NOW)).toBe("attention")
  })
})

describe("waiting-on display", () => {
  const sessionTarget = { type: "session" as const, id: "child-1" }

  it("shows 'Waiting on <first label>' and '+N' with a session link", () => {
    const row = rowOf({
      waitingOn: [
        { kind: "subagent", label: "reviewer", target: sessionTarget },
        { kind: "watch", label: "PR #9", target: { type: "url", id: "x", url: "https://example.test/pr/9" } },
        { kind: "schedule", label: "nightly", until: "2026-01-03T00:00:00Z" },
      ],
    })
    expect(row.status).toBe("waiting-passive")
    expect(row.waiting?.text).toBe("Waiting on reviewer")
    expect(row.waiting?.more).toBe(2)
    expect(row.waiting?.link).toEqual({ kind: "session", sessionId: "child-1" })
    expect(row.waiting?.tooltip).toContain("PR #9")
    expect(row.waiting?.tooltip).toContain("nightly")
  })

  it("links a url target to an external open", () => {
    const row = rowOf({
      waitingOn: [{ kind: "watch", label: "PR #9", target: { type: "url", id: "x", url: "https://example.test/pr/9" } }],
    })
    expect(row.waiting?.link).toEqual({ kind: "url", url: "https://example.test/pr/9" })
    expect(row.waiting?.more).toBe(0)
  })

  it("refuses a non-http url target (tooltip only)", () => {
    const row = rowOf({
      waitingOn: [{ kind: "watch", label: "x", target: { type: "url", id: "x", url: "javascript:alert(1)" } }],
    })
    expect(row.waiting?.link).toBeUndefined()
  })

  it("gives other target types a tooltip only", () => {
    const row = rowOf({ waitingOn: [{ kind: "background-task", label: "build", target: { type: "task", id: "t1" } }] })
    expect(row.waiting?.text).toBe("Waiting on build")
    expect(row.waiting?.link).toBeUndefined()
    expect(row.waiting?.tooltip).toContain("build")
  })

  it("falls back to a kind-based label when the entry carries none", () => {
    expect(waitingDisplayFor(session({ waitingOn: [{ kind: "inbox" }] }))?.text).toBe("Waiting on inbox")
  })

  it("is absent when waitingOn is missing or empty (older daemon)", () => {
    expect(rowOf({}).waiting).toBeUndefined()
    expect(rowOf({ waitingOn: [] }).waiting).toBeUndefined()
  })

  it("shows 'Watched by <watcherLabel>' on a parked row, linked to the watcher", () => {
    const row = rowOf({
      watchers: 1,
      watcherDetails: [{ watcherSessionId: "sup-1", watcherLabel: "supervisor", event: "turn-end", since: LONG_AGO }],
    })
    expect(row.status).toBe("parked")
    expect(row.waiting?.text).toBe("Watched by supervisor")
    expect(row.waiting?.link).toEqual({ kind: "session", sessionId: "sup-1" })
  })

  it("shows a bare 'Watched' for an unnamed watcher without a link", () => {
    const row = rowOf({ watchers: 1 })
    expect(row.waiting?.text).toBe("Watched")
    expect(row.waiting?.link).toBeUndefined()
  })
})

describe("panel counts come from countSessions", () => {
  const family: SessionSummary[] = [
    session({ id: "parent" }), // idle itself, children below are busy
    session({ id: "kid-busy", parentSessionId: "parent", busy: true, lastActivityAt: new Date(NOW - 1000).toISOString() }),
    session({ id: "kid-idle", parentSessionId: "parent" }),
    session({ id: "kid-done", parentSessionId: "parent", status: "exited", exitCode: 0 }),
    session({ id: "watched", watchers: 1 }),
    session({ id: "bg", pendingBgTasks: 1 }),
    session({ id: "errored", lastTurnErroredAt: LONG_AGO }),
    session({ id: "asks", awaitingInput: true, awaitingQuestion: { text: "ok?", source: "heuristic" } }),
    session({ id: "bad", status: "error" }),
  ]

  it("matches countSessions section by section for the same session set", () => {
    const model = buildSessionsWebviewModel(family, config, opts)
    const counts = countSessions(family, { now: NOW })
    const byGroup = Object.fromEntries(model.groups.map(g => [g.key, g.rows.length]))
    for (const [section, n] of Object.entries(counts.bySection)) {
      expect(byGroup[section] ?? 0, `section ${section}`).toBe(n)
      expect(model.counts.bySection[section as keyof typeof model.counts.bySection], `model ${section}`).toBe(n)
    }
  })

  it("counts the delegating parent under Waiting and its busy child under Running", () => {
    const model = buildSessionsWebviewModel(family, config, opts)
    expect(model.counts.bySection.running).toBe(1)
    expect(model.counts.bySection.waiting).toBe(2) // parent (delegating) + watched
  })
})

describe("tree and webview read one classifier", () => {
  const cases: Array<[string, Partial<SessionSummary>]> = [
    ["idle", {}],
    ["working", { busy: true, lastActivityAt: new Date(NOW - 1000).toISOString() }],
    ["delegating parent", { childrenBusy: 1 }],
    ["watched", { watchers: 1 }],
    ["pending bg only", { pendingBgTasks: 3 }],
    ["bare awaitingInput", { awaitingInput: true }],
    ["errored turn", { lastTurnErroredAt: LONG_AGO }],
    ["held permission", { awaitingPermission: true }],
    ["blocked, silent", { busy: true, blockedOn: "command", lastActivityAt: new Date(NOW - 11 * 60_000).toISOString() }],
    ["failed", { status: "error" }],
  ]

  it.each(cases)("%s: activity, section and icon agree", (_name, over) => {
    const s = session(over)
    const status = webviewRowStatus(s, NOW)
    const icon = iconForSession(s, NOW, false)
    // The tree's activity is a projection of the very status the row shows.
    expect(activityFor(s, NOW)).toBe(
      {
        working: "working",
        starting: "working",
        delegating: "waiting",
        "waiting-passive": "waiting",
        parked: "waiting",
        awaiting: "needs-you",
        "idle-awaiting": "idle",
        "bg-unwatched": "parked-bg",
        stalled: "stalled",
        "errored-turn": "stalled",
        idle: "idle",
        failed: "failed",
        stopped: "stopped",
        done: "done",
      }[status],
    )
    expect(icon.id.length).toBeGreaterThan(0)
  })
})
